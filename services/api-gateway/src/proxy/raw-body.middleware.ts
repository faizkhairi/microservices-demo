import { NextFunction, Request, Response } from 'express';

/** Largest request body the gateway will buffer and forward. */
export const MAX_BODY_BYTES = 1024 * 1024;

export interface RawBodyOptions {
  /** Largest body in bytes. */
  limit?: number;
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
 * its socket closed, and may see a reset instead of the 413.
 *
 * The exchange settles exactly once: either `next` is called (body complete),
 * or an error response is sent, or the client is gone. After that no listener
 * does anything, so a late error or disconnect cannot reach `next` or write a
 * second response.
 */
export function rawBody({ limit = MAX_BODY_BYTES }: RawBodyOptions = {}) {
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

    const settle = () => {
      settled = true;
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
      settle();
      if (rejected) return;
      req.body = Buffer.concat(chunks);
      next();
    };

    // 'close' follows 'end' on a finished request, but is the only event that
    // marks a client that left mid-body. Nobody can read a response then.
    const onClose = () => {
      if (!settled) settle();
    };

    // Stays attached for the life of the request: an error event with no
    // listener would be thrown as an uncaught exception. It only acts while
    // the body is still being read.
    const onError = () => {
      if (settled) return;
      settle();
      if (!rejected) respond(400, 'Bad Request', 'Request body could not be read');
    };

    if (announced > limit) {
      rejected = true;
      respond(413, 'Payload Too Large', 'Request body too large', false);
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
    req.on('error', onError);
  };
}
