import { Controller, Get, Request, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest } from "express";
import { STORE_LOCAL } from "./support";

export interface HealthStatus {
  status: "ok";
  /** Present while MongoDB (the ledger and the rank) does not answer; the service itself is up. */
  store?: "unavailable";
}

const statusOf = (req: ExpressRequest): HealthStatus => ((req.app.locals[STORE_LOCAL] as () => boolean)() ? { status: "ok" } : { status: "ok", store: "unavailable" });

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
