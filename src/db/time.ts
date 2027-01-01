/**
 * @file Times the way the Go service wrote them: instants with nanoseconds, and RFC 3339 in UTC.
 */

import { timeInstant } from "../gateway/decode";
import { UnencodableTime } from "../gateway/json";

/** An instant: whole seconds since the Unix epoch, and the nanoseconds. */
export interface Instant {
  readonly seconds: number;
  readonly nanos: number;
}

/** Seconds from the epoch to 0001-01-01T00:00:00Z, Go's zero time. */
const ZERO_SECONDS = -62135596800;

export const instantOfDate = (date: Date): Instant => {
  const ms = date.getTime();
  const seconds = Math.floor(ms / 1000);
  return { seconds, nanos: (ms - seconds * 1000) * 1_000_000 };
};

/** The instant a decoded time field holds (a normalised text, or the source of one Go reads but cannot write). */
export const instantOfTime = (value: string | UnencodableTime): Instant => timeInstant(value instanceof UnencodableTime ? value.source : value);

/** Go's `time.Time.IsZero`. */
export const isZeroTime = (t: Instant): boolean => t.seconds === ZERO_SECONDS && t.nanos === 0;

const pad = (n: number, width: number): string => String(n).padStart(width, "0");

/** The UTC fields of an instant. A year outside 1..9999 is an error, as it is for the driver. */
function fields(t: Instant): { date: string; clock: string } {
  const d = new Date(t.seconds * 1000);
  const year = d.getUTCFullYear();
  if (year < 1 || year > 9999) throw new RangeError(`time.Time year must be in range [1,9999], got ${String(year)}`);
  return {
    date: `${pad(year, 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`,
    clock: `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}`,
  };
}

/** Go's RFC 3339 encoding of a UTC time: `Z`, and the shortest exact fraction. */
export function toRfc3339(t: Instant): string {
  const { date, clock } = fields(t);
  const fraction = pad(t.nanos, 9).replace(/0+$/, "");
  return `${date}T${clock}${fraction === "" ? "" : `.${fraction}`}Z`;
}

/** A time kept as milliseconds since the epoch, as the answers print it. */
export const rfc3339OfMillis = (ms: number): string => toRfc3339(instantOfDate(new Date(ms)));
