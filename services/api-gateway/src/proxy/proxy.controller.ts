import { All, BadRequestException, Controller, Req, Res } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { Request, Response } from 'express';
import { firstValueFrom } from 'rxjs';
import { BREAKER_TIMEOUT_MS, CircuitBreakerService } from './circuit-breaker.service';
import { ProxyResult, UpstreamResponseError } from './upstream-response.error';

/** Everything that varies per request travels here, never in a closure. */
interface ForwardRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * Client timeout for the downstream call. It sits just under the breaker
 * timeout so axios aborts the request itself: when only the breaker times out
 * it stops waiting, but the request keeps running and holds its socket.
 */
const UPSTREAM_TIMEOUT_MS = BREAKER_TIMEOUT_MS - 500;

/** Downstream statuses that mean "unavailable" and count as breaker failures. */
const BREAKER_FAILURE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * Headers that describe one connection, not the message, so they must not be
 * forwarded (RFC 9110 section 7.6.1). `host` is set by the HTTP client for the
 * downstream address. `content-length` goes too because the body is parsed and
 * serialised again, so the client's length may not match what is sent.
 */
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

/** Copy of `headers` without hop-by-hop headers or any header the `connection` header names. */
function forwardableHeaders(headers: Record<string, string>): Record<string, string> {
  const named = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !HOP_BY_HOP_HEADERS.has(name.toLowerCase()) && !named.has(name.toLowerCase()),
    ),
  );
}

/** Methods whose requests carry no body (RFC 9110 section 9.3). */
const BODYLESS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE']);

/**
 * The body to forward, or undefined when the request had none. The raw body
 * middleware leaves a Buffer of the exact bytes only for a request that sent
 * a body, so a body is present iff `req.body` is a non-empty Buffer. Anything
 * else (undefined, or a stray parsed `{}`) must not become a JSON body on, say,
 * a GET.
 */
function forwardableBody(req: Request): Buffer | undefined {
  if (BODYLESS_METHODS.has(req.method.toUpperCase())) return undefined;
  return Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined;
}

interface Target {
  /** Circuit breaker name, one breaker per downstream service. */
  name: string;
  url: string;
  prefix: string;
}

@Controller()
export class ProxyController {
  constructor(
    private readonly httpService: HttpService,
    private readonly circuitBreaker: CircuitBreakerService,
  ) {}

  @All(['api/auth', 'api/auth/*'])
  async proxyAuth(
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.forward(
      {
        name: 'auth-service',
        url: process.env.AUTH_SERVICE_URL || 'http://auth-service:4001',
        prefix: 'auth',
      },
      req,
      res,
    );
  }

  @All(['api/users', 'api/users/*'])
  async proxyUsers(
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.forward(
      {
        name: 'user-service',
        url: process.env.USER_SERVICE_URL || 'http://user-service:4002',
        prefix: 'users',
      },
      req,
      res,
    );
  }

  @All(['api/tasks', 'api/tasks/*'])
  async proxyTasks(
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.forward(
      {
        name: 'task-service',
        url: process.env.TASK_SERVICE_URL || 'http://task-service:4003',
        prefix: 'tasks',
      },
      req,
      res,
    );
  }

  @All(['api/notifications', 'api/notifications/*'])
  async proxyNotifications(
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.forward(
      {
        name: 'notification-service',
        url:
          process.env.NOTIFICATION_SERVICE_URL ||
          'http://notification-service:4004',
        prefix: 'notifications',
      },
      req,
      res,
    );
  }

  /**
   * The single circuit breaker action, shared by every service. The breaker
   * caches the first action it sees per name, so this must be one stable
   * function that reads its inputs from `request`.
   *
   * The breaker counts only network errors, timeouts and 502/503/504
   * answers. A 502/503/504 is thrown as an UpstreamResponseError so it counts
   * as a failure; the breaker fallback relays the original response. Every
   * other status, 500 included, is relayed as a success: one caller can make
   * a service answer 500 and must not be able to open the circuit for all
   * the others. Network errors and timeouts reject out of the request and are
   * counted by the breaker as they are.
   */
  private readonly send = async (
    request: ForwardRequest,
  ): Promise<ProxyResult> => {
    const response = await firstValueFrom(
      this.httpService.request({
        method: request.method,
        url: request.url,
        headers: request.headers,
        data: request.body,
        // `timeout` is a socket idle timeout in the Node adapter, so a
        // downstream that keeps dripping bytes never trips it. The signal is an
        // absolute deadline for the whole call; `timeout` stays as a backstop.
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        timeout: UPSTREAM_TIMEOUT_MS,
        validateStatus: () => true, // pass all status codes through
      }),
    );

    const result: ProxyResult = { status: response.status, data: response.data };
    if (BREAKER_FAILURE_STATUSES.has(response.status)) {
      // Tell the client how long to back off, as the downstream asked.
      const retryAfter = response.headers?.['retry-after'];
      if (retryAfter !== undefined && retryAfter !== null) result.retryAfter = String(retryAfter);
      throw new UpstreamResponseError(result);
    }
    return result;
  };

  /**
   * Builds the downstream sub path and query from the raw request URL.
   *
   * The URL parser extracts `pathname` and `search`, so the prefix is never
   * sliced off a string that starts with a scheme and host.
   *
   * Express 4 decodes `req.params`, so `a%2Fb` would arrive as `a/b` and turn
   * one segment into two. The raw path is split on `/` first, and only then
   * is each segment decoded, checked and encoded again, so an encoded slash
   * stays inside its segment.
   */
  private downstreamPath(
    req: Request,
    prefix: string,
  ): { subPath: string; query: string } {
    const rawUrl = req.originalUrl ?? req.url;
    // Origin-form (`/api/x?y`) or absolute-form (`http://host/api/x?y`).
    // Anything else, including a network-path reference such as `//host/x`,
    // is not a path under this gateway.
    if (!/^(\/(?!\/)|https?:\/\/)/i.test(rawUrl)) {
      throw new BadRequestException('Invalid path');
    }
    // The URL parser reads a backslash as "/" and "#" as the start of a
    // fragment, which would split or cut a segment. Neither is a delimiter in
    // the path we were sent, so encode them, as before the parser was used.
    const queryStart = rawUrl.indexOf('?');
    // The authority of an absolute-form target is discarded unread: only the
    // path is validated and decoded.
    const pathPart = (queryStart === -1 ? rawUrl : rawUrl.slice(0, queryStart))
      .replace(/^https?:\/\/[^/]*/i, '')
      .replace(/\\/g, '%5C')
      .replace(/#/g, '%23');
    // The query is passed to the HTTP client exactly as received, not rebuilt
    // from a parsed URL. The client (axios, WHATWG URL) still normalises it on
    // the wire: a quote becomes %27 and a lone `?` is dropped. Nothing else is
    // changed: keys, order, repeats and malformed escapes arrive as sent. The
    // one exception is `#`. A client that sends one raw in the target means it
    // as data, and the URL parser would read it as a fragment and silently drop
    // the rest of the query. It is kept as data on purpose, encoded as %23,
    // which matches how the path is handled.
    const query = queryStart === -1 ? '' : rawUrl.slice(queryStart).replace(/#/g, '%23');
    // The URL parser also collapses dot segments, so they are refused on the
    // raw path before it can hide them.
    for (const raw of pathPart.split('/')) {
      this.decodeSegment(raw);
    }
    let parsed: URL;
    try {
      parsed = new URL(pathPart, 'http://gateway.invalid');
    } catch {
      throw new BadRequestException('Invalid path');
    }
    const rawPath = parsed.pathname;

    // Express matches the route prefix case-insensitively, so slice by length.
    const routePrefix = `/api/${prefix}`;
    if (rawPath.slice(0, routePrefix.length).toLowerCase() !== routePrefix) {
      throw new BadRequestException('Invalid path');
    }
    const rest = rawPath.slice(routePrefix.length);
    if (rest !== '' && !rest.startsWith('/')) {
      throw new BadRequestException('Invalid path');
    }
    const rawSegments = rest === '' || rest === '/' ? [] : rest.slice(1).split('/');

    // Re-encode so decoded characters (spaces, percent signs, question marks,
    // hashes, slashes) cannot change the meaning of the URL we build.
    const segments = rawSegments.map((raw) => encodeURIComponent(this.decodeSegment(raw)));

    return { subPath: segments.join('/'), query };
  }

  /**
   * Returns `raw` decoded. A dot segment would be normalised by the URL parser
   * and could leave the service root for this prefix, and a downstream that
   * decodes `%2F` would see one inside a single segment as a separator, so
   * both are refused, as is a malformed escape.
   */
  private decodeSegment(raw: string): string {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      throw new BadRequestException('Invalid path');
    }
    if (decoded.split('/').some((part) => part === '.' || part === '..')) {
      throw new BadRequestException('Invalid path');
    }
    return decoded;
  }

  private async forward(
    target: Target,
    req: Request,
    res: Response,
  ) {
    const { subPath, query } = this.downstreamPath(req, target.prefix);
    // The services mount their controllers at the bare prefix, so the gateway's
    // `/api` segment is not part of the downstream path.
    const url = `${target.url}/${target.prefix}${subPath ? `/${subPath}` : ''}${query}`;

    const forwardHeaders = forwardableHeaders(req.headers as Record<string, string>);

    // Resolves with the downstream response, or with a 503 fallback when the
    // circuit is open or the call failed without any response.
    const result: ProxyResult = await this.circuitBreaker.fire(
      target.name,
      this.send,
      {
        method: req.method,
        url,
        headers: forwardHeaders,
        body: forwardableBody(req),
      } satisfies ForwardRequest,
    );

    if (result.retryAfter !== undefined) res.setHeader('Retry-After', result.retryAfter);
    res.status(result.status).json(result.data);
  }
}
