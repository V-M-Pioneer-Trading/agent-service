/**
 * @file The shapes the live read routes answer with, as the OpenAPI spec
 * describes them. They mirror gateway/schema.ts member for member (the
 * assertion at the bottom fails the build if they drift): a SpaceTraders
 * answer is decoded into those structures and written back, so this is what
 * a caller sees.
 *
 * Every integer is an int64 (`@isLong`). In memory it is a bigint, because a
 * JavaScript number loses what is above 2^53; the answer is written with the
 * exact digits (gateway/json.ts). What the decoder reads as float64 (a ship
 * component's condition and integrity, 0..1) is a double (`@isDouble`),
 * written as Go writes a float64. Times are RFC 3339 text.
 */

import type { Delivery as StoredDelivery, Transaction as StoredTransaction, TransactionType as StoredTransactionType } from "../db/history";
import type {
  Agent as DecodedAgent,
  Contract as DecodedContract,
  ContractAndAgent as DecodedContractAndAgent,
  MarketTransactionResult as DecodedMarketTransactionResult,
  PurchaseShipResult as DecodedPurchaseShipResult,
  Ship as DecodedShip,
} from "../gateway/schema";
import type {
  ContractsEarnings as ReadContractsEarnings,
  CycleEarnings as ReadCycleEarnings,
  FleetEarnings as ReadFleetEarnings,
  KindsEarnings as ReadKindsEarnings,
  ShipsEarnings as ReadShipsEarnings,
} from "../ledger/earnings";
import type { RoutesEarnings as ReadRoutesEarnings } from "../ledger/routes";

/** The agent's profile. */
export interface Agent {
  accountId: string;
  symbol: string;
  headquarters: string;
  /** @isLong */
  credits: number;
  startingFaction: string;
  /** @isLong */
  shipCount: number;
}

export interface Requirements {
  /** @isLong */
  power: number;
  /** @isLong */
  crew: number;
  /** @isLong */
  slots: number;
}

export interface ShipRegistration {
  name: string;
  factionSymbol: string;
  role: string;
}

export interface RouteWaypoint {
  symbol: string;
  type: string;
  systemSymbol: string;
  /** @isLong */
  x: number;
  /** @isLong */
  y: number;
}

export interface ShipRoute {
  destination: RouteWaypoint;
  origin: RouteWaypoint;
  /** RFC 3339 */
  departureTime: string;
  /** RFC 3339 */
  arrival: string;
}

export interface ShipNav {
  systemSymbol: string;
  waypointSymbol: string;
  route: ShipRoute;
  status: string;
  flightMode: string;
}

export interface ShipCrew {
  /** @isLong */
  current: number;
  /** @isLong */
  required: number;
  /** @isLong */
  capacity: number;
  rotation: string;
  /** @isLong */
  morale: number;
  /** @isLong */
  wages: number;
}

export interface ShipFrame {
  symbol: string;
  name: string;
  description: string;
  /** @isDouble */
  condition: number;
  /** @isDouble */
  integrity: number;
  /** @isLong */
  moduleSlots: number;
  /** @isLong */
  mountingPoints: number;
  /** @isLong */
  fuelCapacity: number;
  requirements: Requirements;
}

export interface ShipReactor {
  symbol: string;
  name: string;
  description: string;
  /** @isDouble */
  condition: number;
  /** @isDouble */
  integrity: number;
  /** @isLong */
  powerOutput: number;
  requirements: Requirements;
}

export interface ShipEngine {
  symbol: string;
  name: string;
  description: string;
  /** @isDouble */
  condition: number;
  /** @isDouble */
  integrity: number;
  /** @isLong */
  speed: number;
  requirements: Requirements;
}

export interface ShipCooldown {
  shipSymbol: string;
  /** @isLong */
  totalSeconds: number;
  /** @isLong */
  remainingSeconds: number;
  /** RFC 3339 */
  expiration: string;
}

export interface ShipModule {
  symbol: string;
  /** @isLong */
  capacity: number;
  /** @isLong */
  range: number;
  name: string;
  description: string;
  requirements: Requirements;
}

export interface ShipMount {
  symbol: string;
  name: string;
  description: string;
  /** @isLong */
  strength: number;
  deposits: string[] | null;
  requirements: Requirements;
}

export interface CargoItem {
  symbol: string;
  name: string;
  description: string;
  /** @isLong */
  units: number;
}

export interface ShipCargo {
  /** @isLong */
  capacity: number;
  /** @isLong */
  units: number;
  inventory: CargoItem[] | null;
}

export interface ShipFuelConsumed {
  /** @isLong */
  amount: number;
  /** RFC 3339 */
  timestamp: string;
}

export interface ShipFuel {
  /** @isLong */
  current: number;
  /** @isLong */
  capacity: number;
  consumed: ShipFuelConsumed;
}

/** A ship. A list the gateway did not send is null. */
export interface Ship {
  symbol: string;
  registration: ShipRegistration;
  nav: ShipNav;
  crew: ShipCrew;
  frame: ShipFrame;
  reactor: ShipReactor;
  engine: ShipEngine;
  cooldown: ShipCooldown;
  modules: ShipModule[] | null;
  mounts: ShipMount[] | null;
  cargo: ShipCargo;
  fuel: ShipFuel;
}

export interface ContractPayment {
  /** @isLong */
  onAccepted: number;
  /** @isLong */
  onFulfilled: number;
}

export interface ContractDeliverGood {
  tradeSymbol: string;
  destinationSymbol: string;
  /** @isLong */
  unitsRequired: number;
  /** @isLong */
  unitsFulfilled: number;
}

export interface ContractTerms {
  /** RFC 3339 */
  deadline: string;
  payment: ContractPayment;
  deliver: ContractDeliverGood[] | null;
}

export interface Contract {
  id: string;
  factionSymbol: string;
  type: string;
  terms: ContractTerms;
  accepted: boolean;
  fulfilled: boolean;
  /** RFC 3339 */
  expiration: string;
  /** RFC 3339 */
  deadlineToAccept: string;
}

/** accept-contract and fulfill-contract answer the same shape. */
export interface ContractAndAgent {
  agent: Agent;
  contract: Contract;
}

export interface ShipyardTransaction {
  waypointSymbol: string;
  shipType: string;
  /** @isLong */
  price: number;
  agentSymbol: string;
  /** RFC 3339 */
  timestamp: string;
}

export interface MarketTransaction {
  waypointSymbol: string;
  shipSymbol: string;
  tradeSymbol: string;
  type: string;
  /** @isLong */
  units: number;
  /** @isLong */
  pricePerUnit: number;
  /** @isLong */
  totalPrice: number;
  /** RFC 3339 */
  timestamp: string;
}

/** The refusal of a hand trade (409, 503): JSON, unlike the other error bodies of this service. */
export interface HandControlErrorBody {
  error: {
    code: "ship_on_autopilot" | "autopilot_state_unavailable";
    message: string;
  };
}

/** The new ship, what it cost and what the agent has left. */
export interface PurchaseShipResult {
  agent: Agent;
  ship: Ship;
  transaction: ShipyardTransaction;
}

/** purchase-cargo and sell-cargo answer the same shape. */
export interface MarketTransactionResult {
  agent: Agent;
  cargo: ShipCargo;
  transaction: MarketTransaction;
}

// --- request bodies, as documented. They are read by the handlers themselves, with the rules of
// Go's json.Decoder (gateway/decode.ts), and never by tsoa: see the routes' comments.

/** What fleet-service reports after a successful deliver-contract. */
export interface DeliveryRequest {
  shipSymbol: string;
  tradeSymbol: string;
  /** @isLong */
  units: number;
}

export interface PurchaseShipRequest {
  shipType: string;
  waypointSymbol: string;
}

export interface CargoTransactionRequest {
  /** The trade good's symbol. */
  symbol: string;
  /** @isLong */
  units: number;
}

// --- what the history answers with

/** One delivery against a contract, as recorded. */
export interface Delivery {
  contractId: string;
  shipSymbol: string;
  tradeSymbol: string;
  /** @isLong */
  units: number;
  /** RFC 3339, UTC */
  deliveredAt: string;
}

export type TransactionType = "SHIP_PURCHASE" | "PURCHASE" | "SELL";

/** One ship purchase, cargo purchase or cargo sale. A member the row has no value for is absent. */
export interface Transaction {
  type: TransactionType;
  shipSymbol: string;
  waypointSymbol: string;
  shipType?: string;
  tradeSymbol?: string;
  /** @isLong */
  units?: number;
  /** @isLong */
  pricePerUnit?: number;
  /** @isLong */
  totalPrice: number;
  /** @isLong */
  agentCredits: number;
  /** RFC 3339, UTC, to the second */
  occurredAt: string;
}

// --- the stored copy of the game (meta#297)

/** How the copy stands. */
export interface CopyStatus {
  /** RFC 3339, UTC; null until the first reconcile has finished. */
  lastReconciledAt: string | null;
  /** A reconcile is running now. */
  reconciling: boolean;
  /** When this process started, RFC 3339 UTC: a copy last reconciled before it has not been checked since the start. */
  startedAt: string;
  /** The newest difference's id; 0 when there is none. */
  /** @isLong */
  latestDifferenceId: number;
}

/** A reconcile finished. */
export interface CopyReconciled {
  /** RFC 3339, UTC */
  lastReconciledAt: string;
}

/** What a reconcile found different and corrected. */
export interface CopyDifference {
  /** @isLong */
  id: number;
  /** RFC 3339, UTC */
  detectedAt: string;
  kind: "ship" | "contract" | "agent";
  /** The ship's symbol, the contract's id or the agent's symbol. */
  subject: string;
  /** Sorted: cargo, fuel, nav, mounts, modules, cooldown, accepted, fulfilled, deliver, credits, added, removed. */
  fields: string[];
}

/** One action's answer, forwarded so the copy follows without reading the game. Read by the handler, not by tsoa. */
export interface CopyApplyRequest {
  method: "POST" | "PATCH";
  /** The SpaceTraders path of the action, e.g. `/my/ships/SHIP-1/navigate`. */
  path: string;
  /** The request body the action was sent with (transfer, deliver and construction supply need it); null when it had none. */
  body: Record<string, unknown> | null;
  /** The `data` member of the game's answer. */
  data: Record<string, unknown>;
  /** When the answer was received, RFC 3339: an answer older than what the copy holds is dropped. */
  receivedAt: string;
}

/** A finished work cycle (meta#492). Read by the handler, not by tsoa. */
export interface CycleReportRequest {
  /** When the cycle began, RFC 3339. */
  startedAt: string;
}

/** A step of the routes read; every `stepNet` and `stepNetPerHour` has one number per step, in this order. */
export interface RouteStep {
  /** RFC 3339, UTC */
  start: string;
  /** RFC 3339, UTC; not part of the step, except for the newest step since the reset */
  end: string;
  covered: boolean;
}

/**
 * Whole credits; a list of nullable numbers needs a name of its own to be an int64 in the spec.
 * @isLong
 */
export type RouteCredits = number;

export interface RouteFlow {
  /** @isLong */
  income: number;
  /**
   * 0 or less
   * @isLong
   */
  costs: number;
  /** @isLong */
  net: number;
  /**
   * Net per hour of the counted time; null without counted time
   * @isLong
   */
  netPerHour: number | null;
  stepNet: (RouteCredits | null)[];
  stepNetPerHour: (RouteCredits | null)[];
}

export interface RouteRow {
  row: "route" | "not-named" | "by-hand" | "unattributed";
  kind: string | null;
  from: string | null;
  to: string | null;
  good: string | null;
  /** The goods sold inside the window */
  sold: string[];
  money: RouteFlow | null;
  /**
   * Cycles finished inside the window; null where none is known to have been, or for a row that is no route
   * @isInt
   */
  cycles: number | null;
  /**
   * Their mean duration, whole seconds
   * @isInt
   */
  averageSeconds: number | null;
}

export interface RoutesEarnings {
  countsSince: string | null;
  labelledSince: string | null;
  /** null: since the reset, without a ledger */
  start: string | null;
  end: string;
  covered: boolean;
  /** Newest first */
  steps: RouteStep[];
  total: RouteFlow | null;
  rows: RouteRow[];
}

// --- the models and the decoder describe the same thing -----------------------

type Wire<T> = T extends bigint ? number : T extends (infer E)[] ? Wire<E>[] : T extends object ? { -readonly [K in keyof T]: Wire<T[K]> } : T;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the standard type-equality check: each T has to be a distinct generic for the two function types to be compared
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

export type ModelsMatchTheDecoder = [
  Assert<Same<Wire<DecodedAgent>, Wire<Agent>>>,
  Assert<Same<Wire<DecodedShip>, Wire<Ship>>>,
  Assert<Same<Wire<DecodedContract>, Wire<Contract>>>,
  Assert<Same<Wire<DecodedContractAndAgent>, Wire<ContractAndAgent>>>,
  Assert<Same<Wire<DecodedPurchaseShipResult>, Wire<PurchaseShipResult>>>,
  Assert<Same<Wire<DecodedMarketTransactionResult>, Wire<MarketTransactionResult>>>,
  Assert<Same<Wire<StoredDelivery>, Wire<Delivery>>>,
  Assert<Same<Wire<StoredTransaction>, Wire<Transaction>>>,
  Assert<Same<StoredTransactionType, TransactionType>>,
  Assert<Same<Wire<ReadFleetEarnings>, Wire<FleetEarnings>>>,
  Assert<Same<Wire<ReadShipsEarnings>, Wire<ShipsEarnings>>>,
  Assert<Same<Wire<ReadKindsEarnings>, Wire<KindsEarnings>>>,
  Assert<Same<Wire<ReadContractsEarnings>, Wire<ContractsEarnings>>>,
  Assert<Same<Wire<ReadCycleEarnings>, Wire<CycleEarnings>>>,
  Assert<Same<Wire<ReadRoutesEarnings>, Wire<RoutesEarnings>>>,
];

/** Earnings from the money ledger (meta#475). */
export interface Earned {
  /** @isLong */
  income: number;
  /**
   * 0 or less
   * @isLong
   */
  costs: number;
  /** @isLong */
  net: number;
  /** @isLong */
  investment: number;
}

/** Earnings, with the part of `net` that carries no label. */
export interface Split extends Earned {
  /** @isLong */
  byHandNet: number;
  /** @isLong */
  unattributedNet: number;
}

export interface FleetMoney extends Split {
  /** @isLong */
  unexplained: number;
}

export interface EarningsBucket {
  /** RFC 3339, UTC */
  start: string;
  /** RFC 3339, UTC; not part of the window */
  end: string;
  covered: boolean;
  money: FleetMoney | null;
}

export interface FleetEarnings {
  countsSince: string | null;
  labelledSince: string | null;
  total: EarningsBucket;
  /** Newest first */
  buckets: EarningsBucket[];
}

export interface ShipMoney {
  shipSymbol: string;
  money: Split;
}

export interface ShipsEarnings {
  countsSince: string | null;
  labelledSince: string | null;
  start: string;
  end: string;
  covered: boolean;
  ships: ShipMoney[];
  noShip: Split | null;
}

export interface KindMoney {
  kind: string;
  money: Earned;
}

export interface KindsEarnings {
  countsSince: string | null;
  labelledSince: string | null;
  start: string;
  end: string;
  covered: boolean;
  kinds: KindMoney[];
  byHand: Earned | null;
  unattributed: Earned | null;
}

export interface ContractMoney {
  contractId: string;
  /** @isLong */
  accepted: number | null;
  /** @isLong */
  fulfilled: number | null;
  /** @isLong */
  sales: number;
  /**
   * 0 or less
   * @isLong
   */
  spent: number | null;
  /** @isLong */
  net: number | null;
}

export interface ContractsEarnings {
  countsSince: string | null;
  labelledSince: string | null;
  contracts: ContractMoney[];
}

export interface CycleEarnings {
  countsSince: string | null;
  cycle: string;
  money: Earned | null;
  firstEntryAt: string | null;
  lastEntryAt: string | null;
}

export interface RankedAgent {
  symbol: string;
  /** @isLong */
  credits: number;
}

export interface Ranking {
  /** 1 is the richest; equal credits share a rank. */
  rank: number;
  agents: number;
  /** The first three by credits. */
  top: RankedAgent[];
  /** When it was worked out, RFC 3339. */
  computedAt: string;
}

export interface AgentRank {
  /** null: not stored yet. */
  ranking: Ranking | null;
  /** The next predicted reset, RFC 3339; null: not known yet. */
  nextResetAt: string | null;
}
