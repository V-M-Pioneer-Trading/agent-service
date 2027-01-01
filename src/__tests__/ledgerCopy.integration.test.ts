/**
 * @file The one-off copy of the ledger and the rank from MySQL to MongoDB (meta#574), when TEST_MYSQL_HOST and TEST_MONGODB_URI
 * are set: every earnings and rank route answers byte for byte as before, a half copy is finished and not taken for a whole one,
 * nothing is copied over a store that holds something, and a booking that arrives while the copy runs is made after it.
 */

import { BSON, MongoClient } from "mongodb";
import request from "supertest";
import { COUNTERS, CYCLES, ENTRIES, LEDGERS, RANK } from "../db/ledgerCollections";
import { LEDGER_MARKER, MARKERS } from "../db/ledgerCopy";
import { LedgerDatabase } from "../db/ledgerDatabase";
import { migrate } from "../db/migrate";
import { mongoTarget, openMongo } from "../db/mongo";
import { MysqlSql, type Sql, type SqlValue } from "../db/sql";
import { Earnings } from "../ledger/earnings";
import { MongoLedgerStore } from "../ledger/mongoStore";
import { SqlLedgerStore, type EntryRow, type EntryType, type LedgerStore } from "../ledger/store";
import { Rank } from "../rank";
import { MongoRankStore } from "../rank/mongoStore";
import { SqlRankStore, type RankStore } from "../rank/store";
import { createTestApp, noGateway } from "../testSupport/createTestApp";

const host = process.env.TEST_MYSQL_HOST;
const uri = process.env.TEST_MONGODB_URI;
const DB = "agent-ledger-copy-test";
const config = {
  host: host ?? "",
  port: process.env.TEST_MYSQL_PORT ?? "3306",
  user: "root",
  password: process.env.TEST_MYSQL_PASSWORD ?? "example",
  database: `${process.env.TEST_MYSQL_DATABASE ?? "vnm-agent-db"}-ledger-copy`,
};

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
/** More than one batch of the copy. */
const ENTRY_COUNT = 1200;
const OWNER = { symbol: "MINE", headquarters: "X1-A-1" };
const PATHS = [
  "earnings",
  "earnings?hours=168",
  "earnings/ships?hours=168",
  "earnings/ships",
  "earnings/kinds?hours=168",
  "earnings/contracts",
  "earnings/cycle?cycle=Run-a",
  "earnings/cycle?cycle=run-A",
  "earnings/cycle?cycle=m-3",
  "earnings/routes?window=1h",
  "earnings/routes?window=6h",
  "earnings/routes?window=reset",
  "rank",
];

const TYPES: readonly EntryType[] = ["sale", "cargo_purchase", "fuel", "contract_accept", "contract_fulfil", "ship", "difference"];
const pick = <T>(list: readonly T[], i: number): T => list[i % list.length] as T;

const mongo = (): MongoClient => {
  const made = openMongo({ srvHost: "", uri: uri ?? "" }, () => undefined);
  if (made === null) throw new Error("no client");
  return made;
};

/** Entry `i` of a ledger, spread over the last week, with every member set in some and empty in others. */
function entry(ledgerId: bigint, i: number): EntryRow {
  const type = pick(TYPES, i);
  const payment = type === "contract_accept" || type === "contract_fulfil";
  const labelled = i % 3 !== 0 && type !== "difference";
  const received = NOW - (ENTRY_COUNT - i) * 480_000 - (i % 1000);
  return {
    ledgerId,
    movementKey: `${String(ledgerId)}-${String(i)}`,
    type,
    class: type === "difference" ? "difference" : type === "ship" ? "investment" : "work",
    // Past 2^31, and one past 2^53.
    amount: i === 7 ? 9007199254740993n : BigInt(i % 2 === 0 ? 1 : -1) * (3_000_000_000n + BigInt(i)),
    creditsAfter: 5_000_000_000n + BigInt(i),
    occurredAt: received - 123,
    receivedAt: received,
    shipSymbol: payment || type === "difference" ? null : pick(["S-1", "S-2", "S-10"], i),
    waypointSymbol: i % 5 === 0 ? null : "X1-A-2",
    subject: pick(["IRON", "FUEL", null], i),
    units: i % 4 === 0 ? null : BigInt(i % 40),
    contractId: payment ? pick(["C-1", "c-1"], i) : null,
    labelKind: labelled ? pick(["mining", "trade", "Trade"], i) : null,
    labelCycle: labelled ? pick(["Run-a", "run-A", "m-3", `m-${String(i % 20)}`], i) : null,
    labelContract: labelled && i % 2 === 0 ? "C-1" : null,
    routeFrom: labelled && i % 4 !== 1 ? "X1-F" : null,
    routeTo: labelled && i % 4 === 2 ? "X1-T" : null,
    routeGood: labelled ? pick(["IRON", "ICE", null], i) : null,
  };
}

/** A ledger of an older universe, ours of this one, and another agent's; cycles; a ranking. */
async function seed(sql: Sql): Promise<void> {
  const books = new SqlLedgerStore(sql);
  const open = (agentSymbol: string, countsSince: number) => books.open({ agentSymbol, headquarters: "X1-A-1", countsSince, openingCredits: 9007199254740995n, openerGameTime: countsSince - 1 });
  const old = await open("MINE", NOW - 900 * 3_600_000);
  await books.add(entry(old.id, 1), 1n);
  await books.setResetDate(old.id, "2026-12-01");
  await books.setEndedAt(old.id, NOW - 800 * 3_600_000 + 5);
  const ours = await open("MINE", NOW - 170 * 3_600_000 - 7);
  const other = await open("OTHER", NOW - 3_600_000);
  await sql.transaction(async (connection) => {
    const tx = new SqlLedgerStore(connection);
    for (let i = 0; i < ENTRY_COUNT; i++) await tx.add(entry(ours.id, i), BigInt(i));
    for (let i = 0; i < 3; i++) await tx.add(entry(other.id, i), BigInt(i));
  });
  await books.setChecked(ours.id, { sentAt: NOW - 61_001, receivedAt: NOW - 60_002, credits: 5_000_001_199n });
  await books.setResetDate(ours.id, "2026-12-06");
  for (const [i, cycle] of ["Run-a", "run-A", "m-3", "m-4"].entries()) {
    const finishedAt = NOW - i * 7_200_000 - 11;
    await books.addCycle(ours.id, { cycle, kind: "mining", from: "X1-F", to: i % 2 === 0 ? "X1-T" : null, good: null, startedAt: finishedAt - 90_500, finishedAt });
  }
  const rank = new SqlRankStore(sql);
  await rank.observe({ resetDate: "2026-12-06", nextResetAt: "2026-12-20T16:00:00.000Z" });
  const generation = await rank.claim(NOW - 1000, NOW - 3_600_000);
  await rank.save(generation ?? -1n, { rank: 2, agents: 40, top: [{ symbol: "A", credits: 9007199254740993n }, { symbol: "B", credits: 3_000_000_000n }], computedAt: NOW - 999 });
}

/** Status and bytes of every earnings and rank route over these stores. */
async function answers(store: LedgerStore, ranks: RankStore): Promise<[string, number, string][]> {
  const earnings = new Earnings({ store, agent: () => Promise.resolve(OWNER), clock: () => NOW });
  const rank = new Rank({ store: ranks, gateway: noGateway, ourSymbol: () => Promise.resolve("MINE") });
  const { app } = createTestApp({ earnings, rank });
  const out: [string, number, string][] = [];
  for (const path of PATHS) {
    const res = await request(app).get(`/api/agent/v1/${path}`);
    out.push([path, res.status, res.text]);
  }
  return out;
}

(host === undefined || uri === undefined ? describe.skip : describe)("the one-off copy of the ledger and the rank", () => {
  jest.setTimeout(60_000);
  let sql: MysqlSql;
  let admin: MongoClient;
  let client: MongoClient;
  const log: string[] = [];
  const open: LedgerDatabase[] = [];
  const statements: string[] = [];

  /** A process's door to the store. `through` sees every statement to MySQL, and can hold or break it. */
  const connect = (through: (text: string) => Promise<void> = () => Promise.resolve()): LedgerDatabase => {
    const watched: Sql = {
      execute: async (text: string, params?: readonly SqlValue[]) => {
        statements.push(text);
        await through(text);
        return await sql.execute(text, params);
      },
      transaction: (fn) => sql.transaction(fn),
      ping: () => sql.ping(),
      close: () => Promise.resolve(),
    };
    const db = new LedgerDatabase(client, watched, (line) => log.push(line), DB);
    open.push(db);
    return db;
  };
  const count = (name: string): Promise<number> => admin.db(DB).collection(name).countDocuments();

  beforeAll(async () => {
    const first = new MysqlSql({ ...config, database: "mysql" });
    try {
      await first.execute(`DROP DATABASE IF EXISTS \`${config.database}\``);
      await first.execute(`CREATE DATABASE \`${config.database}\``);
    } finally {
      await first.close();
    }
    sql = new MysqlSql(config);
    await migrate(sql, () => undefined);
    await seed(sql);
    admin = mongo();
    client = mongo();
  });
  beforeEach(async () => {
    log.length = 0;
    statements.length = 0;
    await admin.db(DB).dropDatabase();
  });
  afterEach(async () => {
    for (const db of open.splice(0)) await db.stop();
  });
  afterAll(async () => {
    await client.close();
    await admin.close();
    await sql.close();
  });

  it("answers every earnings and rank route byte for byte as MySQL did, and says what it copied", async () => {
    const before = await answers(new SqlLedgerStore(sql), new SqlRankStore(sql));
    expect(before.map(([, status]) => status)).toEqual(PATHS.map(() => 200));
    const db = connect();
    const after = await answers(new MongoLedgerStore(db), new MongoRankStore(db));
    expect(after).toEqual(before);
    const lines = log.filter((l) => l.startsWith("ledger copied from MySQL in "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("ledgers mysql=3 mongodb=3");
    expect(lines[0]).toContain(`entries mysql=${String(ENTRY_COUNT + 4)} mongodb=${String(ENTRY_COUNT + 4)}`);
    expect(lines[0]).toContain("cycles mysql=4 mongodb=4");
    expect(lines[0]).toContain("rank mysql=1 mongodb=1");
    const [sum] = await sql.execute("SELECT SUM(amount) FROM ledger_entry");
    expect(lines[0]).toContain(`amountSum mysql=${String(sum?.[0])} mongodb=${String(sum?.[0])}`);
    expect(statements.filter((s) => !s.startsWith("SELECT "))).toEqual([]);
  });

  it("sends no command of 64 KB, which could hang for ever", async () => {
    const sizes: number[] = [];
    const target = mongoTarget({ srvHost: "", uri: uri ?? "" });
    const watched = new MongoClient(target?.url ?? "", { ...target?.options, monitorCommands: true });
    watched.on("commandStarted", (e) => sizes.push(BSON.calculateObjectSize(e.command)));
    try {
      const db = new LedgerDatabase(watched, sql, (l) => log.push(l), DB);
      await db.read(() => Promise.resolve());
      await db.stop();
    } finally {
      await watched.close();
    }
    expect(sizes.length).toBeGreaterThan(5);
    expect(Math.max(...sizes)).toBeLessThan(48 * 1024);
  });

  it("keeps every entry and ledger as it was", async () => {
    const before = new SqlLedgerStore(sql);
    const after = new MongoLedgerStore(connect());
    expect(await after.ledgers()).toEqual(await before.ledgers());
    for (const { id } of await before.ledgers()) expect(await after.entries(id)).toEqual(await before.entries(id));
  });

  it("copies once: a later start reads nothing from MySQL", async () => {
    await new MongoLedgerStore(connect()).ledgers();
    statements.length = 0;
    log.length = 0;
    expect(await new MongoLedgerStore(connect()).ledgers()).toHaveLength(3);
    expect(statements).toEqual([]);
    expect(log).toEqual([expect.stringContaining("ledger already copied from MySQL at ")]);
  });

  it("does not take a half copy for a whole one, and finishes it", async () => {
    let batches = 0;
    const broken = connect((text) => (text.includes("FROM ledger_entry WHERE id") && ++batches === 2 ? Promise.reject(new Error("connection lost")) : Promise.resolve()));
    await expect(new MongoLedgerStore(broken).ledgers()).rejects.toThrow("connection lost");
    expect(await count(ENTRIES)).toBe(500);
    expect(broken.reachable()).toBe(false);
    const whole = new MongoLedgerStore(connect());
    expect(await whole.ledgers()).toEqual(await new SqlLedgerStore(sql).ledgers());
    expect(await count(ENTRIES)).toBe(ENTRY_COUNT + 4);
    expect([await count(LEDGERS), await count(CYCLES), await count(RANK)]).toEqual([3, 4, 1]);
  });

  it("is not made over a store that holds something", async () => {
    await admin.db(DB).collection<{ _id: number }>(LEDGERS).insertOne({ _id: 99 });
    await expect(new MongoLedgerStore(connect()).ledgers()).rejects.toThrow(`the collection ${LEDGERS} is not empty`);
    expect(await count(LEDGERS)).toBe(1);
    expect(await count(MARKERS)).toBe(0);
  });

  it("is not done when the two sides disagree", async () => {
    await admin.db(DB).collection<{ _id: string; startedAt: Date }>(MARKERS).insertOne({ _id: LEDGER_MARKER, startedAt: new Date() });
    await admin.db(DB).collection<{ _id: number }>(CYCLES).insertOne({ _id: 9999 });
    await expect(new MongoLedgerStore(connect()).ledgers()).rejects.toThrow("cycles: MongoDB holds 5 rows, MySQL 4");
    expect(await admin.db(DB).collection<{ _id: string }>(MARKERS).findOne({ _id: LEDGER_MARKER })).not.toHaveProperty("copiedAt");
  });

  it("books what arrives while it runs once, after it, with the next number", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const db = connect((text) => (text.includes("FROM ledger_entry WHERE id") ? held : Promise.resolve()));
    db.start();
    const store = new MongoLedgerStore(db);
    const ours = (await new SqlLedgerStore(sql).ledgers())[1];
    const book = (): Promise<void> =>
      store.transaction(async (tx) => {
        // The ledger that was copied, not a new one beside it.
        const found = await tx.ledgersOf(OWNER.symbol, OWNER.headquarters);
        expect(found).toHaveLength(2);
        await tx.add({ ...entry(ours?.id ?? 0n, 1), movementKey: "arrived" }, 42n);
      });
    // Past the deadline the caller is answered and the write withdrawn; `Ledger` keeps the booking and makes it again.
    await expect(book()).rejects.toThrow("nothing was sent");
    expect(await count(ENTRIES)).toBeLessThan(ENTRY_COUNT);
    release();
    while (!log.some((l) => l.startsWith("ledger copied from MySQL"))) await new Promise((done) => setTimeout(done, 50));
    await book();
    const entries = await store.entries(ours?.id ?? 0n);
    expect(entries.filter((e) => e.movementKey === "arrived")).toHaveLength(1);
    expect(entries.at(-1)?.movementKey).toBe("arrived");
    expect(await count(ENTRIES)).toBe(ENTRY_COUNT + 5);
    const [{ max } = { max: 0 }] = await sql.execute("SELECT MAX(id) FROM ledger_entry").then((r) => [{ max: Number(r[0]?.[0]) }]);
    const counter = await admin.db(DB).collection<{ _id: string; seq: number }>(COUNTERS).findOne({ _id: "ledgerEntry" });
    expect(counter?.seq).toBe(max + 1);
  });
});
