import { Controller, Get, Request, Response, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest } from "express";
import type { AgentRank } from "./models";
import { answer, goneOf, rankOf, rankReadsOf } from "./support";

/** Our place among all agents and when the week ends (meta#525). Stored data only: no call to the game. */
@Route("api/agent/v1")
export class RankController extends Controller {
  /**
   * Our rank by credits, the number of agents and the first three, as last worked out (once an hour at most), and the next
   * reset time as the game last predicted it. `ranking` is null while nothing is stored yet: before the first walk and after a
   * reset. Equal credits share a rank.
   */
  @Tags("rank")
  @Response<string>(401, "no verified session")
  @Response<string>(503, "too many rank reads are waiting (then Retry-After says when to ask again), or auth-service could not be asked")
  @Get("rank")
  public async getRank(@Request() req: ExpressRequest): Promise<AgentRank> {
    return await answer<AgentRank>(req, await rankReadsOf(req).run(goneOf(req), () => rankOf(req).read()));
  }
}
