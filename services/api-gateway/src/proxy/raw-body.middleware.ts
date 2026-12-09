import { NextFunction, Request, Response } from 'express';

/** Largest request body the gateway will buffer and forward. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** How long a body upload may go without a byte before it is abandoned. */
export const BODY_IDLE_TIMEOUT_MS = 10_000;

/** How long a whole body upload may take, however steadily the bytes arrive. */
export const BODY_DEADLINE_MS = 30_000;

export interface RawBodyOptions {
  /** Largest body in bytes. */
  limit?: number;
  /** Longest wait for the next byte of the body, in milliseconds. */
  idleTimeoutMs?: number;
  /** Longest time for the whole body to arrive, in milliseconds. */
  deadlineMs?: number;
}

/**
 * Reads the request body into `req.body` as a Buffer without parsing,
 * decoding or decompressing it, so the proxy can forward the exact bytes with
 * the original content-type and content-encoding. Nest's default JSON and
 * urlencoded parsers would turn multipart, text, binary and XML bodies into
 * `{}` and re-serialise urlencoded ones, so the app is created with
 * `bodyParser: false` and this runs on the proxy routes instead.
 *
 * A request without a body leaves `req.body` undefined. A body over `limit`
 * bytes, whether announced by content-length or counted while streaming, is
 * answered with 413 at once and is not forwarded. The rest of it is read and
 * discarded, up to twice the limit, so the client can finish sending, read
 * the 413 and keep its connection. A client that keeps sending past that gets
 * its socket closed, and may see a reset instead of the 413. A content-length
 * announced above twice the limit is not drained at all: it gets the 413 with
 * `Connection: close` at once and nothing more is read.
 *
 * A body that goes `idleTimeoutMs` without a byte (a content-length larger
 * than what is sent, or a client that stalls) is answered with 408 and the
 * connection is closed. If that timeout (or the deadline below) fires while an
 * oversized body is being drained, the 413 is already out, so no second
 * response is written: the socket is closed. The idle timer restarts on every byte, so a client
 * that trickles one byte per period would never trip it; `deadlineMs` bounds
 * the whole upload and answers 408 the same way. Together they limit how long
 * a slow or lying client can hold the socket during the body, to at most
 * `deadlineMs`.
 *
 * The exchange settles exactly once: either `next` is called (body complete),
 * or an error response is sent, or the client is gone. After that no listener
 * does anything, so a late error or disconnect cannot reach `next` or write a
 * second response.
 */
export function rawBody({
  limit = MAX_BODY_BYTES,
  idleTimeoutMs = BODY_IDLE_TIMEOUT_MS,
  deadlineMs = BODY_DEADLINE_MS,
}: RawBodyOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const announced = Number(req.headers['content-length']);
    const hasBody = announced > 0 || req.headers['transfer-encoding'] !== undefined;
    // A parser that ran earlier has already consumed the stream.
    if (!hasBody || req.readableEnded) {
      next();
      return;
    }

    const drainCap = limit * 2;
    let settled = false;
    let rejected = false;
    let received = 0;
    const chunks: Buffer[] = [];

    /** Sends an error response unless one is out already or the client is gone. */
    const respond = (status: number, error: string, message: string, close = true) => {
      if (res.headersSent || res.writableEnded || res.destroyed || res.socket?.destroyed) return;
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(close ? { connection: 'close' } : {}),
      });
      res.end(JSON.stringify({ statusCode: status, error, message }));
    };

    let idle: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    const armIdleTimer = () => {
      clearTimeout(idle);
      idle = setTimeout(onTimeout, idleTimeoutMs);
      idle.unref(); // a pending timer alone must not keep the process alive
    };
    /** Ends an upload that stalled or ran past its deadline. */
    const onTimeout = () => {
      if (settled) return;
      if (rejected) {
        abandon(); // an oversized upload that stalled while being drained
        return;
      }
      settle();
      respond(408, 'Request Timeout', 'Request body was not received in time');
    };

    const settle = () => {
      settled = true;
      chunks.length = 0;
      clearTimeout(idle);
      clearTimeout(deadline);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
    };

    /** Gives up on a client that keeps sending an oversized body: closes the socket. */
    const abandon = () => {
      settle();
      req.destroy();
    };

    const onData = (chunk: Buffer) => {
      armIdleTimer();
      received += chunk.length;
      if (rejected) {
        // Discard the rest of an oversized body, up to the drain cap.
        if (received > drainCap) abandon();
        return;
      }
      if (received > limit) {
        chunks.length = 0;
        rejected = true;
        respond(413, 'Payload Too Large', 'Request body too large', false);
        if (received > drainCap) abandon();
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      const body = rejected ? undefined : Buffer.concat(chunks);
      settle();
      if (!body) return;
      req.body = body;
      next();
    };

    // 'close' follows 'end' on a finished request, but is the only event that
    // marks a client that left mid-body. Nobody can read a response then.
    const onClose = () => {
      if (!settled) settle();
    };

    // Stays attached after the body is settled: with no 'error' listener
    // left, a late stream error would be raised as an uncaught exception, so
    // this listener outlives settle() and only acts while the body is read.
    const onError = () => {
      if (settled) return;
      settle();
      if (!rejected) respond(400, 'Bad Request', 'Request body could not be read');
    };

    // Attached first so an early 'error' is never unhandled; it does nothing
    // once the exchange has settled.
    req.on('error', onError);

    if (announced > drainCap) {
      // Too much to be worth draining: answer and let the connection close.
      rejected = true;
      settle();
      respond(413, 'Payload Too Large', 'Request body too large');
      return;
    }
    if (announced > limit) {
      rejected = true;
      respond(413, 'Payload Too Large', 'Request body too large', false);
    }

    deadline = setTimeout(onTimeout, deadlineMs);
    deadline.unref();
    armIdleTimer();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
  };
}
