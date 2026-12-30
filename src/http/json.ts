/**
 * @file Go's writeJSON: `Content-Type: application/json` with no charset and a
 * trailing newline. Express' res.json (which clerk-client's rejections and
 * tsoa's generated routes both call) adds `; charset=utf-8`, which the
 * contract compares. Installed per response; wrap in passthrough() at the call site.
 */

import type { NextFunction, Request, RequestHandler, Response } from "express";
import { hasUnencodable, jsonPieces } from "../gateway/json";

export const goJson: RequestHandler = (_req: Request, res: Response, next: NextFunction) => {
  res.json = ((body: unknown) => {
    // The caller is gone, or the answer is out already: nothing to write (and a bigint in `body` would throw).
    if (res.writableEnded || res.destroyed) return res;
    res.setHeader("Content-Type", "application/json");
    res.end(`${JSON.stringify(body)}\n`);
    return res;
  }) as Response["json"];
  next();
};

/**
 * An answer that is a status and a sentence, `http.Error`: thrown from a handler (a 400 for a body
 * the decoder refuses, the route's own required-member sentence, a 500 from the database) and
 * written by the app's error handler.
 */
export class TextAnswer extends Error {
  readonly status: number;
  /** Headers to send with it (a 503's Retry-After). */
  readonly headers: Readonly<Record<string, string>>;
  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = "TextAnswer";
    this.status = status;
    this.headers = headers;
  }
}

/** A JSON answer already written to text, newline included. */
export function sendJsonText(res: Response, text: Buffer): void {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(text);
}

/** net/http's http.Error: text/plain, the message and one newline. */
export function sendText(res: Response, status: number, message: string | Buffer): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(typeof message === "string" ? `${message}\n` : Buffer.concat([message, Buffer.from("\n")]));
}

/** Resolves when the socket has room again or is gone; leaves no listener behind. */
function drained(res: Response): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}

/** About how much is written to the socket at a time. */
const CHUNK = 1 << 20;

/**
 * Go's writeJSON for a decoded value: `application/json`, the value as lossless JSON, a newline.
 * Written in pieces, so that an answer too big for one string (Go streams it) still goes out. Go
 * encodes before it writes, and a value it cannot encode (a time with a zone offset of a day or
 * more) leaves a 200 with no body.
 */
export async function sendJson(res: Response, value: unknown): Promise<void> {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  if (hasUnencodable(value)) {
    res.end();
    return;
  }
  let pending: string[] = [];
  let size = 0;
  for (const piece of jsonPieces(value)) {
    pending.push(piece);
    size += piece.length;
    if (size < CHUNK) continue;
    const full = res.write(pending.join(""));
    pending = [];
    size = 0;
    if (res.destroyed) return;
    if (!full) await drained(res);
  }
  pending.push("\n");
  res.end(pending.join(""));
}
