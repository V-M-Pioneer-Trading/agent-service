import { instantOfDate, instantOfTime, isZeroTime, rfc3339OfMillis, toRfc3339 } from "../db/time";
import { UnencodableTime } from "../gateway/json";

describe("times", () => {
  it("an offset is applied, not kept: the same instant in UTC", () => {
    expect(toRfc3339(instantOfTime("2026-03-04T07:06:07+02:00"))).toBe("2026-03-04T05:06:07Z");
    expect(toRfc3339(instantOfTime("2026-03-03T23:36:07-05:30"))).toBe("2026-03-04T05:06:07Z");
    // digits beyond the ninth are cut off, like Go
    expect(toRfc3339(instantOfTime("2026-03-04T05:06:07.1234567891Z"))).toBe("2026-03-04T05:06:07.123456789Z");
  });

  it("an UnencodableTime (offset of a day or more) is still an instant", () => {
    expect(toRfc3339(instantOfTime(new UnencodableTime("2026-03-04T05:06:07+24:00")))).toBe("2026-03-03T05:06:07Z");
  });

  it("the zero time is 0001-01-01T00:00:00Z whatever zone it is written in, and nothing else is", () => {
    expect(isZeroTime(instantOfTime("0001-01-01T00:00:00Z"))).toBe(true);
    expect(isZeroTime(instantOfTime("0001-01-01T01:00:00+01:00"))).toBe(true);
    expect(isZeroTime(instantOfTime("0001-01-01T00:00:00.000000001Z"))).toBe(false);
    expect(isZeroTime(instantOfTime("0001-01-01T00:00:01Z"))).toBe(false);
    expect(isZeroTime(instantOfTime("2026-03-04T05:06:07Z"))).toBe(false);
  });

  it("a year outside 1..9999 is refused", () => {
    expect(() => toRfc3339(instantOfTime("0001-01-01T00:00:00+01:00"))).toThrow(/year must be in range/);
    expect(toRfc3339(instantOfTime("0001-01-01T00:00:01Z"))).toBe("0001-01-01T00:00:01Z");
    expect(toRfc3339(instantOfTime("9999-12-31T23:59:59Z"))).toBe("9999-12-31T23:59:59Z");
  });

  it("an offset that carries the year past 9999 is refused too", () => {
    expect(() => toRfc3339(instantOfTime("9999-12-31T23:59:59-01:00"))).toThrow(/year must be in range/);
  });

  it("years below 100 are years, not 19xx", () => {
    expect(toRfc3339(instantOfTime("0050-06-01T00:00:00Z"))).toBe("0050-06-01T00:00:00Z");
  });

  it("an instant from a Date keeps the milliseconds as nanoseconds", () => {
    expect(instantOfDate(new Date("2026-03-04T05:06:07.123Z"))).toEqual({ seconds: 1772600767, nanos: 123000000 });
    expect(instantOfDate(new Date("1969-12-31T23:59:59.500Z"))).toEqual({ seconds: -1, nanos: 500000000 });
    expect(rfc3339OfMillis(1772600767120)).toBe("2026-03-04T05:06:07.12Z");
  });

  it("RFC 3339 output is Go's: Z, the shortest exact fraction", () => {
    expect(toRfc3339({ seconds: 1772600767, nanos: 0 })).toBe("2026-03-04T05:06:07Z");
    expect(toRfc3339({ seconds: 1772600767, nanos: 120000000 })).toBe("2026-03-04T05:06:07.12Z");
    expect(toRfc3339({ seconds: 1772600767, nanos: 123456789 })).toBe("2026-03-04T05:06:07.123456789Z");
    expect(toRfc3339({ seconds: 1772600767, nanos: 1 })).toBe("2026-03-04T05:06:07.000000001Z");
  });
});
