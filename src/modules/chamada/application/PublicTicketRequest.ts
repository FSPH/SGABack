import { db } from "../../../platform/db/prisma.ts";
import { SCHEDULED_PRIORITY_CODE } from "../domain/types.ts";
import type { CreateTicketInput } from "./TicketService.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";

/** Erro de validação do POST público /api/tickets (vira 400/403/404 com mensagem fixa, nunca vaza detalhe interno). */
export class PublicTicketRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 = 400,
  ) {
    super(message);
    this.name = "PublicTicketRequestError";
  }
}

const MAX_NAME = 120;
const MAX_CODE = 40;

const positiveInt = (v: unknown): number | null => {
  const n = typeof v === "string" && /^\d{1,9}$/.test(v.trim()) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * Valida e normaliza o corpo do POST público de senha (totem). Rota sem autenticação: só aceita o que o totem
 * envia (service_id, unit_id, is_priority, priority_type, totem_id, customer_name). O tipo `scheduled` é do
 * check-in interno (usa createTicket direto) e nunca é aceito aqui. priority_type exige PriorityType ativo.
 */
export async function parsePublicTicketRequest(body: unknown): Promise<CreateTicketInput> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new PublicTicketRequestError("Corpo inválido");
  const b = body as Record<string, unknown>;

  const serviceId = positiveInt(b.service_id);
  const unitId = positiveInt(b.unit_id);
  if (serviceId === null) throw new PublicTicketRequestError("service_id inválido");
  if (unitId === null) throw new PublicTicketRequestError("unit_id inválido");

  let totemId: number | null = null;
  if (b.totem_id !== undefined && b.totem_id !== null && b.totem_id !== "") {
    totemId = positiveInt(b.totem_id);
    if (totemId === null) throw new PublicTicketRequestError("totem_id inválido");
  }

  let customerName: string | null = null;
  if (b.customer_name !== undefined && b.customer_name !== null) {
    if (typeof b.customer_name !== "string") throw new PublicTicketRequestError("customer_name inválido");
    const name = b.customer_name.trim();
    if (name.length > MAX_NAME) throw new PublicTicketRequestError("customer_name muito longo");
    customerName = name || null;
  }

  let priorityType: string | null = null;
  if (b.priority_type !== undefined && b.priority_type !== null) {
    if (typeof b.priority_type !== "string") throw new PublicTicketRequestError("priority_type inválido");
    priorityType = b.priority_type.trim();
    if (!priorityType || priorityType.length > MAX_CODE) throw new PublicTicketRequestError("priority_type inválido");
    if (priorityType === SCHEDULED_PRIORITY_CODE) throw new PublicTicketRequestError("priority_type inválido");
  }

  const isPriority = !!b.is_priority || priorityType !== null;
  if (priorityType !== null && b.is_priority !== undefined && !b.is_priority) {
    throw new PublicTicketRequestError("priority_type incoerente com is_priority");
  }

  const service = await db().service.findUnique({ where: { id: serviceId }, select: { isActive: true, unitId: true } });
  if (!service) throw new PublicTicketRequestError("Service not found", 404);
  if (!service.isActive) throw new PublicTicketRequestError("Serviço inativo");
  if (service.unitId != null && service.unitId !== unitId) throw new PublicTicketRequestError("unit_id não corresponde ao serviço");

  // A unidade também precisa ser desta empresa (o serviço global, sem unidade, aceitaria qualquer unit_id).
  if (!(await db().unit.findUnique({ where: { id: unitId }, select: { isActive: true } }))) throw new PublicTicketRequestError("Unit not found", 404);

  // Totem desativado: o link público dele fica fora do ar (não emite senha). Totem inexistente também é recusado.
  if (totemId !== null) {
    const totem = await db().totem.findUnique({ where: { id: totemId }, select: { isActive: true, unitId: true } });
    if (!totem) throw new PublicTicketRequestError("Totem não encontrado", 404);
    if (!totem.isActive) throw new PublicTicketRequestError("Totem desativado", 403);
  }

  if (priorityType !== null) {
    const type = await db().priorityType.findUnique({ where: { empresaOperadoraId_code: { empresaOperadoraId: currentEmpresaId(), code: priorityType } }, select: { isActive: true } });
    if (!type?.isActive) throw new PublicTicketRequestError("priority_type inválido");
  }

  return { serviceId, unitId, isPriority, priorityType, totemId, customerName };
}
