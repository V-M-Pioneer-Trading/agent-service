import { Controller, Get, Request, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest } from "express";
import type { Copy } from "../copy";
import { COPY_LOCAL, LOST_BOOKINGS_LOCAL, LOST_HISTORY_ROWS_LOCAL, NOT_TAKEN_OVER_LOCAL, STORE_LOCAL } from "./support";

export interface HealthStatus {
  status: "ok";
  /** Present while MongoDB (the ledger and the rank) does not answer; the service itself is up. */
  store?: "unavailable";
  /** Present once bookings were dropped because the store did not take them in time: the ledger lacks that many. */
  lostBookings?: number;
  /** Present once history rows were dropped, because too many were waiting or the store refused them: the history lacks that many. */
  lostHistoryRows?: number;
  /** Present while the stored copy answers 503 because the game has not been read again: why. */
  copyBehind?: string;
  /** Present on a store that never got a copy from MySQL (db/takenOver.ts): which. Expected on a new installation. */
  notTakenOver?: string[];
}

const statusOf = (req: ExpressRequest): HealthStatus => {
  const lost = (req.app.locals[LOST_BOOKINGS_LOCAL] as () => number)();
  const lostRows = (req.app.locals[LOST_HISTORY_ROWS_LOCAL] as () => number)();
  const behind = (req.app.locals[COPY_LOCAL] as Copy).behindReason();
  const missing = (req.app.locals[NOT_TAKEN_OVER_LOCAL] as () => readonly string[])();
  return {
    status: "ok",
    ...((req.app.locals[STORE_LOCAL] as () => boolean)() ? {} : { store: "unavailable" }),
    ...(lost === 0 ? {} : { lostBookings: lost }),
    ...(lostRows === 0 ? {} : { lostHistoryRows: lostRows }),
    ...(behind === null ? {} : { copyBehind: behind }),
    ...(missing.length === 0 ? {} : { notTakenOver: [...missing] }),
  };
};

/**
 * Liveness. Mounted bare for local dev/compose and under /api/agent because
 * production CloudFront only routes requests matching a configured path
 * pattern. Credentials are ignored (routePolicy in auth.ts): the header is
 * never read and auth-service is never asked, so these keep answering while
 * it is down. The status is 200 also while MongoDB is away: a restart would not bring it back.
 */
@Route("")
@Tags("operational")
export class HealthController extends Controller {
  /** Liveness check. */
  @Get("health")
  public health(@Request() req: ExpressRequest): HealthStatus {
    return statusOf(req);
  }

  /** Liveness check on the production path prefix. */
  @Get("api/agent/health")
  public apiHealth(@Request() req: ExpressRequest): HealthStatus {
    return statusOf(req);
  }
}
