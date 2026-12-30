/**
 * @file The wire types for the SpaceTraders API: the former Go service's src/spacetraders/schema/*.go (deleted in agent-service#38; see 65bb4b2),
 * member for member, in the same order (the order is the order of the answer).
 * Every Go `int` and `int64` is int64 here (bigint). The one deliberate departure: what the
 * SpaceTraders spec (SpaceTradersAPI/api-docs, models/*.json) types as `number` rather than
 * `integer` is float64 (a JavaScript number), not int64 as Go had it. That is a ship component's
 * `condition` and `integrity` (ShipComponentCondition/Integrity, 0..1) on frame, reactor and
 * engine; a worn ship's 0.999 was a 502 (agent-service#62). The write routes' results
 * (contract and agent, purchase, market transaction) are at the end.
 */

import { bool, float64, int64, list, struct, text, time, type Decoded } from "./decode";

export const agentSchema = struct({
  accountId: text,
  symbol: text,
  headquarters: text,
  credits: int64,
  startingFaction: text,
  shipCount: int64,
});

const requirements = struct({ power: int64, crew: int64, slots: int64 });
const module_ = struct({ symbol: text, capacity: int64, range: int64, name: text, description: text, requirements });
const mount = struct({ symbol: text, name: text, description: text, strength: int64, deposits: list(text), requirements });
const routeWaypoint = struct({ symbol: text, type: text, systemSymbol: text, x: int64, y: int64 });

export const cargoSchema = struct({
  capacity: int64,
  units: int64,
  inventory: list(struct({ symbol: text, name: text, description: text, units: int64 })),
});

export const shipSchema = struct({
  symbol: text,
  registration: struct({ name: text, factionSymbol: text, role: text }),
  nav: struct({
    systemSymbol: text,
    waypointSymbol: text,
    route: struct({ destination: routeWaypoint, origin: routeWaypoint, departureTime: time, arrival: time }),
    status: text,
    flightMode: text,
  }),
  crew: struct({ current: int64, required: int64, capacity: int64, rotation: text, morale: int64, wages: int64 }),
  frame: struct({
    symbol: text,
    name: text,
    description: text,
    condition: float64,
    integrity: float64,
    moduleSlots: int64,
    mountingPoints: int64,
    fuelCapacity: int64,
    requirements,
  }),
  reactor: struct({ symbol: text, name: text, description: text, condition: float64, integrity: float64, powerOutput: int64, requirements }),
  engine: struct({ symbol: text, name: text, description: text, condition: float64, integrity: float64, speed: int64, requirements }),
  cooldown: struct({ shipSymbol: text, totalSeconds: int64, remainingSeconds: int64, expiration: time }),
  modules: list(module_),
  mounts: list(mount),
  cargo: cargoSchema,
  fuel: struct({ current: int64, capacity: int64, consumed: struct({ amount: int64, timestamp: time }) }),
});

export const contractSchema = struct({
  id: text,
  factionSymbol: text,
  type: text,
  terms: struct({
    deadline: time,
    payment: struct({ onAccepted: int64, onFulfilled: int64 }),
    deliver: list(struct({ tradeSymbol: text, destinationSymbol: text, unitsRequired: int64, unitsFulfilled: int64 })),
  }),
  accepted: bool,
  fulfilled: bool,
  expiration: time,
  deadlineToAccept: time,
});

export type Agent = Decoded<typeof agentSchema>;
export type Ship = Decoded<typeof shipSchema>;
export type Contract = Decoded<typeof contractSchema>;

// The envelopes SpaceTraders wraps everything in. `meta` is decoded (a malformed one is a 502); only the reconcile's page walks read it (`total`, see shipsPageSchema and contractsPageSchema), the rest is dropped.
const paginationMeta = struct({ total: int64, page: int64, limit: int64 });
export const getMyAgentResponse = struct({ data: agentSchema });
/** One page of `GET /my/ships` or `GET /my/contracts`: the list may be null; `meta.total` drives the reconcile's walk. */
export const shipsPageSchema = struct({ data: list(shipSchema), meta: paginationMeta });
export const contractsPageSchema = struct({ data: list(contractSchema), meta: paginationMeta });

/** One page of `GET /agents`: of each agent only what the rank needs. */
export const agentsPageSchema = struct({ data: list(struct({ symbol: text, credits: int64 })), meta: paginationMeta });

// --- the write routes' results ------------------------------------------------

/** accept-contract and fulfill-contract answer the same shape. */
export const contractAndAgentSchema = struct({ agent: agentSchema, contract: contractSchema });

const shipyardTransaction = struct({ waypointSymbol: text, shipType: text, price: int64, agentSymbol: text, timestamp: time });
const marketTransaction = struct({
  waypointSymbol: text,
  shipSymbol: text,
  tradeSymbol: text,
  type: text,
  units: int64,
  pricePerUnit: int64,
  totalPrice: int64,
  timestamp: time,
});

export const purchaseShipResultSchema = struct({ agent: agentSchema, ship: shipSchema, transaction: shipyardTransaction });
/** purchase-cargo and sell-cargo answer the same shape. */
export const marketTransactionResultSchema = struct({ agent: agentSchema, cargo: cargoSchema, transaction: marketTransaction });

export type ContractAndAgent = Decoded<typeof contractAndAgentSchema>;
export type PurchaseShipResult = Decoded<typeof purchaseShipResultSchema>;
export type MarketTransactionResult = Decoded<typeof marketTransactionResultSchema>;

export const acceptContractResponse = struct({ data: contractAndAgentSchema });
export const fulfillContractResponse = struct({ data: contractAndAgentSchema });
export const purchaseShipResponse = struct({ data: purchaseShipResultSchema });
export const marketTransactionResponse = struct({ data: marketTransactionResultSchema });

// --- request bodies (decoded with Go's json.Decoder rules: decodeFirstValue) ----

export const deliveryRequestSchema = struct({ shipSymbol: text, tradeSymbol: text, units: int64 });
export const purchaseShipRequestSchema = struct({ shipType: text, waypointSymbol: text });
export const cargoTransactionRequestSchema = struct({ symbol: text, units: int64 });

// --- the parts an action's answer carries (copy/) ---------------------------

const navSchema = shipSchema.fields.nav;
const fuelSchema = shipSchema.fields.fuel;
const cooldownSchema = shipSchema.fields.cooldown;
const mountsSchema = shipSchema.fields.mounts;
const modulesSchema = shipSchema.fields.modules;

/** An answer's `transaction`: the ship it was for (checked against the path by copy/apply.ts) and what the ledger records. */
const transactionOf = struct({ shipSymbol: text });

/** navigate, warp, and `PATCH nav`: the new nav and the fuel. */
export const flightPartsSchema = struct({ nav: navSchema, fuel: fuelSchema });
/** jump: the new nav, the cooldown, and the antimatter bought (the agent's credits, the ship the purchase was for). */
export const jumpPartsSchema = struct({ nav: navSchema, cooldown: cooldownSchema, agent: agentSchema, transaction: transactionOf });
/** orbit and dock: the new nav. */
export const navPartsSchema = struct({ nav: navSchema });
/** refuel: fuel, agent and (newer API versions) cargo. */
export const refuelPartsSchema = struct({ agent: agentSchema, fuel: fuelSchema, cargo: cargoSchema, transaction: transactionOf });
/** extract, extract with a survey, and survey (which carries no cargo): cargo and cooldown. */
export const extractionPartsSchema = struct({ cargo: cargoSchema, cooldown: cooldownSchema });
export const surveyPartsSchema = struct({ cooldown: cooldownSchema });
/** purchase and sell cargo: the same shape as the write routes' own answers. */
export const tradePartsSchema = struct({ agent: agentSchema, cargo: cargoSchema, transaction: transactionOf });
/** deliver: the contract and the sender's cargo. */
export const deliverPartsSchema = struct({ contract: contractSchema, cargo: cargoSchema });
/** accept and fulfil. */
export const contractPartsSchema = struct({ agent: agentSchema, contract: contractSchema });
/** construction supply: the site after (only its waypoint is read) and the ship's cargo. */
export const constructionSupplyPartsSchema = struct({ construction: struct({ symbol: text }), cargo: cargoSchema });
/** construction supply's request body: the game's own, with the ship. */
export const constructionSupplyRequestSchema = struct({ shipSymbol: text });
/** purchase ship. */
export const shipyardPartsSchema = struct({ agent: agentSchema, ship: shipSchema });

/**
 * The members only the ledger reads, decoded apart from the parts above (copy.controller.ts): one that cannot be read costs
 * the ledger entry and not the copy's update.
 */
export const transactionMoneySchema = struct({ transaction: struct({ waypointSymbol: text, tradeSymbol: text, units: int64, totalPrice: int64, timestamp: time }) });
export const shipyardMoneySchema = struct({ transaction: shipyardTransaction });
/** install and remove a mount: the ship's whole mount list after, cargo and agent. */
export const mountPartsSchema = struct({ agent: agentSchema, mounts: mountsSchema, cargo: cargoSchema, transaction: transactionOf });
/** install and remove a module. */
export const modulePartsSchema = struct({ agent: agentSchema, modules: modulesSchema, cargo: cargoSchema, transaction: transactionOf });
/** chart and scrap: the credit change and the transaction that names the ship. */
export const creditPartsSchema = struct({ agent: agentSchema, transaction: transactionOf });
/** repair: the whole ship after, the agent and the transaction. */
export const repairPartsSchema = struct({ agent: agentSchema, ship: shipSchema, transaction: transactionOf });
/** transfer: the sender's cargo; the receiver is told by the request. */
export const transferPartsSchema = struct({ cargo: cargoSchema });
/** transfer's request body. */
export const transferRequestSchema = struct({ shipSymbol: text, tradeSymbol: text, units: int64 });

/** The envelope of `POST /copy/apply`: read first, to know which parts to read the rest as. */
export const applyEnvelopeSchema = struct({ method: text, path: text, receivedAt: time });
