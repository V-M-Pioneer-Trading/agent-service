/**
 * @file Keeping the copy current from what we do (meta#297): every action's answer carries the changed parts of the ship,
 * the cargo, the agent or the contract, and `apply` writes them into the copy without a read of the game.
 *
 * One path table (`ACTIONS`) holds every action family: which path, which answer parts, and what each part changes. An answer older
 * than the row it would change is dropped (`answeredAt`; the stored agent still takes a balance the ledger vouches for), a part for a ship or contract the copy does not have is ignored unless it
 * is the whole object (a purchased ship, an accepted contract), and nothing here ever fails the action's caller: errors are logged,
 * like the history writes (persistence.ts).
 */

import { decode, type Decoded, type Schema } from "../gateway/decode";
import { stringifyJson } from "../gateway/json";
import {
  agentSchema,
  constructionSupplyPartsSchema,
  constructionSupplyRequestSchema,
  contractPartsSchema,
  creditPartsSchema,
  deliverPartsSchema,
  deliveryRequestSchema,
  extractionPartsSchema,
  flightPartsSchema,
  jumpPartsSchema,
  modulePartsSchema,
  mountPartsSchema,
  navPartsSchema,
  refuelPartsSchema,
  repairPartsSchema,
  shipSchema,
  shipyardMoneySchema,
  shipyardPartsSchema,
  surveyPartsSchema,
  tradePartsSchema,
  transactionMoneySchema,
  transferPartsSchema,
  transferRequestSchema,
  type Agent,
  type Contract,
  type Ship,
} from "../gateway/schema";
import type { Label, Ledger, Movement, MovementType } from "../ledger";
import type { Mutex } from "./mutex";
import { foldSymbol, type Behind, type Touched } from "./behind";
import type { CopyStore, Kind } from "./store";

type Cargo = Ship["cargo"];

/** The members of a ship an action's answer replaces. */
type ShipPatch = Partial<Pick<Ship, "nav" | "fuel" | "cargo" | "cooldown" | "mounts" | "modules">>;

/** What one answer changes. */
export interface Parts {
  agent?: Agent;
  /** `whole` replaces the ship (purchase ship) and may insert it; `patch` changes members of a ship the copy has. */
  ship?: { symbol: string; patch: ShipPatch; whole?: Ship; /** `whole` replaces a row the copy has and never inserts (repair). */ existingOnly?: boolean };
  /** The ship is gone (scrap): its row is deleted, unless the answer is older than the row. */
  gone?: string;
  /** A whole contract: accept, fulfil and deliver all answer with it. */
  contract?: Contract;
  /** The contract is new (negotiate): written only when the copy has no row of that id, never over one. */
  contractIsNew?: boolean;
  /** The receiver of a transfer gains `units` of `trade`. */
  transfer?: { to: string; trade: string; units: bigint };
  /** The credits the action moved, for the ledger; null when the answer's members for it cannot be read. */
  movement?: Movement | null;
}

export interface Action {
  readonly method: "POST" | "PATCH";
  /** On the path without its query; group 1 is the ship symbol, the contract id or the waypoint symbol, percent-encoded. */
  readonly pattern: RegExp;
  /** The answer's `data`, and (for deliver, transfer and construction supply) the request body, as the parts need them. */
  readonly data: Schema;
  readonly body?: Schema;
  /** The members of `data` only the ledger reads, when the movement needs them. */
  readonly money?: Schema;
  readonly parts: (key: string, data: unknown, body: unknown, money: unknown) => Parts | null;
}

// A part counts as there when it is not the decoder's zero value for a missing member.
const hasAgent = (a: Agent): boolean => a.symbol !== "";
const hasNav = (n: Ship["nav"]): boolean => n.waypointSymbol !== "";
const hasFuel = (f: Ship["fuel"]): boolean => f.capacity !== 0n;
const hasCargo = (c: Cargo): boolean => c.capacity !== 0n || c.inventory !== null;
const hasCooldown = (c: Ship["cooldown"]): boolean => c.shipSymbol !== "";

function shipPatch(p: { nav?: Ship["nav"]; fuel?: Ship["fuel"]; cargo?: Cargo; cooldown?: Ship["cooldown"]; mounts?: Ship["mounts"]; modules?: Ship["modules"] }): ShipPatch {
  const out: ShipPatch = {};
  if (p.nav !== undefined && hasNav(p.nav)) out.nav = p.nav;
  if (p.fuel !== undefined && hasFuel(p.fuel)) out.fuel = p.fuel;
  if (p.cargo !== undefined && hasCargo(p.cargo)) out.cargo = p.cargo;
  if (p.cooldown !== undefined && hasCooldown(p.cooldown)) out.cooldown = p.cooldown;
  if (p.mounts !== undefined && p.mounts !== null) out.mounts = p.mounts;
  if (p.modules !== undefined && p.modules !== null) out.modules = p.modules;
  return out;
}

/**
 * The ship a path names, and what its answer changes. `claimed` are the ship symbols the answer itself carries (the cooldown's, the
 * transaction's): one that is not the path's is an answer that does not belong to this path, and writes nothing.
 */
function shipParts(symbol: string, patch: ShipPatch, agent?: Agent, ...claimed: string[]): Parts | null {
  if (claimed.some((c) => c !== "" && c !== symbol)) return null;
  const parts: Parts = { ship: { symbol, patch } };
  if (agent !== undefined && hasAgent(agent)) parts.agent = agent;
  return Object.keys(patch).length === 0 && parts.agent === undefined ? null : parts;
}

/** Adds the movement an action's `transaction` tells of, to parts that are kept. `ship` is the path's. */
function paid(parts: Parts | null, type: MovementType, ship: string, agent: Agent, money: unknown): Parts | null {
  if (parts === null) return null;
  if (money === null) return { ...parts, movement: null };
  const t = (money as Decoded<typeof transactionMoneySchema>).transaction;
  const movement: Movement = { type, price: t.totalPrice, agent, shipSymbol: ship, waypointSymbol: t.waypointSymbol, subject: t.tradeSymbol, units: t.units, contractId: "", gameTime: t.timestamp };
  return { ...parts, movement };
}

/** Adds what the game pays for accepting or fulfilling a contract: no ship, no waypoint, no game time. */
function rewarded(parts: Parts | null, type: MovementType, contractId: string, agent: Agent, price: bigint): Parts | null {
  if (parts === null) return null;
  return { ...parts, movement: { type, price, agent, shipSymbol: "", waypointSymbol: "", subject: "", units: 0n, contractId, gameTime: null } };
}

/** Builds a table entry; the one cast erases the schema's type for the table. */
function action<D extends Schema, B extends Schema | undefined = undefined>(
  method: Action["method"],
  pattern: RegExp,
  data: D,
  parts: (key: string, data: Decoded<D>, body: B extends Schema ? Decoded<B> : null, money: unknown) => Parts | null,
  body?: B,
): Action {
  return { method, pattern, data, ...(body === undefined ? {} : { body }), parts: parts as Action["parts"] };
}

/** An action whose movement is told by its answer's `transaction`. */
const paying = (a: Action, money: Schema = transactionMoneySchema): Action => ({ ...a, money });

const ship = (rest: string): RegExp => new RegExp(`^/my/ships/([^/]+)/${rest}$`);
const contract = (rest: string): RegExp => new RegExp(`^/my/contracts/([^/]+)/${rest}$`);

export const ACTIONS: readonly Action[] = [
  // flight: nav and fuel; a jump gives nav, cooldown and agent
  action("POST", ship("navigate"), flightPartsSchema, (key, d) => shipParts(key, shipPatch(d))),
  action("POST", ship("warp"), flightPartsSchema, (key, d) => shipParts(key, shipPatch(d))),
  paying(action("POST", ship("jump"), jumpPartsSchema, (key, d, _body, money) => paid(shipParts(key, shipPatch(d), d.agent, d.cooldown.shipSymbol, d.transaction.shipSymbol), "fuel", key, d.agent, money))),
  action("PATCH", ship("nav"), flightPartsSchema, (key, d) => shipParts(key, shipPatch(d))),
  action("POST", ship("orbit"), navPartsSchema, (key, d) => shipParts(key, shipPatch(d))),
  action("POST", ship("dock"), navPartsSchema, (key, d) => shipParts(key, shipPatch(d))),
  // refuel: fuel, agent, cargo
  paying(action("POST", ship("refuel"), refuelPartsSchema, (key, d, _body, money) => paid(shipParts(key, shipPatch(d), d.agent, d.transaction.shipSymbol), "fuel", key, d.agent, money))),
  // extraction: cargo and cooldown; a survey only the cooldown
  action("POST", ship("extract"), extractionPartsSchema, (key, d) => shipParts(key, shipPatch(d), undefined, d.cooldown.shipSymbol)),
  action("POST", ship("extract/survey"), extractionPartsSchema, (key, d) => shipParts(key, shipPatch(d), undefined, d.cooldown.shipSymbol)),
  action("POST", ship("survey"), surveyPartsSchema, (key, d) => shipParts(key, shipPatch(d), undefined, d.cooldown.shipSymbol)),
  // trade: cargo and agent
  paying(action("POST", ship("purchase"), tradePartsSchema, (key, d, _body, money) => paid(shipParts(key, shipPatch(d), d.agent, d.transaction.shipSymbol), "cargo_purchase", key, d.agent, money))),
  paying(action("POST", ship("sell"), tradePartsSchema, (key, d, _body, money) => paid(shipParts(key, shipPatch(d), d.agent, d.transaction.shipSymbol), "sale", key, d.agent, money))),
  // contracts: accept and fulfil answer the contract and the agent; deliver the contract and the cargo of the ship in the request
  action("POST", contract("accept"), contractPartsSchema, (key, d) => rewarded(contractParts(key, d.contract, d.agent), "contract_accept", key, d.agent, d.contract.terms.payment.onAccepted)),
  action("POST", contract("fulfill"), contractPartsSchema, (key, d) => rewarded(contractParts(key, d.contract, d.agent), "contract_fulfil", key, d.agent, d.contract.terms.payment.onFulfilled)),
  action(
    "POST",
    contract("deliver"),
    deliverPartsSchema,
    (key, d, body) => {
      const parts = contractParts(key, d.contract);
      if (parts !== null && body.shipSymbol !== "" && hasCargo(d.cargo)) parts.ship = { symbol: body.shipSymbol, patch: { cargo: d.cargo } };
      return parts;
    },
    deliveryRequestSchema,
  ),
  // shipyard: the new ship and the agent
  paying(
    action("POST", /^\/my\/ships()$/, shipyardPartsSchema, (_key, d, _body, money) => {
      if (d.ship.symbol === "") return null;
      const parts: Parts = { ship: { symbol: d.ship.symbol, patch: {}, whole: d.ship } };
      if (hasAgent(d.agent)) parts.agent = d.agent;
      if (money === null) return { ...parts, movement: null };
      const t = (money as Decoded<typeof shipyardMoneySchema>).transaction;
      parts.movement = { type: "ship", price: t.price, agent: d.agent, shipSymbol: d.ship.symbol, waypointSymbol: t.waypointSymbol, subject: t.shipType, units: 0n, contractId: "", gameTime: t.timestamp };
      return parts;
    }),
    shipyardMoneySchema,
  ),
  // outfitting: the mount or module list, cargo, agent
  paying(action("POST", ship("mounts/install"), mountPartsSchema, (key, d, _body, money) => paid(shipParts(key, shipPatch(d), d.agent, d.transaction.shipSymbol), "mount", key, d.agent, money))),
  paying(action("POST", ship("mounts/remove"), mountPartsSchema, (key, d, _body, money) => paid(shipParts(key, shipPatch(d), d.agent, d.transaction.shipSymbol), "mount", key, d.agent, money))),
  paying(action("POST", ship("modules/install"), modulePartsSchema, (key, d, _body, money) => paid(shipParts(key, shipPatch(d), d.agent, d.transaction.shipSymbol), "module", key, d.agent, money))),
  paying(action("POST", ship("modules/remove"), modulePartsSchema, (key, d, _body, money) => paid(shipParts(key, shipPatch(d), d.agent, d.transaction.shipSymbol), "module", key, d.agent, money))),
  // siphon and refine: cargo and cooldown; the three scans only the cooldown (what they find goes to navigation-service, not here)
  action("POST", ship("siphon"), extractionPartsSchema, (key, d) => shipParts(key, shipPatch(d), undefined, d.cooldown.shipSymbol)),
  action("POST", ship("refine"), extractionPartsSchema, (key, d) => shipParts(key, shipPatch(d), undefined, d.cooldown.shipSymbol)),
  action("POST", ship("scan/systems"), surveyPartsSchema, (key, d) => shipParts(key, shipPatch(d), undefined, d.cooldown.shipSymbol)),
  action("POST", ship("scan/waypoints"), surveyPartsSchema, (key, d) => shipParts(key, shipPatch(d), undefined, d.cooldown.shipSymbol)),
  action("POST", ship("scan/ships"), surveyPartsSchema, (key, d) => shipParts(key, shipPatch(d), undefined, d.cooldown.shipSymbol)),
  // chart: the credit reward only
  paying(action("POST", ship("chart"), creditPartsSchema, (key, d, _body, money) => paid(shipParts(key, {}, d.agent, d.transaction.shipSymbol), "chart", key, d.agent, money))),
  // repair: the whole ship replaces a row the copy has; scrap: the row goes. Both need a transaction that names the path's ship.
  paying(
    action("POST", ship("repair"), repairPartsSchema, (key, d, _body, money) => {
      if (d.ship.symbol !== key || d.transaction.shipSymbol !== key) return null;
      const parts: Parts = { ship: { symbol: key, patch: {}, whole: d.ship, existingOnly: true } };
      if (hasAgent(d.agent)) parts.agent = d.agent;
      return paid(parts, "repair", key, d.agent, money);
    }),
  ),
  // shortcut: a reconcile that read the ship before the scrap and settles after re-inserts it (reconcile.ts settleList); upgrade when reconcile learns of scrapped ships
  paying(
    action("POST", ship("scrap"), creditPartsSchema, (key, d, _body, money) => {
      if (key === "" || d.transaction.shipSymbol !== key) return null;
      const parts: Parts = { gone: key };
      if (hasAgent(d.agent)) parts.agent = d.agent;
      return paid(parts, "scrap", key, d.agent, money);
    }),
  ),
  // jettison: the ship's cargo after; negotiate: a new contract offer, inserted and never written over a row
  action("POST", ship("jettison"), transferPartsSchema, (key, d) => shipParts(key, shipPatch(d))),
  action("POST", ship("negotiate/contract"), contractPartsSchema, (_key, d) => newContractParts(d.contract)),
  // transfer: the sender's cargo from the answer; the receiver gains what the request says
  action(
    "POST",
    ship("transfer"),
    transferPartsSchema,
    (key, d, body) => {
      const parts = shipParts(key, shipPatch(d));
      if (parts !== null && body.shipSymbol !== "" && body.tradeSymbol !== "" && body.units > 0n) parts.transfer = { to: body.shipSymbol, trade: body.tradeSymbol, units: body.units };
      return parts;
    },
    transferRequestSchema,
  ),
  // construction supply: the path names the waypoint, so the ship is the request body's; an answer about another site writes nothing
  action(
    "POST",
    /^\/systems\/[^/]+\/waypoints\/([^/]+)\/construction\/supply$/,
    constructionSupplyPartsSchema,
    (key, d, body) => (d.construction.symbol !== key || body.shipSymbol === "" ? null : shipParts(body.shipSymbol, shipPatch(d))),
    constructionSupplyRequestSchema,
  ),
];

/** The contract a path names: an answer for another contract than the path's writes nothing. */
function contractParts(id: string, c: Contract, agent?: Agent): Parts | null {
  if (c.id === "" || c.id !== id) return null;
  const parts: Parts = { contract: c };
  if (agent !== undefined && hasAgent(agent)) parts.agent = agent;
  return parts;
}

/** A contract the game has just offered: not accepted, not fulfilled, with an id. Anything else is not a new offer and writes nothing. */
function newContractParts(c: Contract): Parts | null {
  if (c.id === "" || c.accepted || c.fulfilled) return null;
  return { contract: c, contractIsNew: true };
}

/** The table entry for a request, and the key its path names. `null`: no action family of ours. */
export function findAction(method: string, path: string): { action: Action; key: string } | null {
  const bare = path.split("?", 1)[0] ?? "";
  for (const a of ACTIONS) {
    if (a.method !== method) continue;
    const m = a.pattern.exec(bare);
    if (m === null) continue;
    try {
      return { action: a, key: decodeURIComponent(m[1] ?? "") };
    } catch {
      return null;
    }
  }
  return null;
}

export interface ApplyInput {
  readonly method: string;
  readonly path: string;
  /** The request's body as `action.body` decodes it, when the family has one. */
  readonly body: unknown;
  /** The answer's `data`, decoded like `action.data` (a bigger object does no harm: only the parts are read). */
  readonly data: unknown;
  /** The answer's `data` as `action.money` decodes it, null when it cannot; absent: `data` carries those members itself. */
  readonly money?: unknown;
  readonly receivedAt: Date;
  /** What the caller said the action was for; absent or null: made by hand. */
  readonly label?: Label | null;
}

const stringify = (value: unknown): string => stringifyJson(value);
const parse = <S extends Schema>(schema: S, doc: string): Decoded<S> => decode(schema, Buffer.from(doc, "utf8"));

/**
 * The longest a caller of `apply` waits, in line for the copy and writing together: six trades at once must not add up to
 * more than a trade's caller waits (db/mongo.ts). The work goes on in its turn.
 */
export const APPLY_WAIT_MS = 3000;

/** How often the "no action family of ours" line may be logged. */
const IGNORED_LOG_EVERY_MS = 60_000;

export class Applier {
  private readonly store: CopyStore;
  private readonly ledger: Ledger;
  private readonly mutex: Mutex;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private ignoredLoggedAt = Number.NEGATIVE_INFINITY;

  constructor(
    store: CopyStore,
    ledger: Ledger,
    mutex: Mutex,
    clock: () => number,
    log: (line: string) => void,
    private readonly behind: Behind,
    /** Called when a write failed: the game has to be read for what it held. */
    private readonly readAgain: () => void,
    /** Called when an action's write was stored: the store takes writes. */
    private readonly wrote: () => void,
  ) {
    this.store = store;
    this.ledger = ledger;
    this.mutex = mutex;
    this.clock = clock;
    this.log = log;
  }

  /** Never throws: the action has happened in the game, the copy is corrected by the next reconcile at worst. */
  async apply(input: ApplyInput): Promise<void> {
    try {
      const found = findAction(input.method, input.path);
      if (found === null) {
        // A caller with fleet:control could flood the log with paths of no family: one line a minute.
        const now = this.clock();
        if (now - this.ignoredLoggedAt >= IGNORED_LOG_EVERY_MS) {
          this.ignoredLoggedAt = now;
          this.log(`copy: ignoring ${input.method} ${input.path}: not an action family of ours`);
        }
        return;
      }
      const parts = found.action.parts(found.key, input.data, input.body, input.money === undefined ? input.data : input.money);
      if (parts === null) {
        this.log(`copy: ignoring ${input.method} ${input.path}: the answer holds nothing to keep, or belongs to another ship or contract than its path names`);
        return;
      }
      // A clock that runs ahead of ours must not make the row refuse every later answer.
      const at = Math.min(input.receivedAt.getTime(), this.clock());
      // Taken before anything is awaited: from here until the copy's write is stored, what it touches is not read (behind.ts).
      const mark = this.behind.mark(touchedBy(parts), this.clock());
      this.store.answered?.(parts.movement !== undefined);
      const work = this.mutex.run(async () => {
        // Its own transaction, before the copy's: written also when the copy is not loaded or drops the answer as old, and
        // neither write can cost the other.
        let credits: bigint | null = null;
        if (parts.movement === null) this.log(`copy: no ledger entry for ${input.method} ${input.path}: its transaction cannot be read`);
        else if (parts.movement !== undefined) credits = await this.ledger.record({ ...parts.movement, receivedAt: at, recordedAt: this.clock(), answerStamp: input.receivedAt.getTime(), label: input.label ?? null });
        await this.store.transaction((tx) => write(tx, parts, at, credits));
      });
      work.then(
        () => {
          this.behind.stored(mark);
          this.wrote();
        },
        () => {
          this.behind.failed(mark);
          this.readAgain();
        },
      );
      await this.waitFor(work, input);
    } catch (err) {
      this.failed(input, err);
    }
  }

  private failed(input: ApplyInput, err: unknown): void {
    this.log(`copy: failed to apply ${input.method} ${input.path}: ${err instanceof Error ? err.message : String(err)}`);
  }

  private async waitFor(work: Promise<void>, input: ApplyInput): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        resolve("late");
      }, APPLY_WAIT_MS);
    });
    try {
      if ((await Promise.race([work, limit])) !== "late") return;
      this.log(`copy: ${input.method} ${input.path} is not applied after ${String(APPLY_WAIT_MS)} ms; it goes on in its turn`);
      work.catch((err: unknown) => {
        this.failed(input, err);
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** What of the copy an action's answer changes. */
function touchedBy(parts: Parts): Touched {
  const ships = [parts.ship?.symbol, parts.gone, parts.transfer?.to].filter((s): s is string => s !== undefined);
  return { agent: parts.agent !== undefined || parts.movement !== undefined, ships: ships.map(foldSymbol), contracts: parts.contract !== undefined };
}

/** Where a new row goes: after the last. */
async function nextPosition(tx: CopyStore, kind: Kind): Promise<number> {
  const rows = await tx.rows(kind);
  return rows.reduce((max, r) => Math.max(max, r.position), -1) + 1;
}

/** `vouched`: the credits the ledger says are the latest, or null. */
async function write(tx: CopyStore, parts: Parts, at: number, vouched: bigint | null): Promise<void> {
  // Nothing is applied to a copy that is not loaded: the first reconcile is the first load.
  const agent = await tx.agent();
  if (agent === null) return;

  if (parts.agent?.symbol === agent.symbol) {
    if (agent.answeredAt <= at) {
      const next = vouched === null ? parts.agent : { ...parts.agent, credits: vouched };
      await tx.putAgent({ symbol: agent.symbol, doc: stringify(next), answeredAt: at });
    } else if (vouched !== null) {
      // An answer older than the row changes nothing but the balance the ledger vouches for: it arrived late, the money did not.
      // With other headquarters than the row's it is another universe's.
      const stored = parse(agentSchema, agent.doc);
      if (stored.headquarters === parts.agent.headquarters) await tx.putAgent({ symbol: agent.symbol, doc: stringify({ ...stored, credits: vouched }), answeredAt: agent.answeredAt });
    }
  }

  // The sender's cargo as it was, for the name and description of a line the receiver does not have yet.
  let senderBefore: Cargo | null = null;
  if (parts.transfer !== undefined && parts.ship !== undefined) {
    const row = await tx.row("ship", parts.ship.symbol);
    if (row !== null) senderBefore = parse(shipSchema, row.doc).cargo;
  }

  if (parts.ship !== undefined) {
    const { symbol, patch, whole } = parts.ship;
    const row = await tx.row("ship", symbol);
    if (row === null) {
      if (whole !== undefined && parts.ship.existingOnly !== true) await tx.put("ship", { key: symbol, position: await nextPosition(tx, "ship"), doc: stringify(whole), answeredAt: at });
    } else if (row.answeredAt <= at) {
      const next = whole ?? { ...parse(shipSchema, row.doc), ...patch };
      await tx.put("ship", { key: symbol, position: row.position, doc: stringify(next), answeredAt: at });
    }
  }

  if (parts.gone !== undefined) {
    const row = await tx.row("ship", parts.gone);
    if (row !== null && row.answeredAt <= at) await tx.remove("ship", parts.gone);
  }

  if (parts.transfer !== undefined) {
    const { to, trade, units } = parts.transfer;
    const row = await tx.row("ship", to);
    if (row !== null && row.answeredAt <= at) {
      const receiver = parse(shipSchema, row.doc);
      const line = senderBefore?.inventory?.find((l) => l.symbol === trade);
      const inventory = [...(receiver.cargo.inventory ?? [])];
      const index = inventory.findIndex((l) => l.symbol === trade);
      const existing = inventory[index];
      if (existing !== undefined) inventory[index] = { ...existing, units: existing.units + units };
      else inventory.push({ symbol: trade, name: line?.name ?? "", description: line?.description ?? "", units });
      const cargo = { ...receiver.cargo, units: receiver.cargo.units + units, inventory };
      await tx.put("ship", { key: to, position: row.position, doc: stringify({ ...receiver, cargo }), answeredAt: at });
    }
  }

  if (parts.contract !== undefined) {
    const { id } = parts.contract;
    const row = await tx.row("contract", id);
    if (row === null) await tx.put("contract", { key: id, position: await nextPosition(tx, "contract"), doc: stringify(parts.contract), answeredAt: at });
    else if (parts.contractIsNew !== true && row.answeredAt <= at) await tx.put("contract", { key: id, position: row.position, doc: stringify(parts.contract), answeredAt: at });
  }
}
