import request from "supertest";
import { GatewayClient } from "../gateway/client";
import { MAX_WAITING_READS } from "../http/readQueue";
import { AGENTS_PAGE_SIZE, MAX_AGENT_PAGES, Rank, WALK_EVERY_MS } from "../rank";
import { createTestApp } from "../testSupport/createTestApp";
import { FakeGame, T0 } from "../testSupport/fakeGame";
import { MemoryRankStore } from "../testSupport/memoryRankStore";

const ROUTE = "/api/agent/v1/rank";
const MINUTE = 60_000;
const listed = (symbol: string, credits: number) => ({ symbol, headquarters: "X1-A-1", credits, startingFaction: "COSMIC", shipCount: 1 });
/** 25 others (two pages with ours), `A-01` the richest; ours has 500. */
const others = () => Array.from({ length: 25 }, (_, i) => listed(`A-${String(i + 1).padStart(2, "0")}`, 1000 - i * 30));

describe("our rank by credits", () => {
  let game: FakeGame;
  let url: string;
  let now: number;
  let store: MemoryRankStore;
  let log: string[];
  let ours: string | null;

  const rankOf = () => new Rank({ store, gateway: new GatewayClient(`${url}/proxy`), ourSymbol: () => Promise.resolve(ours), clock: () => now, log: (l) => log.push(l) });
  const walks = () => game.count("/proxy/agents?page=1&");

  beforeEach(async () => {
    game = new FakeGame();
    url = await game.listen();
    game.agents = [...others(), listed("MINE", 500)];
    now = T0;
    store = new MemoryRankStore();
    log = [];
    ours = "MINE";
  });
  afterEach(async () => {
    await game.close();
  });

  it("says nothing is stored before the first walk, over HTTP, to a visitor, without a call to the game", async () => {
    const { app } = createTestApp({ rank: rankOf() });
    const res = await request(app).get(ROUTE);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ranking: null, nextResetAt: null });
    expect(game.requests).toEqual([]);
  });

  it("has its own limit of waiting reads", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    store.read = async () => { reads++; await gate; return { ranking: null, nextResetAt: null }; };
    const { app } = createTestApp({ rank: rankOf() });
    const server = app.listen(0);
    let arrived = 0;
    server.on("request", () => arrived++);
    const waiting = Array.from({ length: MAX_WAITING_READS + 1 }, () => request(server).get(ROUTE).then((r) => r.status));
    while (arrived < MAX_WAITING_READS + 1) await new Promise(setImmediate);
    const refused = await request(server).get(ROUTE);
    expect([refused.status, refused.headers["retry-after"]]).toEqual([503, "1"]);
    release();
    expect(await Promise.all(waiting)).toEqual(Array(MAX_WAITING_READS + 1).fill(200));
    expect(reads).toBe(MAX_WAITING_READS + 1);
    server.close();
  });

  it("walks every page without a credential, and the read gives rank, count, the first three and the time", async () => {
    const rank = rankOf();
    await rank.observe({ resetDate: "2026-12-13T00:00:00.000Z", nextResetAt: "2026-12-20T00:00:00.000Z" });
    await rank.tick();
    const { app } = createTestApp({ rank });
    const before = game.requests.length;
    const res = await request(app).get(ROUTE);
    // 1000, 970, ... : A-01 to A-17 have more than 500 (A-17 has 520).
    expect(res.body).toEqual({
      ranking: { rank: 18, agents: 26, top: [{ symbol: "A-01", credits: 1000 }, { symbol: "A-02", credits: 970 }, { symbol: "A-03", credits: 940 }], computedAt: "2026-12-13T12:00:00Z" },
      nextResetAt: "2026-12-20T00:00:00Z",
    });
    expect(game.requests.length).toBe(before);
    expect(game.requests).toEqual(["GET /metrics", `GET /proxy/agents?page=1&limit=${String(AGENTS_PAGE_SIZE)}`, `GET /proxy/agents?page=2&limit=${String(AGENTS_PAGE_SIZE)}`]);
    expect(game.headers.filter((h) => h.authorization !== undefined)).toEqual([]);
  });

  it("gives equal credits the same rank, the next one after them, and orders the first three by symbol among equals", async () => {
    game.agents = [listed("Z", 900), listed("B", 900), listed("MINE", 500), listed("C", 500), listed("D", 100)];
    const rank = rankOf();
    await rank.tick();
    expect((await rank.read()).ranking).toMatchObject({ rank: 3, agents: 5, top: [{ symbol: "B" }, { symbol: "Z" }, { symbol: "C" }] });
  });

  it("walks once an hour at most, restarts included", async () => {
    let rank = rankOf();
    for (let minute = 0; minute < 60; minute += 5) {
      now = T0 + minute * MINUTE;
      if (minute % 15 === 0) rank = rankOf();
      await rank.tick();
    }
    expect(walks()).toBe(1);
    expect(game.count("/proxy/")).toBe(2);
    now = T0 + WALK_EVERY_MS;
    await rankOf().tick();
    expect(walks()).toBe(2);
    expect(game.count("/proxy/")).toBe(4);
  });

  it("does not walk, and spends nothing of the hour, while calls wait in the gateway's queues", async () => {
    const rank = rankOf();
    for (const queued of [{ interactive: 1, background: 0 }, { interactive: 0, background: 1 }]) {
      game.queued = queued;
      await rank.tick();
    }
    expect(game.count("/proxy/")).toBe(0);
    game.queued = { interactive: 0, background: 0 };
    now = T0 + 5 * MINUTE;
    await rank.tick();
    expect(walks()).toBe(1);
  });

  it("does not walk when the gateway's queues cannot be read", async () => {
    game.failTarget = "/metrics";
    await rankOf().tick();
    expect(game.count("/proxy/")).toBe(0);
  });

  it("does not walk before the copy says which agent is ours", async () => {
    ours = null;
    await rankOf().tick();
    expect(game.requests).toEqual([]);
  });

  it("stores nothing of a walk that fails half way, keeps the earlier rank, and tries again only an hour later", async () => {
    const rank = rankOf();
    await rank.tick();
    const first = await rank.read();
    game.failTarget = "/proxy/agents?page=2";
    now = T0 + WALK_EVERY_MS;
    await rank.tick();
    now += 5 * MINUTE;
    await rank.tick();
    expect(walks()).toBe(2);
    expect(await rank.read()).toEqual(first);
    expect(log.length).toBe(1);
  });

  it.each([
    ["our own agent is not listed", () => { ours = "GONE"; }],
    ["an agent was missed while the list moved", () => { game.afterAgentsPage = (page) => { if (page === 1) game.agents = [listed("NEW", 1), ...game.agents]; }; }],
    ["the list shrank", () => { game.afterAgentsPage = (page) => { if (page === 1) game.agents = game.agents.slice(1); }; }],
    ["the list is empty", () => { game.agents = []; }],
  ])("stores nothing when %s", async (_what, arrange) => {
    arrange();
    const rank = rankOf();
    await rank.tick();
    expect((await rank.read()).ranking).toBeNull();
    expect(log.length).toBe(1);
  });

  it("takes in an agent that joined at the end of the list during the walk", async () => {
    game.afterAgentsPage = (page) => { if (page === 1) game.agents = [...game.agents, listed("LATE", 2000)]; };
    const rank = rankOf();
    await rank.tick();
    expect((await rank.read()).ranking).toMatchObject({ rank: 19, agents: 27, top: [{ symbol: "LATE" }, { symbol: "A-01" }, { symbol: "A-02" }] });
  });

  it("gives up after one call on a list longer than the bound", async () => {
    game.agents = Array.from({ length: MAX_AGENT_PAGES * AGENTS_PAGE_SIZE + 1 }, (_, i) => listed(`N-${String(i)}`, i));
    ours = "N-0";
    await rankOf().tick();
    expect(game.count("/proxy/")).toBe(1);
    expect((await rankOf().read()).ranking).toBeNull();
  });

  it("drops the stored rank at a later reset date and works it out anew once the hour is over", async () => {
    const rank = rankOf();
    await rank.observe({ resetDate: "2026-12-13T00:00:00.000Z", nextResetAt: "2026-12-20T00:00:00.000Z" });
    await rank.tick();
    await rank.observe({ resetDate: "2026-12-13T00:00:00.000Z", nextResetAt: null });
    expect(await rank.read()).toMatchObject({ ranking: { rank: 18 }, nextResetAt: "2026-12-20T00:00:00Z" });

    await rank.observe({ resetDate: "2026-12-20T00:00:00.000Z", nextResetAt: "2026-12-27T00:00:00.000Z" });
    expect(await rank.read()).toEqual({ ranking: null, nextResetAt: "2026-12-27T00:00:00Z" });

    now = T0 + 30 * MINUTE;
    await rank.tick();
    expect(walks()).toBe(1);
    now = T0 + WALK_EVERY_MS;
    await rank.tick();
    expect((await rank.read()).ranking).not.toBeNull();
  });

  it("does not store a walk that started before a reset", async () => {
    const rank = rankOf();
    await rank.observe({ resetDate: "2026-12-13T00:00:00.000Z", nextResetAt: null });
    game.holdTarget = "/proxy/agents?page=2";
    const walking = rank.tick();
    await game.held_();
    await rank.observe({ resetDate: "2026-12-20T00:00:00.000Z", nextResetAt: null });
    game.release();
    await walking;
    expect((await rank.read()).ranking).toBeNull();
  });
});
