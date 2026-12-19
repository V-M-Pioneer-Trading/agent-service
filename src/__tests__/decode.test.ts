import { hasUnencodable, UnencodableTime } from "../gateway/json";
import { contractsPageSchema, shipsPageSchema } from "../gateway/schema";
import { bool, DecodeError, decode, float64, foldName, int64, list, normaliseTime, struct, text, time, ZERO_TIME, type Schema } from "../gateway/decode";

const decodeAs = <S extends Schema>(schema: S, body: string) => decode(schema, Buffer.from(body));
const dec = <S extends Schema>(schema: S, body: string) => decode(schema, Buffer.from(body));

const inner = struct({ n: int64, s: text });
const thing = struct({ id: text, count: int64, ok: bool, at: time, items: list(inner), sub: inner });

describe("zero values and absent members", () => {
  const zero = { id: "", count: 0n, ok: false, at: ZERO_TIME, items: null, sub: { n: 0n, s: "" } };
  it.each(["", "null", "{}", '{"unknown":[1,{"deep":null}]}'])("%j is the zero value", (body) => {
    expect(dec(thing, body)).toEqual(zero);
  });
  it("null members change nothing", () => {
    expect(dec(thing, '{"id":null,"count":null,"ok":null,"at":null,"items":null,"sub":null}')).toEqual(zero);
    expect(dec(thing, '{"id":"a","id":null}').id).toBe("a");
  });
  it("an empty list stays empty, a null element is a zero element", () => {
    expect(dec(thing, '{"items":[]}').items).toEqual([]);
    expect(dec(thing, '{"items":[null,{}]}').items).toEqual([zero.sub, zero.sub]);
  });
  it("a body of only whitespace is an error, not a zero value", () => {
    expect(() => dec(thing, "  \n")).toThrow(DecodeError);
  });
  it("members come out in schema order", () => {
    expect(Object.keys(dec(thing, '{"sub":{"s":"x"},"id":"i"}'))).toEqual(["id", "count", "ok", "at", "items", "sub"]);
  });
});

describe("null resets a list, and only a list", () => {
  it("sets an earlier list back to null, at every depth", () => {
    expect(dec(thing, '{"items":[{"n":1}],"items":null}').items).toBeNull();
    expect(dec(thing, '{"items":[],"ITEMS":null}').items).toBeNull();
    expect(dec(thing, '{"items":null,"items":[{"n":2}]}').items).toEqual([{ n: 2n, s: "" }]);
    expect(dec(thing, '{"sub":{"n":4},"sub":null,"id":"a","id":null,"count":5,"count":null}')).toMatchObject({ sub: { n: 4n }, id: "a", count: 5n });
  });
  it("applies to data, cargo.inventory, modules, mounts, deposits and terms.deliver", () => {
    const ship = decodeAs(shipsPageSchema, '{"data":[{"modules":[{}],"modules":null,"mounts":[{"deposits":["x"],"deposits":null}],"cargo":{"inventory":[{}],"inventory":null}}],"data":null}');
    expect(ship.data).toBeNull();
    const one = decodeAs(shipsPageSchema, '{"data":[{"modules":[{}],"modules":null,"mounts":[{"deposits":["x"],"deposits":null}],"mounts":[{"deposits":["x"],"deposits":null}],"cargo":{"inventory":[{}],"inventory":null}}]}').data?.[0];
    expect(one?.modules).toBeNull();
    expect(one?.cargo.inventory).toBeNull();
    expect(one?.mounts?.[0]?.deposits).toBeNull();
    const contract = decodeAs(contractsPageSchema, '{"data":[{"terms":{"deliver":[{}],"deliver":null}}]}').data?.[0];
    expect(contract?.terms.deliver).toBeNull();
  });
});

describe("member names", () => {
  it("match case-insensitively but not across punctuation", () => {
    expect(dec(inner, '{"N":5,"S":"x"}')).toEqual({ n: 5n, s: "x" });
    expect(dec(struct({ startingFaction: text }), '{"starting_faction":"F","STARTINGFACTION":"G"}')).toEqual({ startingFaction: "G" });
  });
  it("fold like Go's bytes.EqualFold: long s, Kelvin sign, final sigma, but not dotless i or sharp s", () => {
    expect(foldName("ſymbol")).toBe(foldName("symbol"));
    expect(foldName("Key")).toBe(foldName("key"));
    expect(foldName("ς")).toBe(foldName("σ"));
    expect(foldName("ẞ")).toBe(foldName("ß"));
    expect(foldName("ß")).not.toBe(foldName("ss"));
    expect(foldName("ı")).not.toBe(foldName("i"));
    expect(foldName("İ")).not.toBe(foldName("i"));
    expect(dec(struct({ symbol: text }), '{"ſYMBOL":"bound"}')).toEqual({ symbol: "bound" });
    expect(dec(struct({ symbol: text }), '{"ıymbol":"no"}')).toEqual({ symbol: "" });
  });
  it("the last repeat wins; objects and arrays merge into the earlier one, like Go", () => {
    expect(dec(thing, '{"id":"a","ID":"b","id":"c"}').id).toBe("c");
    expect(dec(thing, '{"sub":{"n":1,"s":"keep"},"sub":{"n":2}}').sub).toEqual({ n: 2n, s: "keep" });
    expect(dec(thing, '{"items":[{"n":1,"s":"a"},{"n":2}],"items":[{"n":9}]}').items).toEqual([{ n: 9n, s: "a" }]);
  });
});

describe("integers are int64", () => {
  it("survive exactly, at the edges and beyond 2^53", () => {
    expect(dec(thing, '{"count":9007199254740993}').count).toBe(9007199254740993n);
    expect(dec(thing, '{"count":9223372036854775807}').count).toBe(9223372036854775807n);
    expect(dec(thing, '{"count":-9223372036854775808}').count).toBe(-9223372036854775808n);
    expect(dec(thing, '{"count":-0}').count).toBe(0n);
  });
  it.each(["1.5", "5.0", "1e3", "1E3", "9223372036854775808", "-9223372036854775809", '"5"', "true", "{}", "[]"])("%s is not an int64", (v) => {
    expect(() => dec(thing, `{"count":${v}}`)).toThrow(DecodeError);
  });
});

describe("floats are float64, read like Go's strconv.ParseFloat", () => {
  const f = struct({ v: float64 });
  it.each([
    ["0.999", 0.999],
    ["0.5", 0.5],
    ["1", 1],
    ["0", 0],
    ["1E2", 100],
    ["1.5e-7", 1.5e-7],
    ["2.5E+3", 2500],
    ["9007199254740993", 9007199254740992],
    ["1.7976931348623157e308", Number.MAX_VALUE],
    ["5e-324", 5e-324],
    ["1e-400", 0],
  ])("%s is %d", (raw, want) => {
    expect(dec(f, `{"v":${raw}}`).v).toBe(want);
  });
  it("-0 stays negative zero; absent and null are 0, null keeps an earlier repeat", () => {
    expect(Object.is(dec(f, '{"v":-0}').v, -0)).toBe(true);
    expect(Object.is(dec(f, "{}").v, 0)).toBe(true);
    expect(dec(f, '{"v":null}').v).toBe(0);
    expect(dec(f, '{"v":0.25,"v":null}').v).toBe(0.25);
  });
  it.each([
    ["1e400", "cannot unmarshal number 1e400 into a float64"],
    ["-1e400", "cannot unmarshal number -1e400 into a float64"],
    ['"0.5"', "cannot unmarshal string into a value of type float64"],
    ["true", "cannot unmarshal bool into a value of type float64"],
    ["{}", "cannot unmarshal object into a value of type float64"],
    ["[]", "cannot unmarshal array into a value of type float64"],
  ])("%s is refused: %s", (raw, message) => {
    expect(() => dec(f, `{"v":${raw}}`)).toThrow(new DecodeError(message));
  });
  it("a worn ship decodes: condition and integrity are fractions on frame, reactor and engine", () => {
    const part = '{"condition":0.999,"integrity":0.5}';
    const ship = dec(shipsPageSchema, `{"data":[{"symbol":"RADOMSKY-1","frame":${part},"reactor":${part},"engine":${part}}]}`).data?.[0];
    for (const c of [ship?.frame, ship?.reactor, ship?.engine]) expect([c?.condition, c?.integrity]).toEqual([0.999, 0.5]);
  });
});

// The decoding of ships and contracts, once pinned by the contract suite's reads of GET /ships and /contracts
// (retired with those routes, meta#306). The reconcile still reads both through these page schemas.
describe("the pages the reconcile reads (shipsPageSchema, contractsPageSchema)", () => {
  it.each([
    ["ships", shipsPageSchema],
    ["contracts", contractsPageSchema],
  ] as const)("%s: order is kept, meta is read and dropped, an empty list is [] and a missing or null one is null", (name, schema) => {
    const key = name === "ships" ? "symbol" : "id";
    const page = dec(schema, `{"data":[{"${key}":"a"},{"${key}":"b"},{"${key}":"c"}],"meta":{"total":3,"page":1,"limit":20}}`);
    expect((page.data as Record<string, unknown>[]).map((item) => item[key])).toEqual(["a", "b", "c"]);
    expect(page.meta).toEqual({ total: 3n, page: 1n, limit: 20n });
    expect(dec(schema, '{"data":[],"meta":{"total":0,"page":1,"limit":20}}').data).toEqual([]);
    for (const body of ['{"meta":{"total":0}}', '{"data":null}', "{}", "", "null"]) expect(dec(schema, body).data).toBeNull();
  });
  it.each([
    ["ships", shipsPageSchema],
    ["contracts", contractsPageSchema],
  ] as const)("%s: a null element is a zero element", (name, schema) => {
    const zero =
      name === "ships"
        ? {
            symbol: "",
            registration: { name: "", factionSymbol: "", role: "" },
            nav: { systemSymbol: "", waypointSymbol: "", status: "", flightMode: "" },
            crew: { current: 0n, required: 0n, capacity: 0n, rotation: "", morale: 0n, wages: 0n },
            cargo: { capacity: 0n, units: 0n, inventory: null },
            fuel: { current: 0n, capacity: 0n, consumed: { amount: 0n, timestamp: ZERO_TIME } },
            modules: null,
            mounts: null,
          }
        : {
            id: "",
            factionSymbol: "",
            type: "",
            terms: { deadline: ZERO_TIME, payment: { onAccepted: 0n, onFulfilled: 0n }, deliver: null },
            accepted: false,
            fulfilled: false,
            expiration: ZERO_TIME,
            deadlineToAccept: ZERO_TIME,
          };
    const page = dec(schema, '{"data":[null,{}]}');
    expect(page.data).toHaveLength(2);
    expect(page.data?.[0]).toMatchObject(zero);
    expect(page.data?.[1]).toMatchObject(zero);
  });
  it.each([
    ["ships", shipsPageSchema],
    ["contracts", contractsPageSchema],
  ] as const)("%s: a data member that is not a list, and a malformed meta, are errors", (_name, schema) => {
    for (const body of ['{"data":{}}', '{"data":[1]}', '{"data":[],"meta":{"total":"x"}}', '{"data":[],"meta":[]}']) {
      expect(() => dec(schema, body)).toThrow(DecodeError);
    }
  });
  it("a string where the fraction belongs is still an error, for frame, reactor and engine", () => {
    for (const part of ["frame", "reactor", "engine"]) {
      expect(() => dec(shipsPageSchema, `{"data":[{"${part}":{"condition":"0.999"}}]}`)).toThrow(DecodeError);
      expect(() => dec(shipsPageSchema, `{"data":[{"${part}":{"integrity":"0.5"}}]}`)).toThrow(DecodeError);
    }
  });
  it("every time in a ship is treated alike: normalised, the offset kept", () => {
    const ship = dec(
      shipsPageSchema,
      '{"data":[{"nav":{"route":{"arrival":"2026-01-02T03:04:05.500Z"}},"fuel":{"consumed":{"timestamp":"2026-01-02T05:04:05+02:00"}}}]}',
    ).data?.[0];
    expect(ship?.nav.route.arrival).toBe("2026-01-02T03:04:05.5Z");
    expect(ship?.fuel.consumed.timestamp).toBe("2026-01-02T05:04:05+02:00");
  });
});

describe("types do not coerce", () => {
  it.each([
    ['{"id":5}'],
    ['{"id":true}'],
    ['{"id":{}}'],
    ['{"ok":"true"}'],
    ['{"ok":1}'],
    ['{"items":{}}'],
    ['{"items":[1]}'],
    ['{"sub":[]}'],
    ['{"sub":"x"}'],
    ['{"at":5}'],
    ["[]"],
    ['"text"'],
    ["7"],
    ["true"],
    ['{"id":"x"} trailing'],
    ['{"id":"x"}{}'],
  ])("%s is an error", (body) => {
    expect(() => dec(thing, body)).toThrow(DecodeError);
  });
});

describe("times", () => {
  it.each([
    ["2026-01-02T03:04:05Z", "2026-01-02T03:04:05Z"],
    ["2026-01-02T03:04:05.000Z", "2026-01-02T03:04:05Z"],
    ["2026-01-02T03:04:05.100Z", "2026-01-02T03:04:05.1Z"],
    ["2026-01-02T03:04:05.120Z", "2026-01-02T03:04:05.12Z"],
    ["2026-01-02T03:04:05.123456789Z", "2026-01-02T03:04:05.123456789Z"],
    ["2026-01-02T03:04:05.9999999999Z", "2026-01-02T03:04:05.999999999Z"],
    ["2026-01-02T03:04:05.1000000009Z", "2026-01-02T03:04:05.1Z"],
    ["2026-01-02T03:04:05+00:00", "2026-01-02T03:04:05Z"],
    ["2026-01-02T03:04:05-00:00", "2026-01-02T03:04:05Z"],
    ["2026-01-02T03:04:05+02:00", "2026-01-02T03:04:05+02:00"],
    ["2026-01-02T03:04:05.500-05:30", "2026-01-02T03:04:05.5-05:30"],
    ["2026-01-02T03:04:05+00:30", "2026-01-02T03:04:05+00:30"],
    ["2026-01-02T03:04:05-00:45", "2026-01-02T03:04:05-00:45"],
    ["2026-01-02T3:04:05Z", "2026-01-02T03:04:05Z"],
    ["2026-01-02T03:04:05,5Z", "2026-01-02T03:04:05.5Z"],
    ["2026-01-02T03:04:05+00:60", "2026-01-02T03:04:05+01:00"],
    ["2026-01-02T03:04:05-00:60", "2026-01-02T03:04:05-01:00"],
    ["2026-01-02T03:04:05+02:60", "2026-01-02T03:04:05+03:00"],
    ["2026-01-02T03:04:05+23:59", "2026-01-02T03:04:05+23:59"],
    ["2026-01-02T03:04:05+00:00", "2026-01-02T03:04:05Z"],
    ["2024-02-29T00:00:00Z", "2024-02-29T00:00:00Z"],
    ["0000-01-01T00:00:00Z", "0000-01-01T00:00:00Z"],
    ["9999-12-31T23:59:59Z", "9999-12-31T23:59:59Z"],
  ])("%s is written back as %s", (sent, back) => {
    expect(normaliseTime(sent)).toBe(back);
    expect(dec(thing, JSON.stringify({ at: sent })).at).toBe(back);
  });

  it.each([
    "2026-01-02 03:04:05Z", "2026-01-02t03:04:05z", "2026-01-02T03:04:05", "2026-01-02", "", " 2026-01-02T03:04:05Z", "2026-01-02T03:04:05Z ",
    "2026-12-31T23:59:60Z", "2026-13-02T03:04:05Z", "2026-00-02T03:04:05Z", "2026-02-30T03:04:05Z", "2025-02-29T00:00:00Z", "1900-02-29T00:00:00Z", "2026-01-00T03:04:05Z",
    "2026-01-02T24:04:05Z", "2026-01-02T03:60:05Z", "2026-01-02T03:04:05+0200", "2026-01-02T03:04:05+25:00", "2026-01-02T03:04:05+24:61", "2026-01-02T03:04:05+02:61",
    "2026-01-02T123:04:05Z", "2026-01-02T03:04:05,Z", "2026-01-02T03:04:05.Z", "2026-1-2T3:4:5Z", "2026-01-02T03:04:05١Z",
  ])("%j is not a time", (sent) => {
    expect(() => dec(thing, JSON.stringify({ at: sent }))).toThrow(DecodeError);
  });

  it.each(["+24:00", "-24:00", "+23:60", "+24:05", "-24:60"])("a zone offset of %s is read, and cannot be written", (zone) => {
    expect(normaliseTime(`2026-01-02T03:04:05${zone}`)).toBeInstanceOf(UnencodableTime);
    expect(hasUnencodable(dec(thing, JSON.stringify({ at: `2026-01-02T03:04:05${zone}` })))).toBe(true);
  });

  it("is judged on the source text: an escape can never be a time", () => {
    expect(() => dec(thing, '{"at":"2026-01-02T03:04:05\\u005a"}')).toThrow(DecodeError);
    expect(() => dec(thing, '{"at":"2026-01-02T03:04:05Z"}')).not.toThrow();
  });
});
