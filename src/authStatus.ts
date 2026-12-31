/**
 * @file The game's reset date, asked of auth-service (`GET /auth/v1/status`, public), for the money ledger (meta#474) and the
 * stored copy (meta#415): a later date means a new universe. The next predicted reset comes with it (meta#525).
 * Read by each reconcile and by the copy's watch for a reset (copy/index.ts). No retry; every failure is
 * "unknown", never an error. It never calls SpaceTraders.
 */

/** The reset date as an RFC 3339 instant, or null when it could not be read. Never rejects. */
export type UniverseSource = () => Promise<string | null>;

/** The longest a read of the reset date takes, its connection and body included, before it is given up as unknown. */
export const STATUS_TIMEOUT_MS = 2000;
/** An answer longer than this is refused unread. The status body is a few hundred bytes. */
export const MAX_STATUS_BYTES = 64 * 1024;

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const INTROSPECT = "/introspect";

/** `AUTH_INTROSPECTION_URL` with its trailing `/introspect` replaced by `/status`; null for any other URL: a path is not guessed. */
export function statusUrlFrom(introspectionUrl: string): string | null {
  const url = new URL(introspectionUrl);
  if (!url.pathname.endsWith(INTROSPECT)) return null;
  url.pathname = `${url.pathname.slice(0, -INTROSPECT.length)}/status`;
  return url.toString();
}

/** What one status read said of the universe: its reset date and the next predicted reset, each null when not said. */
export interface UniverseDates {
  readonly resetDate: string | null;
  readonly nextResetAt: string | null;
}

/** A plain date (midnight UTC) or an RFC 3339 instant. */
function parseDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!PLAIN_DATE.test(text) && !RFC3339.test(text)) return null;
  const ms = Date.parse(PLAIN_DATE.test(text) ? `${text}T00:00:00Z` : text);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function parseDates(body: string): UniverseDates {
  const parsed: unknown = JSON.parse(body);
  const status = typeof parsed === "object" && parsed !== null ? (parsed as { resetDate?: unknown; nextPredictedReset?: unknown }) : {};
  return { resetDate: parseDate(status.resetDate), nextResetAt: parseDate(status.nextPredictedReset) };
}

/** A plain 200's body, or null when it is anything else or longer than `MAX_STATUS_BYTES`. */
async function readBody(res: Response): Promise<string | null> {
  if (res.status !== 200 || res.body === null) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    // Leaving the loop cancels the stream.
    if (size > MAX_STATUS_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `seen` is given what each read said (the rank keeps the next reset time, meta#525); it must not reject. */
export function createUniverseSource(statusUrl: string | null, timeoutMs: number = STATUS_TIMEOUT_MS, seen?: (dates: UniverseDates) => Promise<void>): UniverseSource {
  return async () => {
    if (statusUrl === null) return null;
    try {
      const res = await fetch(statusUrl, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      const body = await readBody(res);
      if (body === null) return null;
      const dates = parseDates(body);
      await seen?.(dates);
      return dates.resetDate;
    } catch {
      return null;
    }
  };
}
