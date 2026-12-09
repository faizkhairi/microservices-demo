import { NextFunction, Request, Response } from 'express';

/** Largest request body the gateway will buffer and forward. */
export const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Reads the request body into `req.body` as a Buffer without parsing,
 * decoding or decompressing it, so the proxy can forward the exact bytes with
 * the original content-type and content-encoding. Nest's default JSON and
 * urlencoded parsers would turn multipart, text, binary and XML bodies into
 * `{}` and re-serialise urlencoded ones, so the app is created with
 * `bodyParser: false` and this runs on the proxy routes instead.
 *
 * A request without a body leaves `req.body` undefined. A body over `limit`
 * bytes, whether announced by content-length or counted while streaming,
 * is answered with 413 and is not forwarded.
 */
export function rawBody(limit: number = MAX_BODY_BYTES) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const announced = Number(req.headers['content-length']);
    const hasBody = announced > 0 || req.headers['transfer-encoding'] !== undefined;
    // A parser that ran earlier has already consumed the stream.
    if (!hasBody || req.readableEnded) {
      next();
      return;
    }

    let tooLarge = false;
    const rejectTooLarge = () => {
      if (tooLarge) return;
      tooLarge = true;
      res
        .status(413)
        .set('Connection', 'close')
        .json({ statusCode: 413, error: 'Payload Too Large', message: 'Request body too large' });
    };

    if (announced > limit) {
      rejectTooLarge();
      req.resume(); // discard the rest so the client can finish sending
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      received += chunk.length;
      if (received > limit) {
        chunks.length = 0;
        rejectTooLarge();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      req.body = Buffer.concat(chunks);
      next();
    });
    req.on('error', (err) => next(err));
  };
}
