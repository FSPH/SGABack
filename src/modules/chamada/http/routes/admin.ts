import { WorkflowDiagramService, type DiagramPeriod } from "../../application/WorkflowDiagramService.ts";
import { Hono } from "hono";
import { AdminController } from "../controllers/AdminController.ts";
import { AdminTicketFlowController } from "../controllers/AdminTicketFlowController.ts";
import { UnitModel } from "../../infra/Unit.ts";
import { ServiceModel } from "../../infra/Service.ts";
import { RoomModel } from "../../infra/Room.ts";
import { TotemModel } from "../../infra/Totem.ts";
import { db } from "../../../../platform/db/prisma.ts";
import { broadcastUpdate } from "../../infra/realtime/websocket.ts";
import authMiddleware from "../../../../platform/auth/authMiddleware.ts";
import { PERM as P, requireReferenceRead as ref, requirePermission as perm } from "../middleware/guards.ts";
import { requireNumericId } from "../../../../platform/http/params.ts";
import { SettingsService } from "../../application/SettingsService.ts";
import { SettingsController } from "../controllers/SettingsController.ts";
import * as fs from "fs";
import * as path from "path";
import { SCHEDULED_PRIORITY_CODE } from "../../domain/types.ts";
import { bodyLimit } from "hono/body-limit";
import { prismaCode } from "../../../../platform/db/prismaErrors.ts";
import { uniqueIds } from "../../domain/ids.ts";
import { assertTenantRefs, requireInTenant } from "../../infra/tenantRefs.ts";
import { MEDIA_TYPES } from "../../domain/domains.ts";
import { currentEmpresaId } from "../../../../platform/tenant/tenantContext.ts";

/**
 * Exclusão barrada pelas FKs RESTRICT (histórico de senhas, serviços, etapas de workflow, agendas de captação):
 * 409 com o caminho alternativo (desativar). O histórico nunca é apagado em cascata.
 */
async function deleteOrConflict(remove: () => Promise<unknown>, message: string): Promise<Response | null> {
  try {
    await remove();
    return null;
  } catch (err) {
    if (prismaCode(err) === "P2003") {
      return Response.json({ success: false, code: "IN_USE", error: message }, { status: 409 });
    }
    throw err;
  }
}

const admin = new Hono<{ Bindings: { DATABASE_URL: string } }>();

admin.use(authMiddleware);
// RBAC por permissão (modules/chamada/domain/permissions.ts), verificada em CADA rota abaixo. Leituras de referência (units, services,
// rooms, totems/:id, priority-types, display-panels) aceitam também app.acessar + admin.referencias.ler (telas de operação); o resto exige a
// permissão específica. O default fail-closed é app.acessar; o teste admin.permissions.test.ts garante que toda rota tem sua permissão.
admin.use(perm(P.APP_ACESSAR));

// ── Settings ──────────────────────────────────────────────────────────────────
admin.get("/settings", perm(P.SISTEMA_CONFIGURACOES_LER), SettingsController.get);
admin.put("/settings", perm(P.SISTEMA_CONFIGURACOES_ESCREVER), SettingsController.update);

// ── Units ─────────────────────────────────────────────────────────────────────
admin.get("/units", ref(P.CADASTROS_UNIDADES_LER), AdminController.listUnits);

/** Logo da unidade: vazia, endereço http(s) ou imagem embutida (PNG/JPEG em base64, até ~150 KB). Nunca `javascript:` nem SVG. */
export function logoUrlError(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return "logo_url inválida";
  if (/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(value)) return value.length <= 200_000 ? null : "A imagem da logo é grande demais";
  if (value.length > 2048) return "logo_url muito longa";
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? null : "logo_url deve começar com http:// ou https://";
  } catch { return "logo_url inválida"; }
}

admin.post("/units", perm(P.CADASTROS_UNIDADES_ESCREVER), async (c) => {
  const data = await c.req.json();
  const logoError = logoUrlError(data.logo_url);
  if (logoError) return c.json({ error: logoError, code: "VALIDATION_ERROR" }, 400);
  const unit = await UnitModel.create({
    name: data.name,
    cnpj: data.cnpj,
    address: data.address,
    phone: data.phone,
    description: data.description,
    logoUrl: data.logo_url || null
  });
  await broadcastUpdate(null, { type: "units_updated" });
  return c.json(unit);
});

admin.put("/units/:id", perm(P.CADASTROS_UNIDADES_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  const data = await c.req.json();
  const logoError = logoUrlError(data.logo_url);
  if (logoError) return c.json({ error: logoError, code: "VALIDATION_ERROR" }, 400);
  await UnitModel.update(id, {
    name: data.name,
    cnpj: data.cnpj,
    address: data.address,
    phone: data.phone,
    description: data.description,
    logoUrl: data.logo_url,
  });
  await broadcastUpdate(null, { type: "units_updated" });
  return c.json({ success: true });
});

admin.delete("/units/:id", perm(P.CADASTROS_UNIDADES_ESCREVER), requireNumericId, async (c) => {
  const id = Number(c.req.param("id"));
  const conflict = await deleteOrConflict(
    () => UnitModel.delete(id),
    "A unidade tem senhas, serviços ou agendas vinculados e não pode ser excluída. Desative-a.",
  );
  if (conflict) return conflict;
  await broadcastUpdate(null, { type: "units_updated" });
  return c.json({ success: true });
});

admin.post("/units/:id/toggle", perm(P.CADASTROS_UNIDADES_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  await UnitModel.toggleActive(id);
  await broadcastUpdate(null, { type: "units_updated" });
  return c.json({ success: true });
});

// ── Services ──────────────────────────────────────────────────────────────────
admin.get("/services", ref(P.CADASTROS_SERVICOS_LER), AdminController.listServices);

admin.post("/services", perm(P.CADASTROS_SERVICOS_ESCREVER), async (c) => {
  const data = await c.req.json();
  const service = await ServiceModel.create({
    name: data.name,
    prefix: data.prefix,
    color: data.color,
    slaMinutes: data.sla_minutes || null,
    priorityCriteria: data.priority_criteria || null,
    unitId: data.unit_id || null,
    allowNormal: data.allow_normal !== undefined ? data.allow_normal : true,
  });
  await broadcastUpdate(null, { type: "services_updated" });
  return c.json(service);
});

admin.put("/services/:id", perm(P.CADASTROS_SERVICOS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  const data = await c.req.json();
  await ServiceModel.update(id, {
    name: data.name,
    prefix: data.prefix,
    color: data.color,
    slaMinutes: data.sla_minutes || null,
    priorityCriteria: data.priority_criteria || null,
    unitId: data.unit_id || null,
    allowNormal: data.allow_normal !== undefined ? data.allow_normal : true,
  });
  await broadcastUpdate(null, { type: "services_updated" });
  return c.json({ success: true });
});

admin.post("/services/:id/toggle", perm(P.CADASTROS_SERVICOS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  const updated = await ServiceModel.toggleActive(id);
  await broadcastUpdate(null, { type: "services_updated" });
  return c.json({ success: true, id, is_active: updated.isActive ? 1 : 0 });
});

admin.get("/services/:id/rooms", perm(P.CADASTROS_SERVICOS_LER), async (c) => {
  const serviceId = Number(c.req.param("id"));
  await requireInTenant("service", serviceId);
  const serviceRooms = await ServiceModel.getRooms(serviceId);
  const defaultMax = (await SettingsService.getAll()).default_max_operators;
  return c.json(serviceRooms.map((sr) => {
    const room = sr.room;
    return {
      ...room,
      is_active: room.isActive ? 1 : 0,
      unit_id: room.unitId,
      room_type: room.roomType,
      max_capacity: room.maxCapacity,
      max_operators: room.maxOperators ?? defaultMax,
      max_operators_override: room.maxOperators ?? null,
    };
  }));
});

admin.post("/services/:id/rooms", perm(P.CADASTROS_SERVICOS_ESCREVER), requireNumericId, async (c) => {
  const serviceId = Number(c.req.param("id"));
  const { room_ids } = await c.req.json();
  if (!Array.isArray(room_ids)) return c.json({ success: false, error: "room_ids deve ser uma lista" }, 400);
  await requireInTenant("service", serviceId);
  await ServiceModel.setRooms(serviceId, uniqueIds(room_ids));
  await broadcastUpdate(null, { type: "services_updated" });
  return c.json({ success: true });
});

// ── Diagrama de um fluxo (Fluxos > Visualizar) ───────────────────────────────
const DIAGRAM_ALIASES: Record<string, DiagramPeriod> = { hoje: "today", today: "today", semana: "week", week: "week", mes: "month", month: "month" };

admin.get("/workflows/:id/diagram", perm(P.CADASTROS_FLUXOS_LER), requireNumericId, async (c) => {
  const period = DIAGRAM_ALIASES[c.req.query("period") ?? "today"];
  if (!period) return c.json({ success: false, code: "VALIDATION_ERROR", error: "period deve ser today, week ou month" }, 400);
  const result = await WorkflowDiagramService.get(Number(c.req.param("id")), period);
  if (result.ok === false) return c.json({ success: false, error: result.message }, result.status);
  c.header("Cache-Control", "no-store");
  return c.json(result.body);
});

// ── Motivos de finalização por serviço ───────────────────────────────────────
const MAX_SERVICE_REASONS = 30;
const MAX_REASON_LENGTH = 100;

admin.get("/services/:id/cancel-reasons", perm(P.CADASTROS_SERVICOS_LER), requireNumericId, async (c) => {
  const serviceId = Number(c.req.param("id"));
  await requireInTenant("service", serviceId);
  const reasons = await db().serviceCancelReason.findMany({ where: { serviceId }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] });
  return c.json(reasons.map((r) => ({ id: r.id, label: r.label, is_active: r.isActive ? 1 : 0, sort_order: r.sortOrder })));
});

/** Substitui a lista de motivos do serviço (a ordem enviada vira a ordem de exibição). Motivo existente mantém o id; os que saíram são apagados. */
admin.put("/services/:id/cancel-reasons", perm(P.CADASTROS_SERVICOS_ESCREVER), requireNumericId, async (c) => {
  const serviceId = Number(c.req.param("id"));
  const body = await c.req.json().catch(() => null);
  const input = body && Array.isArray(body.reasons) ? body.reasons : null;
  if (!input) return c.json({ success: false, code: "VALIDATION_ERROR", error: "reasons deve ser uma lista" }, 400);
  if (input.length > MAX_SERVICE_REASONS) return c.json({ success: false, code: "VALIDATION_ERROR", error: `No máximo ${MAX_SERVICE_REASONS} motivos por serviço` }, 400);
  const parsed: { id: number | null; label: string }[] = [];
  const seen = new Set<string>();
  for (const r of input) {
    const label = typeof r?.label === "string" ? r.label.trim().replace(/\s+/g, " ") : "";
    if (!label || label.length > MAX_REASON_LENGTH) return c.json({ success: false, code: "VALIDATION_ERROR", error: `Cada motivo precisa ter de 1 a ${MAX_REASON_LENGTH} caracteres` }, 400);
    const key = label.toLowerCase();
    if (seen.has(key)) return c.json({ success: false, code: "VALIDATION_ERROR", error: `O motivo "${label}" está repetido` }, 400);
    seen.add(key);
    parsed.push({ id: Number.isInteger(r?.id) && r.id > 0 ? r.id : null, label });
  }
  const prisma = db();
  if (!(await prisma.service.findUnique({ where: { id: serviceId }, select: { id: true } }))) return c.json({ error: "Serviço não encontrado" }, 404);
  const saved = await prisma.$transaction(async (tx) => {
    const current = await tx.serviceCancelReason.findMany({ where: { serviceId }, select: { id: true } });
    const own = new Set(current.map((r) => r.id));
    const keep = parsed.filter((r) => r.id !== null && own.has(r.id)).map((r) => r.id as number);
    await tx.serviceCancelReason.deleteMany({ where: { serviceId, id: { notIn: keep } } });
    for (const [index, r] of parsed.entries()) {
      if (r.id !== null && own.has(r.id)) await tx.serviceCancelReason.update({ where: { id: r.id }, data: { label: r.label, sortOrder: index, isActive: true } });
      else await tx.serviceCancelReason.create({ data: { serviceId, label: r.label, sortOrder: index } });
    }
    return tx.serviceCancelReason.findMany({ where: { serviceId }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] });
  });
  return c.json(saved.map((r) => ({ id: r.id, label: r.label, is_active: 1, sort_order: r.sortOrder })));
});

admin.delete("/services/:id", perm(P.CADASTROS_SERVICOS_ESCREVER), requireNumericId, async (c) => {
  const id = Number(c.req.param("id"));
  const conflict = await deleteOrConflict(
    () => ServiceModel.delete(id),
    "O serviço tem senhas, etapas de workflow ou agendas vinculadas e não pode ser excluído. Desative-o.",
  );
  if (conflict) return conflict;
  await broadcastUpdate(null, { type: "services_updated" });
  return c.json({ success: true });
});

// ── Rooms ─────────────────────────────────────────────────────────────────────
admin.get("/rooms", ref(P.CADASTROS_SALAS_LER), AdminController.listRooms);

admin.post("/rooms", perm(P.CADASTROS_SALAS_ESCREVER), AdminController.createRoom);

admin.put("/rooms/:id", perm(P.CADASTROS_SALAS_ESCREVER), requireNumericId, AdminController.updateRoom);

admin.post("/rooms/:id/toggle", perm(P.CADASTROS_SALAS_ESCREVER), requireNumericId, AdminController.toggleRoom);

admin.delete("/rooms/:id", perm(P.CADASTROS_SALAS_ESCREVER), requireNumericId, async (c) => {
  const id = Number(c.req.param("id"));
  await RoomModel.delete(id);
  await broadcastUpdate(null, { type: "rooms_updated" });
  return c.json({ success: true });
});

admin.post("/rooms/:id/release-occupant", perm(P.CADASTROS_SALAS_LIBERAR), requireNumericId, AdminController.releaseOccupant);

// Listar serviços vinculados a uma sala
admin.get("/rooms/:id/services", perm(P.CADASTROS_SALAS_LER), requireNumericId, async (c) => {
  const roomId = Number(c.req.param("id"));
  await requireInTenant("room", roomId);
  const serviceRooms = await db().serviceRoom.findMany({
    where: { roomId },
    include: { service: true },
    orderBy: { service: { name: "asc" } },
  });
  return c.json(serviceRooms.map(sr => ({
    id: sr.service.id,
    name: sr.service.name,
    prefix: sr.service.prefix,
    color: sr.service.color,
    unit_id: sr.service.unitId,
  })));
});

// Salvar serviços vinculados a uma sala (operação atômica por sala)
admin.post("/rooms/:id/services", perm(P.CADASTROS_SALAS_ESCREVER), requireNumericId, async (c) => {
  const roomId = Number(c.req.param("id"));
  const body = await c.req.json();
  if (!Array.isArray(body?.service_ids)) return c.json({ success: false, error: "service_ids deve ser uma lista" }, 400);
  const serviceIds = uniqueIds(body.service_ids);
  // A sala do caminho e os serviços do corpo precisam ser desta empresa (as FKs do banco não distinguem empresas).
  await requireInTenant("room", roomId);
  await assertTenantRefs({ service: serviceIds });

  // Diff dos vínculos numa transação (UNIQUE (service_id, room_id) no banco: skipDuplicates cobre corrida)
  await db().$transaction(async (tx) => {
    const currentLinks = await tx.serviceRoom.findMany({ where: { roomId }, select: { serviceId: true } });
    const previousServiceIds = currentLinks.map((l) => l.serviceId);
    const toRemove = previousServiceIds.filter((sid) => !serviceIds.includes(sid));
    if (toRemove.length > 0) {
      await tx.serviceRoom.deleteMany({ where: { roomId, serviceId: { in: toRemove } } });
    }
    const toAdd = serviceIds.filter((sid) => !previousServiceIds.includes(sid));
    if (toAdd.length > 0) {
      await tx.serviceRoom.createMany({ data: toAdd.map((serviceId) => ({ serviceId, roomId })), skipDuplicates: true });
    }
  });

  await broadcastUpdate(null, { type: "services_updated" });
  return c.json({ success: true });
});

// ── Motivos de Cancelamento por Sala ─────────────────────────────────────────
admin.get("/rooms/:id/cancel-reasons", perm(P.CADASTROS_SALAS_LER), requireNumericId, async (c) => {
  const roomId = Number(c.req.param("id"));
  await requireInTenant("room", roomId);
  const reasons = await db().roomCancelReason.findMany({
    where: { roomId },
    orderBy: { sortOrder: "asc" },
  });
  return c.json(reasons.map(r => ({
    id: r.id,
    room_id: r.roomId,
    label: r.label,
    is_active: r.isActive ? 1 : 0,
    sort_order: r.sortOrder,
  })));
});

admin.post("/rooms/:id/cancel-reasons", perm(P.CADASTROS_SALAS_ESCREVER), requireNumericId, async (c) => {
  const roomId = Number(c.req.param("id"));
  const { label, sort_order } = await c.req.json();
  if (!label?.trim()) return c.json({ error: "label is required" }, 400);
  await requireInTenant("room", roomId);
  const reason = await db().roomCancelReason.create({
    data: { roomId, label: label.trim(), sortOrder: sort_order || 0 }
  });
  return c.json({ id: reason.id, label: reason.label, sort_order: reason.sortOrder });
});

admin.put("/rooms/cancel-reasons/:id", perm(P.CADASTROS_SALAS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  const { label, sort_order, is_active } = await c.req.json();
  try {
    await db().roomCancelReason.update({
      where: { id },
      data: {
        ...(label !== undefined ? { label: label.trim() } : {}),
        ...(sort_order !== undefined ? { sortOrder: sort_order } : {}),
        ...(is_active !== undefined ? { isActive: is_active === 1 || is_active === true } : {}),
      }
    });
    return c.json({ success: true });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return c.json({ error: "Motivo de cancelamento não encontrado" }, 404);
    }
    throw error;
  }
});

admin.delete("/rooms/cancel-reasons/:id", perm(P.CADASTROS_SALAS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  try {
    await db().roomCancelReason.delete({ where: { id } });
    return c.json({ success: true });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return c.json({ error: "Motivo de cancelamento não encontrado" }, 404);
    }
    throw error;
  }
});

// ── Totems ─────────────────────────────────────────────────────────────────────
admin.get("/totems", ref(P.DISPOSITIVOS_TOTENS_LER), AdminController.listTotems);

admin.get("/totems/:id", ref(P.DISPOSITIVOS_TOTENS_LER), async (c) => {
  const id = Number(c.req.param("id"));
  const totem = await TotemModel.findById(id);
  if (!totem) return c.json({ error: "Totem not found" }, 404);
  return c.json({
    ...totem,
    unit_id: totem.unitId,
    is_active: totem.isActive ? 1 : 0,
    services: totem.totemServices ? totem.totemServices.map((ts: any) => ts.serviceId) : []
  });
});

admin.post("/totems/:id/services", perm(P.DISPOSITIVOS_TOTENS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  const { service_ids } = await c.req.json();
  await requireInTenant("totem", id);
  await TotemModel.setServices(id, Array.isArray(service_ids) ? service_ids : []);
  await broadcastUpdate(null, { type: "totems_updated" });
  return c.json({ success: true });
});

admin.post("/totems", perm(P.DISPOSITIVOS_TOTENS_ESCREVER), async (c) => {
  const { unit_id, name, service_ids } = await c.req.json();
  // Valida unidade e serviços ANTES de criar o totem (nunca deixa totem órfão de serviços por referência inválida).
  await assertTenantRefs({ unit: [unit_id], service: Array.isArray(service_ids) ? service_ids : [] });
  const totem = await TotemModel.create({ unitId: unit_id, name });
  if (Array.isArray(service_ids) && service_ids.length > 0) {
    await TotemModel.setServices(totem.id, service_ids);
  }
  await broadcastUpdate(null, { type: "totems_updated" });
  return c.json(totem);
});

admin.put("/totems/:id", perm(P.DISPOSITIVOS_TOTENS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  const data = await c.req.json();
  await TotemModel.update(id, {
    unitId: data.unit_id,
    name: data.name,
  });
  await broadcastUpdate(null, { type: "totems_updated" });
  return c.json({ success: true });
});

admin.post("/totems/:id/toggle", perm(P.DISPOSITIVOS_TOTENS_ESCREVER), requireNumericId, async (c) => {
  const id = Number(c.req.param("id"));
  const totem = await TotemModel.findById(id);
  if (!totem) return c.json({ error: "Totem not found" }, 404);
  await TotemModel.update(id, { isActive: !totem.isActive });
  await broadcastUpdate(null, { type: "totems_updated" });
  return c.json({ success: true, is_active: totem.isActive ? 0 : 1 });
});

admin.delete("/totems/:id", perm(P.DISPOSITIVOS_TOTENS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  await TotemModel.delete(id);
  await broadcastUpdate(null, { type: "totems_updated" });
  return c.json({ success: true });
});


// ── Ticket History & Search ──────────────────────────────────────────────────
admin.get("/tickets", perm(P.ACOMPANHAMENTO_HISTORICO_LER), AdminController.getTickets);
admin.get("/tickets/:id/timeline", perm(P.ACOMPANHAMENTO_HISTORICO_LER), AdminController.getTicketTimeline);
// Movimentação de etapa pelo admin (fora da allowlist => admin obrigatório)
admin.get("/tickets/active", perm(P.ACOMPANHAMENTO_FLUXO_LER), AdminTicketFlowController.listActive);
admin.post("/tickets/:id/move", perm(P.ACOMPANHAMENTO_FLUXO_MOVER), bodyLimit({
  maxSize: 2 * 1024,
  onError: (c) => c.json({ error: "Corpo da requisição grande demais", code: "BODY_TOO_LARGE" }, 413),
}), AdminTicketFlowController.move);


// ── Priority Types ───────────────────────────────────────────────────────────
admin.get("/priority-types", ref(P.CADASTROS_PRIORIDADES_LER), async (c) => {
  const types = await db().priorityType.findMany({ orderBy: { displayOrder: "asc" } });
  return c.json(types.map(t => ({
    ...t,
    is_active: t.isActive ? 1 : 0,
    display_order: t.displayOrder,
    priority_level: t.priorityLevel,
    icon: t.icon ?? null,
  })));
});

/** Nível na fila (1 a 99; o 0 é o atendimento normal) e ícone Lucide (letras minúsculas, números e hífen). Ausente = não muda. */
export const LUCIDE_ICON_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export function parsePriorityExtras(data: Record<string, unknown>): { ok: true; level?: number; icon?: string | null } | { ok: false; error: string } {
  const out: { level?: number; icon?: string | null } = {};
  if (data.priority_level !== undefined) {
    const n = Number(data.priority_level);
    if (!Number.isInteger(n) || n < 1 || n > 99) return { ok: false, error: "O nível deve ser um número inteiro de 1 a 99 (0 é o atendimento normal)" };
    out.level = n;
  }
  if (data.icon !== undefined) {
    if (data.icon === null || data.icon === "") out.icon = null;
    else if (typeof data.icon === "string" && data.icon.length <= 60 && LUCIDE_ICON_RE.test(data.icon)) out.icon = data.icon;
    else return { ok: false, error: "Ícone inválido" };
  }
  return { ok: true, ...out };
}

const SCHEDULED_CODE_TAKEN = { error: `O código "${SCHEDULED_PRIORITY_CODE}" é reservado ao tipo Agendado do sistema`, code: "PRIORITY_CODE_RESERVED" };
const nonEmptyString = (v: unknown) => typeof v === "string" && v.trim().length > 0;

admin.post("/priority-types", perm(P.CADASTROS_PRIORIDADES_ESCREVER), async (c) => {
  const data = await c.req.json().catch(() => null);
  if (!data || typeof data !== "object" || !nonEmptyString(data.name) || !nonEmptyString(data.code)) {
    return c.json({ error: "name e code são obrigatórios" }, 400);
  }
  if (data.code === SCHEDULED_PRIORITY_CODE && (await db().priorityType.findUnique({ where: { empresaOperadoraId_code: { empresaOperadoraId: currentEmpresaId(), code: data.code } }, select: { id: true } }))) {
    return c.json(SCHEDULED_CODE_TAKEN, 409);
  }
  const extras = parsePriorityExtras(data);
  if (extras.ok === false) return c.json({ error: extras.error, code: "VALIDATION_ERROR" }, 400);
  const type = await db().priorityType.create({
    data: {
      name: data.name,
      description: data.description ?? "",
      emoji: data.emoji ?? "",
      code: data.code,
      displayOrder: data.display_order || 0,
      ...(extras.level !== undefined ? { priorityLevel: extras.level } : {}),
      ...(extras.icon !== undefined ? { icon: extras.icon } : {}),
      isActive: data.is_active !== undefined ? Boolean(data.is_active) : true,
    },
  });
  await broadcastUpdate(null, { type: "priorities_updated" });
  return c.json(type);
});

// Tipo do sistema "Agendado" (senha do check-in da Captação): não pode ser excluído, desativado nem ter o code trocado.
const SCHEDULED_PROTECTED = { error: `O tipo de prioridade "${SCHEDULED_PRIORITY_CODE}" (Agendado) é do sistema e não pode ser excluído, desativado ou ter o código alterado`, code: "PRIORITY_TYPE_PROTECTED" };
const isScheduledType = async (id: number) =>
  (await db().priorityType.findUnique({ where: { id }, select: { code: true } }))?.code === SCHEDULED_PRIORITY_CODE;

admin.put("/priority-types/:id", perm(P.CADASTROS_PRIORIDADES_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  const data = await c.req.json();
  const isScheduled = await isScheduledType(id);
  if (data.code !== SCHEDULED_PRIORITY_CODE && isScheduled) return c.json(SCHEDULED_PROTECTED, 409);
  if (data.code === SCHEDULED_PRIORITY_CODE && !isScheduled) return c.json(SCHEDULED_CODE_TAKEN, 409);
  const extras = parsePriorityExtras(data);
  if (extras.ok === false) return c.json({ error: extras.error, code: "VALIDATION_ERROR" }, 400);
  await db().priorityType.update({
    where: { id },
    data: {
      name: data.name,
      description: data.description,
      emoji: data.emoji,
      code: data.code,
      displayOrder: data.display_order || 0,
      ...(extras.level !== undefined ? { priorityLevel: extras.level } : {}),
      ...(extras.icon !== undefined ? { icon: extras.icon } : {}),
    },
  });
  await broadcastUpdate(null, { type: "priorities_updated" });
  return c.json({ success: true });
});

admin.delete("/priority-types/:id", perm(P.CADASTROS_PRIORIDADES_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  if (await isScheduledType(id)) return c.json(SCHEDULED_PROTECTED, 409);
  const conflict = await deleteOrConflict(
    () => db().priorityType.delete({ where: { id } }),
    "Há senhas com este tipo de prioridade e ele não pode ser excluído. Desative-o.",
  );
  if (conflict) return conflict;
  await broadcastUpdate(null, { type: "priorities_updated" });
  return c.json({ success: true });
});

admin.post("/priority-types/:id/toggle", perm(P.CADASTROS_PRIORIDADES_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  const current = await db().priorityType.findUnique({ where: { id }, select: { isActive: true, code: true } });
  if (!current) return c.json({ error: "Priority not found" }, 404);
  if (current.code === SCHEDULED_PRIORITY_CODE && current.isActive) return c.json(SCHEDULED_PROTECTED, 409);
  await db().priorityType.update({ where: { id }, data: { isActive: !current.isActive } });
  await broadcastUpdate(null, { type: "priorities_updated" });
  return c.json({ success: true });
});

// ── Display Panels ───────────────────────────────────────────────────────────
admin.get("/display-panels", ref(P.DISPOSITIVOS_PAINEIS_LER), async (c) => {
  const panels = await db().displaySettings.findMany({
    orderBy: { createdAt: "desc" },
    include: {
      service: true,
      panelServices: { include: { service: true } },
      panelRooms: { include: { room: true } }
    },
  });

  const result = await Promise.all(panels.map(async (panel) => {
    const output: any = {
      ...panel,
      service_name: panel.service?.name,
      prefix: panel.service?.prefix,
      color: panel.service?.color,
      priority_criteria: panel.service?.priorityCriteria,
      media_type: panel.mediaType,
      media_url: panel.mediaUrl,
      video_playlist: (panel as any).videoPlaylist ? JSON.parse((panel as any).videoPlaylist) : [],
      youtube_loop: (panel as any).youtubeLoop !== undefined ? (panel as any).youtubeLoop : true,
      play_media_audio: panel.playMediaAudio,
      is_active: panel.isActive ? 1 : 0,
      unit_id: panel.unitId,
      service_ids: panel.panelServices.map(ps => ps.serviceId),
      room_ids: panel.panelRooms.map(pr => pr.roomId),
      services: panel.panelServices.map(ps => ({ id: ps.serviceId, name: ps.service.name })),
      rooms: panel.panelRooms.map(pr => ({ id: pr.roomId, name: pr.room.name }))
    };

    if (panel.service?.priorityCriteria) {
      const codes = panel.service.priorityCriteria.split(",").filter(c => c.trim());
      if (codes.length) {
        output.inherited_priorities = await db().priorityType.findMany({
          where: { code: { in: codes }, isActive: true },
          orderBy: { displayOrder: "asc" },
          select: { code: true, name: true, description: true, emoji: true, icon: true },
        });
      }
    }
    return output;
  }));

  return c.json(result);
});


/** Painel precisa de ao menos um serviço ou sala, ou de uma unidade (= todos os serviços dela); ids devem ser inteiros positivos. */
function parsePanelLinks(data: any): { serviceIds: number[]; roomIds: number[]; unitId: number | null } | null {
  const clean = (v: unknown) =>
    Array.isArray(v) ? [...new Set(v.map(Number))].filter((n) => Number.isInteger(n) && n > 0) : [];
  const serviceIds = clean(data.service_ids);
  const roomIds = clean(data.room_ids);
  const legacy = Number(data.service_id);
  const unit = Number(data.unit_id);
  const unitId = Number.isInteger(unit) && unit > 0 ? unit : null;
  if (serviceIds.length === 0 && roomIds.length === 0 && !(Number.isInteger(legacy) && legacy > 0) && unitId === null) return null;
  return { serviceIds, roomIds, unitId };
}

admin.post("/display-panels", perm(P.DISPOSITIVOS_PAINEIS_ESCREVER), async (c) => {
  const data = await c.req.json();
  const prisma = db();
  const links = parsePanelLinks(data);
  if (!links) return c.json({ error: "Informe ao menos um serviço ou uma sala para o painel" }, 400);
  if (data.media_type && !(MEDIA_TYPES as readonly string[]).includes(data.media_type)) {
    return c.json({ error: `Tipo de mídia inválido. Use: ${MEDIA_TYPES.join(", ")}`, code: "INVALID_MEDIA_TYPE" }, 400);
  }
  await assertTenantRefs({ service: [data.service_id || null, ...links.serviceIds], unit: [links.unitId], room: links.roomIds });

  const panel = await prisma.$transaction(async (tx) => {
  const panel = await tx.displaySettings.create({
    data: {
      name: data.name,
      serviceId: data.service_id || null,
      unitId: links.unitId,
      mediaType: data.media_type || "youtube",
      mediaUrl: data.media_url || "",
      ...({
        videoPlaylist: data.video_playlist ? JSON.stringify(data.video_playlist) : null,
        youtubeLoop: data.youtube_loop !== undefined ? data.youtube_loop : true,
      } as any),
      playMediaAudio: data.play_media_audio === true,
    },
  });

  await tx.displayPanelService.createMany({
    data: links.serviceIds.map((serviceId) => ({ panelId: panel.id, serviceId })),
  });
  await tx.displayPanelRoom.createMany({
    data: links.roomIds.map((roomId) => ({ panelId: panel.id, roomId })),
  });
  return panel;
  });

  await broadcastUpdate(null, { type: "display_panels_updated" });
  return c.json({ id: panel.id, success: true });
});

admin.put("/display-panels/:id", perm(P.DISPOSITIVOS_PAINEIS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "Painel inválido" }, 400);
  const data = await c.req.json();
  const prisma = db();
  const links = parsePanelLinks(data);
  if (!links) return c.json({ error: "Informe ao menos um serviço ou uma sala para o painel" }, 400);
  if (data.media_type && !(MEDIA_TYPES as readonly string[]).includes(data.media_type)) {
    return c.json({ error: `Tipo de mídia inválido. Use: ${MEDIA_TYPES.join(", ")}`, code: "INVALID_MEDIA_TYPE" }, 400);
  }
  await assertTenantRefs({ service: [data.service_id || null, ...links.serviceIds], unit: [links.unitId], room: links.roomIds });

  await prisma.$transaction(async (tx) => {
  await tx.displaySettings.update({
    where: { id },
    data: {
      name: data.name,
      serviceId: data.service_id || null,
      unitId: links.unitId,
      mediaType: data.media_type || "youtube",
      mediaUrl: data.media_url || "",
      ...({
        videoPlaylist: data.video_playlist ? JSON.stringify(data.video_playlist) : null,
        youtubeLoop: data.youtube_loop !== undefined ? data.youtube_loop : true,
      } as any),
      playMediaAudio: data.play_media_audio === true,
    },
  });

  // Vínculos trocados na mesma transação: nunca há janela com painel sem alocação
  await tx.displayPanelService.deleteMany({ where: { panelId: id } });
  await tx.displayPanelService.createMany({
    data: links.serviceIds.map((serviceId) => ({ panelId: id, serviceId })),
  });
  await tx.displayPanelRoom.deleteMany({ where: { panelId: id } });
  await tx.displayPanelRoom.createMany({
    data: links.roomIds.map((roomId) => ({ panelId: id, roomId })),
  });
  });

  await broadcastUpdate(null, { type: "display_panels_updated" });
  return c.json({ success: true });
});

admin.post("/display-panels/:id/toggle", perm(P.DISPOSITIVOS_PAINEIS_ESCREVER), requireNumericId, async (c) => {
  const id = Number(c.req.param("id"));
  const panel = await db().displaySettings.findUnique({ where: { id }, select: { isActive: true } });
  if (!panel) return c.json({ error: "Painel não encontrado" }, 404);
  await db().displaySettings.update({ where: { id }, data: { isActive: !panel.isActive } });
  await broadcastUpdate(null, { type: "display_panels_updated" });
  return c.json({ success: true, is_active: panel.isActive ? 0 : 1 });
});

admin.delete("/display-panels/:id", perm(P.DISPOSITIVOS_PAINEIS_ESCREVER), async (c) => {
  const id = Number(c.req.param("id"));
  await db().displaySettings.delete({ where: { id } });
  await broadcastUpdate(null, { type: "display_panels_updated" });
  return c.json({ success: true });
});

/**
 * Vídeos locais: cada painel grava em `videos/Painel_<id>/`. Só enxerga/apaga a pasta de um painel DESTA empresa (as pastas de painéis de
 * outras empresas e os arquivos soltos legados não aparecem nem são apagáveis por aqui). O namespace por empresa do servidor estático
 * (/videos/*, público) é da fatia 6.
 */
const PANEL_FOLDER_RE = /^Painel_(\d+)$/;
const VIDEO_FILE_RE = /\.(mp4|webm|ogg|mov)$/i;

admin.get("/display-panels/videos/list", perm(P.DISPOSITIVOS_PAINEIS_LER), async (c) => {
  const videosDir = path.join(process.cwd(), "videos");
  const videoFiles: { url: string, name: string }[] = [];

  if (fs.existsSync(videosDir)) {
    const ownPanels = new Set((await db().displaySettings.findMany({ select: { id: true } })).map((p) => p.id));
    for (const folder of fs.readdirSync(videosDir)) {
      const match = PANEL_FOLDER_RE.exec(folder);
      if (!match || !ownPanels.has(Number(match[1]))) continue;
      const folderPath = path.join(videosDir, folder);
      if (!fs.statSync(folderPath).isDirectory()) continue;
      for (const file of fs.readdirSync(folderPath)) {
        if (VIDEO_FILE_RE.test(file)) videoFiles.push({ url: `/videos/${folder}/${file}`, name: `${folder} - ${file}` });
      }
    }
  }
  return c.json(videoFiles);
});

// DELETE: Apagar um vídeo da galeria (seguro contra path traversal; só de painel da própria empresa)
admin.delete("/display-panels/videos/delete", perm(P.DISPOSITIVOS_PAINEIS_ESCREVER), async (c) => {
  try {
    const { path: videoPath } = await c.req.json() as { path: string };

    // Validação de segurança: aceita apenas /videos/Painel_<id>/<arquivo> (sem ..)
    const match = typeof videoPath === "string" ? /^\/videos\/Painel_(\d+)\/[^/]+$/.exec(videoPath) : null;
    if (!match || videoPath.includes("..")) {
      return c.json({ error: "Caminho de vídeo inválido ou não permitido." }, 400);
    }
    // Painel de outra empresa = inexistente (sem revelar que o arquivo existe)
    if (!(await db().displaySettings.findUnique({ where: { id: Number(match[1]) }, select: { id: true } }))) {
      return c.json({ error: "Arquivo não encontrado." }, 404);
    }

    const absolutePath = path.join(process.cwd(), videoPath);
    const videosBase = path.join(process.cwd(), "videos");

    // Double-check: o path resolvido deve estar dentro da pasta videos/
    if (!absolutePath.startsWith(videosBase)) {
      return c.json({ error: "Acesso negado." }, 403);
    }

    if (!fs.existsSync(absolutePath)) {
      return c.json({ error: "Arquivo não encontrado." }, 404);
    }

    fs.unlinkSync(absolutePath);
    await broadcastUpdate(null, { type: "display_panels_updated" });
    return c.json({ success: true });
  } catch (err: any) {
    console.error("[DELETE video] Error:", err.message);
    return c.json({ error: "Erro ao apagar o vídeo." }, 500);
  }
});

admin.post("/display-panels/:id/upload-video", perm(P.DISPOSITIVOS_PAINEIS_ESCREVER), bodyLimit({
  maxSize: 500 * 1024 * 1024,
  onError: (c) => {
    return c.json({ error: "Video file is too large" }, 413);
  }
}), async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.parseBody();
  const file = body["video"] as File | undefined;
  
  if (!file || typeof file === "string") {
    return c.json({ error: "No video file provided" }, 400);
  }
  
  const panel = await db().displaySettings.findUnique({ where: { id } });
  if (!panel) return c.json({ error: "Panel not found" }, 404);

  // Cria a pasta para o painel
  const panelFolderName = `Painel_${id}`;
  const videosDir = path.join(process.cwd(), "videos", panelFolderName);
  
  if (!fs.existsSync(videosDir)) {
    fs.mkdirSync(videosDir, { recursive: true });
  }

  // Nome único para o arquivo
  const filename = `${Date.now()}_${file.name.replace(/[^a-zA-Z0-9.-]/g, "_")}`;
  const filePath = path.join(videosDir, filename);

  const arrayBuffer = await file.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  fs.writeFileSync(filePath, buffer);

  const mediaUrl = `/videos/${panelFolderName}/${filename}`;

  await db().displaySettings.update({
    where: { id },
    data: { mediaUrl, mediaType: "video" }
  });

  await broadcastUpdate(null, { type: "display_panels_updated" });

  return c.json({ success: true, mediaUrl });
});

export default admin;
