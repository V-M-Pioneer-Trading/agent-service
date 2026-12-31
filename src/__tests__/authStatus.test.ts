import http from "node:http";
import type { AddressInfo } from "node:net";
import { createUniverseSource, MAX_STATUS_BYTES, statusUrlFrom } from "../authStatus";

describe("the status URL", () => {
  it("is the introspection URL with /status in place of /introspect", () => {
    expect(statusUrlFrom("http://auth:3005/auth/v1/introspect")).toBe("http://auth:3005/auth/v1/status");
  });
  it("is not guessed from any other URL", () => {
    expect(statusUrlFrom("http://auth:3005/auth/v1/check")).toBeNull();
  });
});

describe("the universe's reset date, read from auth-service", () => {
  let server: http.Server;
  let url: string;
  let answer: (res: http.ServerResponse) => void;
  const requests: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests.push(`${req.method ?? ""} ${req.url ?? ""} ${req.headers.authorization ?? "-"}`);
      answer(res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/auth/v1/status`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const body = (text: string, status = 200) => (res: http.ServerResponse): void => {
    res.statusCode = status;
    res.end(text);
  };

  it.each([
    ["2026-12-13", "2026-12-13T00:00:00.000Z"],
    ["2026-12-13T02:00:00+02:00", "2026-12-13T00:00:00.000Z"],
  ])("%s is read as %s, with one request that carries no credential", async (resetDate, instant) => {
    answer = body(JSON.stringify({ state: "active", resetDate }));
    requests.length = 0;
    expect(await createUniverseSource(url)()).toBe(instant);
    expect(requests).toEqual(["GET /auth/v1/status -"]);
  });

  it.each([
    ["no date", body('{"state":"active"}')],
    ["a null date", body('{"resetDate":null}')],
    ["a word", body('{"resetDate":"soon"}')],
    ["no JSON", body("<html>")],
    ["a 500", body('{"resetDate":"2026-12-13"}', 500)],
    ["a redirect", (res: http.ServerResponse) => void res.writeHead(302, { location: "/elsewhere" }).end()],
    ["an answer over the cap", body(JSON.stringify({ resetDate: "2026-12-13", filler: "x".repeat(MAX_STATUS_BYTES) }))],
  ])("%s is unknown", async (_name, respond) => {
    answer = respond;
    expect(await createUniverseSource(url)()).toBeNull();
  });

  it("an answer that does not come in time is unknown", async () => {
    answer = () => undefined;
    expect(await createUniverseSource(url, 50)()).toBeNull();
  });

  // The fault of navigation-service#71: a budget that ends with the headers would leave this read, and the watcher, waiting for good.
  it("an answer whose body stalls after its headers is unknown once the time is up", async () => {
    answer = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"resetDate":');
    };
    expect(await createUniverseSource(url, 100)()).toBeNull();
  });

  it("hands over both dates of one read, the next predicted reset with it", async () => {
    answer = body(JSON.stringify({ state: "HEALTHY", resetDate: "2026-12-13", nextPredictedReset: "2026-12-20T13:00:00+01:00" }));
    const seen: unknown[] = [];
    await createUniverseSource(url, undefined, (dates) => { seen.push(dates); return Promise.resolve(); })();
    expect(seen).toEqual([{ resetDate: "2026-12-13T00:00:00.000Z", nextResetAt: "2026-12-20T12:00:00.000Z" }]);
  });

  it("no URL, no request", async () => {
    requests.length = 0;
    expect(await createUniverseSource(null)()).toBeNull();
    expect(requests).toEqual([]);
  });
});
