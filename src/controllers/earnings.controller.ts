import { Controller, Get, Query, Request, Response, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest } from "express";
import { TextAnswer } from "../http/json";
import { isLabelValue } from "../http/label";
import { atoi, Query as GoQuery, rawQueryOf } from "../http/query";
import { MAX_HOURS } from "../ledger/earnings";
import type { ContractsEarnings, CycleEarnings, FleetEarnings, KindsEarnings, ShipsEarnings } from "./models";
import { answer, earningsOf, goneOf } from "./support";

/** `hours` of the query: missing or empty is `fallback`. */
function hoursOf(req: ExpressRequest, fallback: number): number {
  const raw = new GoQuery(rawQueryOf(req.url)).get("hours");
  if (raw.length === 0) return fallback;
  const hours = atoi(raw);
  if (hours === null || hours < 1n || hours > BigInt(MAX_HOURS)) throw new TextAnswer(400, `hours must be a whole number from 1 to ${String(MAX_HOURS)}`);
  return Number(hours);
}

/**
 * What was earned, from the money ledger. Stored data only: no call to the game.
 *
 * `countsSince` is since when the ledger counts, null without a ledger (no copy yet, nothing moved, or a reset since). A window
 * is `covered` when the ledger counted from its start; that says nothing about lost answers (those are `unexplained`). Money is
 * null when there is no entry and the window is not covered: unknown, not 0. Not covered with entries is the sum of what is there.
 *
 * `income` and `costs` (0 or less) add up to `net`: sales, contract payments and chart rewards minus cargo purchases and fuel.
 * `investment` is beside them, signed: ships, repair, mounts, modules, scrap money back. `unexplained` is the signed sum of the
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
    return await answer<FleetEarnings>(req, await earningsOf(req).fleet(hoursOf(req, 24), goneOf(req)));
  }

  /**
   * Per ship over a window: every ship with an entry in it. A ship that is not listed earned 0 when the window is `covered`, else it
   * is unknown. `noShip` is what belongs to no ship (contract payments).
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
