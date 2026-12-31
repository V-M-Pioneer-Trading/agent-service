import { Body, Controller, Get, Header, Post, Query, Request, Response, Route, SuccessResponse, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { struct, time } from "../gateway/decode";
import { decodeBody } from "../http/body";
import { sendJsonText, TextAnswer } from "../http/json";
import { isLabelValue, readLabel } from "../http/label";
import { instantOfTime } from "../db/time";
import { atoi, Query as GoQuery, rawQueryOf } from "../http/query";
import { MAX_HOURS } from "../ledger/earnings";
import { isRoutesWindow } from "../ledger/routes";
import type { ContractsEarnings, CycleEarnings, CycleReportRequest, FleetEarnings, KindsEarnings, RoutesEarnings, ShipsEarnings } from "./models";
import { answer, earningsOf, fleetEarningsOf, goneOf } from "./support";

/** `hours` of the query: missing or empty is `fallback`. */
function hoursOf(req: ExpressRequest, fallback: number): number {
  const raw = new GoQuery(rawQueryOf(req.url)).get("hours");
  if (raw.length === 0) return fallback;
  const hours = atoi(raw);
  if (hours === null || hours < 1n || hours > BigInt(MAX_HOURS)) throw new TextAnswer(400, `hours must be a whole number from 1 to ${String(MAX_HOURS)}`);
  return Number(hours);
}

const cycleReportSchema = struct({ startedAt: time });

/**
 * What was earned, from the money ledger. Stored data only: no call to the game.
 *
 * `countsSince` is since when the ledger counts, null without a ledger (no copy yet, nothing moved, or a reset since). A window
 * is `covered` when the ledger counted from its start; that says nothing about lost answers (those are `unexplained`). Money is
 * null when there is no entry and the window is not covered: unknown, not 0. Not covered with entries is the sum of what is there.
 *
 * `income` and `costs` (0 or less) add up to `net`: sales, contract payments and chart rewards minus cargo purchases and fuel.
 * `investment` is beside them, signed: ships, repair, mounts, modules, cargo bought for construction, scrap money back. `unexplained` is the signed sum of the
 * differences found against the game. `byHandNet` is unlabelled money from `labelledSince` (the first labelled entry) on,
 * `unattributedNet` unlabelled money before it, which is not told apart.
 */
@Route("api/agent/v1")
@Response<string>(401, "no verified session")
@Response<string>(503, "auth-service could not be asked, or too many earnings reads are waiting: then Retry-After says when to ask again")
export class EarningsController extends Controller {
  /**
   * The fleet over time: `hours` one-hour buckets, newest first, the newest ending now, and their total.
   * @isInt _hours
   * @param _hours 1 to 168 (default 24)
   */
  @Tags("earnings")
  @Response<string>(400, "hours is not a whole number from 1 to 168")
  @Get("earnings")
  public async getEarnings(@Request() req: ExpressRequest, @Query("hours") _hours?: number): Promise<FleetEarnings> {
    return await answer<FleetEarnings>(req, await fleetEarningsOf(req).fleet(hoursOf(req, 24), goneOf(req)));
  }

  /**
   * Per ship over a window: every ship with an entry in it. A ship that is not listed earned 0 when the window is `covered`, else it
   * is unknown. A contract payment (accept, fulfil) counts, whole, for the ship that has the ledger's ship entries under the
   * payment's work cycle label; a ship listed for one may have no other entry in the window. `noShip` is what belongs to no ship:
   * a payment without a label, or whose cycle has no ship entry or entries of several ships (an accept, sent before a ship has
   * the contract).
   * @isInt _hours
   * @param _hours 1 to 168 (default 6)
   */
  @Tags("earnings")
  @Response<string>(400, "hours is not a whole number from 1 to 168")
  @Get("earnings/ships")
  public async getShipEarnings(@Request() req: ExpressRequest, @Query("hours") _hours?: number): Promise<ShipsEarnings> {
    return await answer<ShipsEarnings>(req, await earningsOf(req).ships(hoursOf(req, 6), goneOf(req)));
  }

  /**
   * Per kind of work over a window, the kinds as the labels name them; `byHand` and `unattributed` are beside them.
   * @isInt _hours
   * @param _hours 1 to 168 (default 6)
   */
  @Tags("earnings")
  @Response<string>(400, "hours is not a whole number from 1 to 168")
  @Get("earnings/kinds")
  public async getKindEarnings(@Request() req: ExpressRequest, @Query("hours") _hours?: number): Promise<KindsEarnings> {
    return await answer<KindsEarnings>(req, await earningsOf(req).kinds(hoursOf(req, 6), goneOf(req)));
  }

  /**
   * Every contract with an entry: what accepting and fulfilling paid (null: no such entry), its labelled sales, and `spent` (0 or
   * less; labelled cargo purchases and fuel). `spent` is null unless the accept is in the ledger and labelled, and the fulfil, if
   * there is one, labelled too: a contract worked by hand has spending tied to no contract. `net` is null unless `accepted`,
   * `fulfilled` and `spent` are all there.
   */
  @Tags("earnings")
  @Get("earnings/contracts")
  public async getContractEarnings(@Request() req: ExpressRequest): Promise<ContractsEarnings> {
    return await answer<ContractsEarnings>(req, await earningsOf(req).contracts(goneOf(req)));
  }

  /**
   * Earnings per route over a window: `1h` (steps of 5 min), `6h` (30 min) or `reset`, every entry of the current ledger
   * (1 h, the oldest step shorter). A route is kind, from, to and good as the work label named them; a cycle's entries are all
   * in one route. `not-named` (per kind), `by-hand` and `unattributed` hold the rest, so the rows' `net` adds up to the total's.
   * `netPerHour` is over the counted time. One answer per window is worked out and served again for 5 seconds (`end` says when
   * it was worked out; a new agent or ledger is read at once). Callers of one read share it, and count against the limit of 20 waiting.
   * @param _window `1h`, `6h` or `reset`
   */
  @Tags("earnings")
  @Response<string>(400, "window is not 1h, 6h or reset")
  @Get("earnings/routes")
  public async getRouteEarnings(@Request() req: ExpressRequest, @Query("window") _window?: string): Promise<RoutesEarnings> {
    const window = new GoQuery(rawQueryOf(req.url)).get("window").toString("latin1");
    if (!isRoutesWindow(window)) throw new TextAnswer(400, "window must be 1h, 6h or reset");
    const text = await earningsOf(req).routes(window, goneOf(req));
    sendJsonText(req.res as ExpressResponse, text);
    // Sent, so tsoa writes nothing; the type is what the spec says.
    return undefined as unknown as RoutesEarnings;
  }

  /**
   * A finished work cycle: when it began, and in the `X-Work-*` headers its label and route (`X-Work-Kind` and `X-Work-Cycle`,
   * and at least one of `X-Work-From`, `X-Work-To`, `X-Work-Good`). Its finish is the moment this is received. 204 also when
   * nothing is stored: the cycle is known already, there is no running ledger, or it began before that ledger counted. A start
   * ahead of our clock is taken as now. Stored data only: no call to the game, no ledger entry.
   */
  @Tags("earnings")
  @SuccessResponse(204, "taken")
  @Response<string>(400, "no label or route, an invalid header, or startedAt is not RFC 3339")
  @Response<string>(403, "session lacks fleet:control")
  @Post("earnings/cycles")
  public async reportCycle(@Request() req: ExpressRequest, @Body() _report?: CycleReportRequest, @Header("X-Work-Kind") _workKind?: string, @Header("X-Work-Cycle") _workCycle?: string, @Header("X-Work-Contract") _workContract?: string, @Header("X-Work-From") _workFrom?: string, @Header("X-Work-To") _workTo?: string, @Header("X-Work-Good") _workGood?: string): Promise<void> {
    const label = readLabel(req);
    if (label === null || (label.from === null && label.to === null && label.good === null)) throw new TextAnswer(400, "a cycle report needs the work label and its route");
    const { startedAt } = await decodeBody(req, cycleReportSchema);
    const started = instantOfTime(startedAt);
    if (started.seconds < 0) throw new TextAnswer(400, "startedAt is required, RFC 3339");
    await earningsOf(req).report(label, started.seconds * 1000 + Math.floor(started.nanos / 1e6));
    (req.res as ExpressResponse).status(204).end();
  }

  /**
   * What one cycle label earned and spent. An unknown cycle has `money` and both times null.
   * @param _cycle The `X-Work-Cycle` label: 1 to 64 printable ASCII characters
   */
  @Tags("earnings")
  @Response<string>(400, "cycle is missing, or not 1 to 64 printable ASCII characters")
  @Get("earnings/cycle")
  public async getCycleEarnings(@Request() req: ExpressRequest, @Query("cycle") _cycle?: string): Promise<CycleEarnings> {
    const cycle = new GoQuery(rawQueryOf(req.url)).get("cycle").toString("latin1");
    if (!isLabelValue(cycle)) throw new TextAnswer(400, "cycle must be 1 to 64 printable ASCII characters");
    return await answer<CycleEarnings>(req, await earningsOf(req).cycle(cycle, goneOf(req)));
  }
}
