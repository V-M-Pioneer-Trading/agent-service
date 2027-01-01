import { Body, Controller, Get, Header, Path, Post, Query, Request, Response, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { struct, type Schema } from "../gateway/decode";
import { applyEnvelopeSchema } from "../gateway/schema";
import { findAction } from "../copy/apply";
import { decodeRead, readBody, type BodyRead } from "../http/body";
import { TextAnswer } from "../http/json";
import { readLabel } from "../http/label";
import { instantOfTime } from "../db/time";
import { lastSegmentOf } from "../http/muxCompat";
import { atoi, Query as GoQuery, rawQueryOf } from "../http/query";
import { utf8 } from "../persistence";
import type { Agent, Contract, CopyApplyRequest, CopyDifference, CopyReconciled, CopyStatus, Ship } from "./models";
import { answer, callerOf, copyOf, copyRead } from "./support";

/** The ledger's members of the answer (meta#474), or null: they never cost the copy its update. */
function readMoney(read: BodyRead, schema: Schema): unknown {
  try {
    return decodeRead(read, struct({ data: schema })).data;
  } catch (err) {
    if (err instanceof TextAnswer) return null;
    throw err;
  }
}

/**
 * The stored copy of the game (meta#297): ships, contracts and the agent kept on our side, current from what our actions
 * answer and corrected by reconciles. The reads below never reach the game; only a reconcile does: when asked, and after a game
 * reset.
 *
 * With no copy yet (nothing reconciled, or a game reset seen and not replaced yet), a read is a 503 with `Retry-After`, never an empty list. The live reads
 * (`/agent`, `/ships`, `/contracts`, ...) are unchanged and still ask the game.
 *
 * The public reads of the copy share one queue (meta#533): one at a time, at most 40 waiting, then 503 with `Retry-After`.
 */
@Route("api/agent/v1")
@Response<string>(401, "no verified session")
@Response<string>(503, "auth-service could not be asked")
export class CopyController extends Controller {
  /**
   * When the copy was last reconciled, whether a reconcile runs, when this process started, and the newest difference.
   * `lastReconciledAt` is null while there is no copy: before the first reconcile, and from a seen game reset until the copy is replaced.
   */
  @Tags("copy")
  @Response<string>(503, "too many copy reads are waiting (then Retry-After says when to ask again), or auth-service could not be asked")
  @Get("copy")
  public async getCopy(@Request() req: ExpressRequest): Promise<CopyStatus> {
    return await answer<CopyStatus>(req, await copyRead(req, () => copyOf(req).status()));
  }

  /**
   * Compares the copy with the game and takes the game's value, as the caller (their Authorization is forwarded, so the
   * gateway lane follows them). A call while a reconcile runs joins it. Answers when it is done; a failure relays st-gateway's answer.
   *
   * A game reset (a later `resetDate` from auth-service) empties the copy: every copy read is then a 503 with `Retry-After`, and
   * the service runs this reconcile by itself until one has stored the new universe. Nothing of that replacement is recorded as a
   * difference.
   */
  @Tags("copy")
  @Response<string>(403, "session lacks fleet:control")
  @Response<string>(502, "st-gateway answered with something unreadable, or the walk could not collect every ship or contract")
  @Response<string>(504, "st-gateway did not answer")
  @Post("copy/reconcile")
  public async reconcile(@Request() req: ExpressRequest): Promise<CopyReconciled> {
    return await answer<CopyReconciled>(req, await copyOf(req).reconcile(callerOf(req)));
  }

  /**
   * What reconciles found different, oldest first, at most 100 with an id above `after`.
   * @isInt after
   * @param after Only differences with a greater id (default 0)
   */
  @Tags("copy")
  @Response<string>(400, "after is not a non-negative integer")
  @Response<string>(503, "too many copy reads are waiting (then Retry-After says when to ask again), or auth-service could not be asked")
  @Get("copy/differences")
  public async getDifferences(@Request() req: ExpressRequest, @Query("after") _after?: number): Promise<CopyDifference[]> {
    const raw = new GoQuery(rawQueryOf(req.url)).get("after");
    let after = 0n;
    if (raw.length > 0) {
      const parsed = atoi(raw);
      if (parsed === null || parsed < 0n) throw new TextAnswer(400, "after must be a non-negative integer");
      after = parsed;
    }
    return await answer<CopyDifference[]>(req, await copyRead(req, () => copyOf(req).differences(after)));
  }

  /**
   * Keeps the copy current from one action's answer. Called by fleet-service after each action it sent. Never touches the game.
   *
   * The body is read by the handler: the first JSON value, member names in any case, at most 1 MiB. A `/my/...` path of no action
   * family of ours is accepted and ignored (the copy is corrected by the next reconcile). The one path outside `/my/` is a
   * construction supply, `/systems/{s}/waypoints/{w}/construction/supply`; any other is a 400.
   *
   * An action that moved credits also makes a ledger entry (meta#474).
   * A work label (`X-Work-Kind` with `X-Work-Cycle`, `X-Work-Contract` optional, and the route of the work in `X-Work-From`, `X-Work-To` and `X-Work-Good`, each optional on its own; all 1-64 printable ASCII characters 0x20-0x7E, sent once) is stored with the ledger entry; without one the action counts as made by hand. An invalid or half label is a 400.
   */
  @Tags("copy")
  @Response<string>(400, "invalid request body, or a member is missing")
  @Response<string>(403, "session lacks fleet:control")
  @Post("copy/apply")
  public async apply(@Request() req: ExpressRequest, @Body() _action?: CopyApplyRequest, @Header("X-Work-Kind") _workKind?: string, @Header("X-Work-Cycle") _workCycle?: string, @Header("X-Work-Contract") _workContract?: string, @Header("X-Work-From") _workFrom?: string, @Header("X-Work-To") _workTo?: string, @Header("X-Work-Good") _workGood?: string): Promise<void> {
    const read = await readBody(req);
    const envelope = decodeRead(read, applyEnvelopeSchema);
    if (envelope.method !== "POST" && envelope.method !== "PATCH") throw new TextAnswer(400, "method must be POST or PATCH");
    const found = findAction(envelope.method, envelope.path);
    if (found === null && !envelope.path.startsWith("/my/")) throw new TextAnswer(400, "path must be a SpaceTraders path, /my/... or a construction supply");
    const received = instantOfTime(envelope.receivedAt);
    if (received.seconds < 0 || envelope.receivedAt.startsWith("0001-")) throw new TextAnswer(400, "receivedAt is required, RFC 3339");
    const label = readLabel(req);
    const receivedAt = new Date(received.seconds * 1000 + Math.floor(received.nanos / 1e6));
    // A path of no family of ours still goes to `apply`, which logs it and does nothing.
    if (found === null) await copyOf(req).apply({ method: envelope.method, path: envelope.path, data: null, body: null, receivedAt });
    else {
      const parts = decodeRead(read, struct({ data: found.action.data, ...(found.action.body === undefined ? {} : { body: found.action.body }) }));
      const money = found.action.money === undefined ? undefined : readMoney(read, found.action.money);
      await copyOf(req).apply({ method: envelope.method, path: envelope.path, data: parts.data, body: "body" in parts ? parts.body : null, money, receivedAt, label });
    }
    (req.res as ExpressResponse).status(204).end();
  }

  /** The agent, as the copy has it. */
  @Tags("copy")
  @Response<string>(503, "no copy yet, the copy is behind an answered action, or too many copy reads are waiting (Retry-After says when to ask again), or auth-service could not be asked")
  @Get("copy/agent")
  public async getCopyAgent(@Request() req: ExpressRequest): Promise<Agent> {
    return await answer<Agent>(req, await copyRead(req, () => copyOf(req).read.agent()));
  }

  /** Every ship, in the game's order. A ship that has arrived is in orbit at its destination, a cooldown counts down. */
  @Tags("copy")
  @Response<string>(503, "no copy yet, the copy is behind an answered action, or too many copy reads are waiting (Retry-After says when to ask again), or auth-service could not be asked")
  @Get("copy/ships")
  public async getCopyShips(@Request() req: ExpressRequest): Promise<Ship[]> {
    const copy = copyOf(req);
    return await answer<Ship[]>(req, await copyRead(req, () => copy.read.ships(copy.now())));
  }

  /**
   * One ship, as the copy has it.
   * @param shipSymbol Ship symbol
   */
  @Tags("copy")
  @Response<string>(404, "ship not found")
  @Response<string>(503, "no copy yet, the copy is behind an answered action, or too many copy reads are waiting (Retry-After says when to ask again), or auth-service could not be asked")
  @Get("copy/ships/{shipSymbol}")
  public async getCopyShip(@Path() shipSymbol: string, @Request() req: ExpressRequest): Promise<Ship> {
    const symbol = utf8(lastSegmentOf(req));
    const copy = copyOf(req);
    const ship = symbol === null ? null : await copyRead(req, () => copy.read.ship(symbol, copy.now()));
    if (ship === null) throw new TextAnswer(404, "ship not found");
    return await answer<Ship>(req, ship);
  }

  /** Every contract, in the game's order. */
  @Tags("copy")
  @Response<string>(503, "no copy yet, the copy is behind an answered action, or too many copy reads are waiting (Retry-After says when to ask again), or auth-service could not be asked")
  @Get("copy/contracts")
  public async getCopyContracts(@Request() req: ExpressRequest): Promise<Contract[]> {
    return await answer<Contract[]>(req, await copyRead(req, () => copyOf(req).read.contracts()));
  }
}
