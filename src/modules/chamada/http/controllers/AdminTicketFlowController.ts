import { Context } from "hono";
import { getOperatorId } from "../../../../platform/auth/operatorId.ts";
import { authenticatedOperatorName } from "../../domain/operatorName.ts";
import { broadcastUpdate } from "../../infra/realtime/websocket.ts";
import { parseId } from "../../../../platform/http/params.ts";
import { MOVE_REASON_MAX, MOVE_REASON_MIN } from "../../domain/types.ts";
import { TicketStepAdminService, moveFailureHttp } from "../../application/TicketStepAdminService.ts";

const bad = (c: Context, error: string, code: string) => c.json({ error, code }, 400);

/** Movimentação de etapa pelo admin: só HTTP (validação de entrada e mapeamento de erros). */
export class AdminTicketFlowController {
  static async listActive(c: Context) {
    const unitId = parseId(c.req.query("unitId"));
    if (unitId === null) return bad(c, "Parâmetro unitId inválido", "INVALID_ID");
    const tickets = await TicketStepAdminService.listActive(unitId);
    return c.json({ tickets });
  }

  static async move(c: Context) {
    const ticketId = parseId(c.req.param("id"));
    if (ticketId === null) return bad(c, "Parâmetro id inválido", "INVALID_ID");

    const adminId = getOperatorId(c);
    if (!adminId) return c.json({ error: "Operador não identificado.", code: "UNAUTHENTICATED" }, 401);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const direction = body?.direction;
    if (direction !== "forward" && direction !== "back") return bad(c, "direction deve ser forward ou back", "INVALID_DIRECTION");
    const fromStep = body?.from_step;
    if (typeof fromStep !== "number" || !Number.isInteger(fromStep)) return bad(c, "from_step inválido", "INVALID_STEP");
    // Remove caracteres de controle e marcas bidi (exibição/log injection) antes de medir o tamanho.
    const reason = typeof body?.reason === "string"
      ? body.reason.replace(/[\p{Cc}‎‏‪-‮⁦-⁩]/gu, "").trim()
      : "";
    if (reason.length < MOVE_REASON_MIN) return bad(c, `Informe o motivo (mínimo ${MOVE_REASON_MIN} caracteres)`, "REASON_REQUIRED");
    if (reason.length > MOVE_REASON_MAX) return bad(c, `Motivo longo demais (máximo ${MOVE_REASON_MAX} caracteres)`, "REASON_TOO_LONG");

    const result = await TicketStepAdminService.move({
      ticketId, adminId, adminName: authenticatedOperatorName(c), direction, fromStep, reason,
    });
    if ("code" in result) {
      const { status, error } = moveFailureHttp(result.code);
      return c.json({ error, code: result.code }, status);
    }

    // A movimentação já foi confirmada: falha de broadcast não pode virar 500.
    try {
      await broadcastUpdate(null, { type: "ticket_next_step", ticket_id: ticketId, operatorId: adminId });
    } catch (e) {
      console.warn(`[AdminTicketFlow] falha no broadcast da senha ${ticketId}: ${e instanceof Error ? e.name : "erro"}`);
    }
    return c.json(result.response);
  }
}
