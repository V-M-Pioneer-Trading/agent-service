import { Body, Controller, Header, Path, Post, Request, Response, Route, Tags } from "@tsoa/runtime";
import type { Request as ExpressRequest } from "express";
import type { Caller, GatewayClient } from "../gateway/client";
import { cargoTransactionRequestSchema, purchaseShipRequestSchema } from "../gateway/schema";
import type { MarketTransactionResult as DecodedResult } from "../gateway/schema";
import { decodeBody } from "../http/body";
import { TextAnswer } from "../http/json";
import { readLabel } from "../http/label";
import { segmentFromEnd } from "../http/muxCompat";
import { requireHandControl } from "../handControl";
import { persistCargoTrade, persistShipPurchase, utf8 } from "../persistence";
import type { CargoTransactionRequest, HandControlErrorBody, MarketTransactionResult, PurchaseShipRequest, PurchaseShipResult } from "./models";
import { answer, callerOf, copyOf, errorLogOf, gatewayOf, historyOf } from "./support";

/**
 * The ship writes: they move credits, so they live here and not in fleet-service, which does not own
 * the transaction history. Each needs a session carrying `fleet:control` (routePolicy in auth.ts),
 * forwards that session to st-gateway, and records the purchase or sale after the gateway says it
 * happened (best effort: a failed write is logged and the answer is still the gateway's).
 *
 * The bodies are read by the handlers, not by tsoa: the first JSON value, whatever follows it
 * ignored, member names in any case, Content-Type never checked, at most 1 MiB. Each is declared
 * optional below only so that it is documented: nothing validates it before the handler runs
 * (no body parser is mounted). A body error, then a missing member, are answered before the
 * gateway is asked.
 */
@Route("api/agent/v1")
@Response<string>(400, "invalid request body, or a member is missing")
@Response<string>(401, "no verified session")
@Response<string>(403, "session lacks fleet:control")
@Response<string>(502, "st-gateway answered with something unreadable")
@Response<string>(503, "auth-service could not be asked")
@Response<string>(504, "st-gateway did not answer")
export class ShipsController extends Controller {
  /**
   * Calls SpaceTraders' purchase-ship, then records the transaction in the history.
   * A work label (`X-Work-Kind` with `X-Work-Cycle`, `X-Work-Contract` optional, and the route of the work in `X-Work-From`, `X-Work-To` and `X-Work-Good`, each optional on its own; all 1-64 printable ASCII characters 0x20-0x7E, sent once) is stored with the ledger entry; without one the action counts as made by hand. An invalid or half label is a 400.
   */
  @Tags("ships")
  @Post("ships/purchase")
  public async purchaseShip(@Request() req: ExpressRequest, @Body() _purchase?: PurchaseShipRequest, @Header("X-Work-Kind") _workKind?: string, @Header("X-Work-Cycle") _workCycle?: string, @Header("X-Work-Contract") _workContract?: string, @Header("X-Work-From") _workFrom?: string, @Header("X-Work-To") _workTo?: string, @Header("X-Work-Good") _workGood?: string): Promise<PurchaseShipResult> {
    const body = await decodeBody(req, purchaseShipRequestSchema);
    if (body.shipType === "" || body.waypointSymbol === "") {
      throw new TextAnswer(400, "shipType and waypointSymbol are required");
    }
    const label = readLabel(req);
    const result = await gatewayOf(req).purchaseShip(callerOf(req), body.shipType, body.waypointSymbol);
    const receivedAt = new Date();
    await persistShipPurchase(historyOf(req), result, errorLogOf(req));
    // The stored copy follows the answer (meta#297); it never fails the purchase.
    await copyOf(req).apply({ method: "POST", path: "/my/ships", body: null, data: result, receivedAt, label });
    return await answer<PurchaseShipResult>(req, result);
  }

  /**
   * Calls SpaceTraders' purchase-cargo, then records the transaction in the history.
   * A work label (`X-Work-Kind` with `X-Work-Cycle`, `X-Work-Contract` optional, and the route of the work in `X-Work-From`, `X-Work-To` and `X-Work-Good`, each optional on its own; all 1-64 printable ASCII characters 0x20-0x7E, sent once) is stored with the ledger entry; without one the action counts as made by hand. An invalid or half label is a 400.
   * @param shipSymbol Ship symbol
   */
  @Tags("ships")
  @Response<HandControlErrorBody>(409, "the ship is on autopilot: take manual control first")
  @Response<HandControlErrorBody>(503, "the autopilot state could not be confirmed, or auth-service could not be asked")
  @Post("ships/{shipSymbol}/purchase")
  public async purchaseCargo(@Path() shipSymbol: string, @Request() req: ExpressRequest, @Body() _trade?: CargoTransactionRequest, @Header("X-Work-Kind") _workKind?: string, @Header("X-Work-Cycle") _workCycle?: string, @Header("X-Work-Contract") _workContract?: string, @Header("X-Work-From") _workFrom?: string, @Header("X-Work-To") _workTo?: string, @Header("X-Work-Good") _workGood?: string): Promise<MarketTransactionResult> {
    return await this.tradeCargo(req, "PURCHASE", (gateway, caller, ship, good, units) => gateway.purchaseCargo(caller, ship, good, units));
  }

  /**
   * Calls SpaceTraders' sell-cargo, then records the transaction in the history.
   * A work label (`X-Work-Kind` with `X-Work-Cycle`, `X-Work-Contract` optional, and the route of the work in `X-Work-From`, `X-Work-To` and `X-Work-Good`, each optional on its own; all 1-64 printable ASCII characters 0x20-0x7E, sent once) is stored with the ledger entry; without one the action counts as made by hand. An invalid or half label is a 400.
   * @param shipSymbol Ship symbol
   */
  @Tags("ships")
  @Response<HandControlErrorBody>(409, "the ship is on autopilot: take manual control first")
  @Response<HandControlErrorBody>(503, "the autopilot state could not be confirmed, or auth-service could not be asked")
  @Post("ships/{shipSymbol}/sell")
  public async sellCargo(@Path() shipSymbol: string, @Request() req: ExpressRequest, @Body() _trade?: CargoTransactionRequest, @Header("X-Work-Kind") _workKind?: string, @Header("X-Work-Cycle") _workCycle?: string, @Header("X-Work-Contract") _workContract?: string, @Header("X-Work-From") _workFrom?: string, @Header("X-Work-To") _workTo?: string, @Header("X-Work-Good") _workGood?: string): Promise<MarketTransactionResult> {
    return await this.tradeCargo(req, "SELL", (gateway, caller, ship, good, units) => gateway.sellCargo(caller, ship, good, units));
  }

  /** Purchase-cargo and sell-cargo: same body, same answer, same history row modulo its type. */
  private async tradeCargo(
    req: ExpressRequest,
    type: "PURCHASE" | "SELL",
    call: (gateway: GatewayClient, caller: Caller, ship: Uint8Array, good: string, units: bigint) => Promise<DecodedResult>,
  ): Promise<MarketTransactionResult> {
    const body = await decodeBody(req, cargoTransactionRequestSchema);
    if (body.symbol === "" || body.units <= 0n) {
      throw new TextAnswer(400, "symbol and units (>0) are required");
    }
    const label = readLabel(req);
    // The ship is the second to last segment of the decoded path, as bytes; the history takes it from here, not from the answer.
    const ship = segmentFromEnd(req, 1);
    // Spend-path guard (meta#191): after validation, before the gateway; a refusal makes no st-gateway call.
    await requireHandControl(req, ship);
    const result = await call(gatewayOf(req), callerOf(req), ship, body.symbol, body.units);
    const receivedAt = new Date();
    await persistCargoTrade(historyOf(req), type, ship, result, errorLogOf(req));
    // The stored copy follows the answer (meta#297); a ship symbol that is not UTF-8 is not one the copy can hold.
    const symbol = utf8(ship);
    if (symbol !== null) {
      await copyOf(req).apply({ method: "POST", path: `/my/ships/${encodeURIComponent(symbol)}/${type === "PURCHASE" ? "purchase" : "sell"}`, body: null, data: result, receivedAt, label });
    }
    return await answer<MarketTransactionResult>(req, result);
  }
}
