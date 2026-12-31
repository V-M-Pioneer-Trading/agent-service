/**
 * @file The autopilot gate on hand trades (meta#191).
 *
 * automation-service owns the rule "may this ship be acted on by hand?"; this
 * file only asks and enforces the answer. It is a spend-path guard: a refusal
 * happens before any st-gateway call, so it costs no SpaceTraders request.
 * It is the second place in the service that makes an outbound HTTP call
 * (the first is gateway/client.ts); it never sends the caller's Authorization.
 *
 * Failure split, fixed (no tunables):
 * - connection refused or name not found (ENOTFOUND: on a docker network a
 *   stopped or removed container has no name; meta#413), so automation-service
 *   is not running and sends no orders, or 404 (older build, or no scheduler):
 *   allow, warn at most once a minute;
 * - timeout (resolving, connecting or answering), a temporary resolver failure
 *   (EAI_AGAIN), any other network error, 5xx, an unreadable body: the service
 *   may be running live, so 503 and the ship is not acted on.
 */

import type { Request } from "express";
import { kindOf } from "@v-m-pioneer-trading/clerk-client";
import { pathEscape } from "./http/muxCompat";

/** Deadline for the verdict read. A fixed constant: the read is a loopback hop. */
const VERDICT_TIMEOUT_MS = 2000;
const WARN_EVERY_MS = 60_000;

export const HAND_CONTROL_LOCAL = "verdictSource";

export type Verdict =
  | { kind: "verdict"; allowed: boolean; reason: string }
  /** automation-service is not there (refused connection, name not found, or no such route): it sends no orders. */
  | { kind: "absent" }
  /** The state cannot be confirmed, and the service may be running live. */
  | { kind: "unavailable" };

/** Where the verdict comes from; the argument is the ship symbol, already path-escaped. Injectable so tests need no automation-service. */
export type VerdictSource = (escapedShipSymbol: string) => Promise<Verdict>;

/** Thrown by {@link requireHandControl}; the app's error handler answers it as JSON `{ error: { code, message } }`. */
export class HandControlRefusal extends Error {
  constructor(
    readonly status: 409 | 503,
    readonly code: "ship_on_autopilot" | "autopilot_state_unavailable",
    message: string
  ) {
    super(message);
    this.name = "HandControlRefusal";
  }
}

let lastWarnAt = 0;
const warnAbsent = () => {
  const now = Date.now();
  if (now - lastWarnAt < WARN_EVERY_MS) return;
  lastWarnAt = now;
  console.warn("hand-control gate open: automation-service is not reachable or has no hand-control route; hand trades are not gated");
};

const NOT_RUNNING: unknown[] = ["ECONNREFUSED", "ENOTFOUND"];

const isNotRunning = (err: unknown): boolean => {
  const cause = (err as { cause?: { code?: unknown; errors?: { code?: unknown }[] } } | null)?.cause;
  // Several addresses: judge every one. The error's own `code` is only the first one's.
  const inner = cause?.errors;
  if (Array.isArray(inner)) return inner.length > 0 && inner.every((e) => NOT_RUNNING.includes(e.code));
  return NOT_RUNNING.includes(cause?.code);
};

/** Production verdict source: one GET to automation-service's public hand-control read. `baseUrl` has no trailing slash. */
export const createFetchVerdict =
  (baseUrl: string): VerdictSource =>
  async (escapedShipSymbol) => {
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/autopilot/ships/${escapedShipSymbol}/hand-control`, {
        signal: AbortSignal.timeout(VERDICT_TIMEOUT_MS),
      });
    } catch (err) {
      return isNotRunning(err) ? { kind: "absent" } : { kind: "unavailable" };
    }
    if (res.status === 404) return { kind: "absent" };
    if (!res.ok) return { kind: "unavailable" };
    try {
      const body = (await res.json()) as { allowed?: unknown; reason?: unknown } | null;
      if (typeof body?.allowed !== "boolean") return { kind: "unavailable" };
      return { kind: "verdict", allowed: body.allowed, reason: typeof body.reason === "string" ? body.reason : "" };
    } catch {
      // Unreadable body, or the body stream died or timed out.
      return { kind: "unavailable" };
    }
  };

/**
 * Refuse a hand trade on a ship the autopilot drives. Throws
 * {@link HandControlRefusal} (409 or 503); returns when the action may go on.
 *
 * Every route that acts on one ship calls this after body validation and
 * before any st-gateway call. A machine token (the autopilot's own calls) is
 * never gated and costs no request; an operator costs one loopback GET.
 * `ship` is the decoded path segment, as bytes.
 */
export async function requireHandControl(req: Request, ship: Uint8Array): Promise<void> {
  if (req.res && kindOf(req.res) === "machine") return;
  const source = req.app.locals[HAND_CONTROL_LOCAL] as VerdictSource;
  const verdict = await source(pathEscape(ship));
  if (verdict.kind === "absent") {
    warnAbsent();
    return;
  }
  if (verdict.kind === "unavailable") {
    console.warn("hand-control gate: autopilot_state_unavailable");
    throw new HandControlRefusal(503, "autopilot_state_unavailable", "Cannot confirm the autopilot state; the ship was not acted on.");
  }
  if (!verdict.allowed) throw new HandControlRefusal(409, "ship_on_autopilot", verdict.reason);
}
