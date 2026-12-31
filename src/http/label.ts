/**
 * @file The work label (meta#474): what a caller says an action was for, in the headers `X-Work-Kind`, `X-Work-Cycle` and
 * optionally `X-Work-Contract`, and the route of that work (meta#492) in `X-Work-From`, `X-Work-To` and `X-Work-Good`, each
 * optional on its own. Headers and not body members: the accept and fulfil routes read no body. Each is 1 to 64 printable
 * ASCII characters (0x20-0x7E), sent once; HTTP itself strips spaces at the ends. Stored as sent and never passed to
 * st-gateway. One thing is read from them: the kind `construction` makes a cargo purchase an investment (meta#589).
 */

import type { IncomingMessage } from "node:http";
import type { Label } from "../ledger";
import { TextAnswer } from "./json";

const VALUE = /^[\x20-\x7e]{1,64}$/;

/** Whether a label could hold this text. */
export const isLabelValue = (text: string): boolean => VALUE.test(text);

/** A header's one value; null when it was not sent. */
function one(req: IncomingMessage, name: string): string | null {
  // headersDistinct keeps a repeated header apart; `headers` would join the lines into one value.
  const all = req.headersDistinct[name.toLowerCase()];
  if (all === undefined) return null;
  const [value = ""] = all;
  if (all.length > 1) throw new TextAnswer(400, `${name} must be sent once`);
  if (!VALUE.test(value)) throw new TextAnswer(400, `${name} must be 1 to 64 printable ASCII characters`);
  return value;
}

/** The request's label, or null when it carries none. A label that is invalid or half given is a 400. */
export function readLabel(req: IncomingMessage): Label | null {
  const kind = one(req, "X-Work-Kind");
  const cycle = one(req, "X-Work-Cycle");
  const contract = one(req, "X-Work-Contract");
  const from = one(req, "X-Work-From");
  const to = one(req, "X-Work-To");
  const good = one(req, "X-Work-Good");
  if ([kind, cycle, contract, from, to, good].every((v) => v === null)) return null;
  if (kind === null || cycle === null) throw new TextAnswer(400, "X-Work-Kind and X-Work-Cycle go together, and the other X-Work headers only with them");
  return { kind, cycle, contract, from, to, good };
}
