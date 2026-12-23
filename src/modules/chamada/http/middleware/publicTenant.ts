/**
 * Rotas PÚBLICAS da Chamada (sem login: totem, painel, acompanhamento da senha) não têm usuário de onde tirar a empresa: o tenant vem do
 * RECURSO identificado na requisição (totem, painel, senha, serviço, unidade). As URLs não mudam; o id do recurso resolve a empresa.
 *
 * Fluxo: resolve a empresa de cada identificador por uma busca MÍNIMA via dbUnscoped (único uso fora da identidade, na allowlist do
 * teste de arquitetura), confirma que a empresa está ativa e executa o resto da cadeia em runWithTenant(empresa). Depois disso
 * tudo é `db()` escopado, como numa rota autenticada. O gate de cobrança (superfície `publico`) é consultado antes: 402 quando bloqueada.
 *  - nenhum identificador resolvível, ou recurso inexistente/de empresa inativa => 404 (sem distinguir os casos);
 *  - identificadores de empresas DIFERENTES na mesma requisição (ex.: totem de B com serviço de A) => 422.
 */
import type { Context, Next } from "hono";
import { dbUnscoped } from "../../../../platform/db/prisma.ts";
import { runWithTenant } from "../../../../platform/tenant/tenantContext.ts";
import { resolveActiveEmpresaBySlug } from "../../../../platform/tenant/empresaResolver.ts";
import { parseId } from "../../../../platform/http/params.ts";
import { publicAccessBlock } from "../../../../platform/billing/billingResponse.ts";
import type { AnonymousEmpresaResolution } from "../../infra/realtime/websocket.ts";

export type ResourceKind = "ticket" | "totem" | "panel" | "service" | "unit";
export interface ResourceRef {
  readonly kind: ResourceKind;
  readonly id: number;
}

export const RESOURCE_NOT_FOUND = { error: "Recurso não encontrado", code: "NOT_FOUND" } as const;
export const TENANT_MISMATCH = { error: "Os recursos informados pertencem a empresas diferentes", code: "TENANT_MISMATCH" } as const;

/** Empresa dona do recurso, ou null se não existe / a empresa está inativa. Só lê empresaOperadoraId e isActive. */
export async function resolveEmpresaOf(ref: ResourceRef): Promise<number | null> {
  const prisma = dbUnscoped();
  const where = { id: ref.id };
  const select = { empresaOperadoraId: true, empresaOperadora: { select: { isActive: true } } } as const;
  const row =
    ref.kind === "ticket" ? await prisma.ticket.findUnique({ where, select })
    : ref.kind === "totem" ? await prisma.totem.findUnique({ where, select })
    : ref.kind === "panel" ? await prisma.displaySettings.findUnique({ where, select })
    : ref.kind === "service" ? await prisma.service.findUnique({ where, select })
    : await prisma.unit.findUnique({ where, select });
  return row && row.empresaOperadora.isActive ? row.empresaOperadoraId : null;
}

/** Empresa ATIVA pelo slug (identificador público e estável da empresa), ou null. */
export const resolveEmpresaBySlug = resolveActiveEmpresaBySlug;

export type Identify = (c: Context) => Promise<readonly ResourceRef[] | Response>;

/**
 * Middleware: identifica os recursos da requisição, resolve a empresa (todos precisam concordar) e roda o resto em runWithTenant.
 * `identify` pode devolver uma Response própria (ex.: 400 de corpo inválido) para encerrar antes.
 */
export function tenantFromResources(identify: Identify) {
  return async (c: Context, next: Next) => {
    const refs = await identify(c);
    if (refs instanceof Response) return refs;
    if (refs.length === 0) return c.json(RESOURCE_NOT_FOUND, 404);

    const empresas = new Set<number>();
    for (const ref of refs) {
      const empresaId = await resolveEmpresaOf(ref);
      if (empresaId === null) return c.json(RESOURCE_NOT_FOUND, 404);
      empresas.add(empresaId);
    }
    if (empresas.size > 1) return c.json(TENANT_MISMATCH, 422);
    const empresaId = [...empresas][0];
    const blocked = await publicAccessBlock(c, empresaId);
    if (blocked) return blocked;
    return runWithTenant(empresaId, () => next());
  };
}

/** Inteiro positivo (número ou string só de dígitos, até 9 dígitos) ou null: mesma regra do corpo do POST público de senha. */
export function positiveInt(v: unknown): number | null {
  const n = typeof v === "string" && /^\d{1,9}$/.test(v.trim()) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

const refsOf = (kind: ResourceKind, ...values: unknown[]): ResourceRef[] =>
  values.flatMap((v) => {
    const id = positiveInt(v);
    return id === null ? [] : [{ kind, id }];
  });

/** POST /api/tickets: totem_id, service_id e unit_id do corpo (os informados e válidos). Corpo ilegível => 400. */
export const identifyTicketBody: Identify = async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Corpo inválido" }, 400);
  const b = body as Record<string, unknown>;
  return [...refsOf("totem", b.totem_id), ...refsOf("service", b.service_id), ...refsOf("unit", b.unit_id)];
};

/** GET /api/tickets/:id (acompanhamento da senha). Id malformado => 400 (contrato anterior); id inexistente => 404 no resolver. */
export const identifyTicketParam: Identify = async (c) => {
  const id = parseId(c.req.param("id"));
  return id === null ? c.json({ error: "Parâmetro id inválido" }, 400) : [{ kind: "ticket", id }];
};

/** GET /api/display/:panelId (painel de chamadas). */
export const identifyPanelParam: Identify = async (c) => {
  const id = parseId(c.req.param("panelId"));
  return id === null ? [] : [{ kind: "panel", id }];
};

/** GET /api/services no escopo público do totem: há ?totem_id= ou ?unit_id= na requisição. */
export const isTotemServicesQuery = (c: Context) => c.req.query("totem_id") !== undefined || c.req.query("unit_id") !== undefined;

/** GET /api/services com ?totem_id= e/ou ?unit_id= (tela pública do totem). Sem nenhum => [] (o chamador decide o fallback). */
export const identifyServicesQuery: Identify = async (c) => [...refsOf("totem", c.req.query("totem_id")), ...refsOf("unit", c.req.query("unit_id"))];

/** GET /api/display/panels?empresa=<slug>: lista de painéis para o APK escolher; a empresa vem do slug (não há outro identificador). */
export async function tenantFromEmpresaSlug(c: Context, next: Next) {
  const slug = (c.req.query("empresa") ?? "").trim().toLowerCase();
  const empresaId = await resolveEmpresaBySlug(slug);
  if (empresaId === null) return c.json(RESOURCE_NOT_FOUND, 404);
  const blocked = await publicAccessBlock(c, empresaId);
  if (blocked) return blocked;
  return runWithTenant(empresaId, () => next());
}

/**
 * Handshake do WebSocket SEM login (painel/totem/acompanhamento): a empresa vem de identificadores na query
 * (`panelId`, `totemId`, `ticketId`, `unitId` ou `empresa`=slug). Todos os informados precisam resolver e concordar.
 * Valor malformado de um identificador informado => not_found (não é ignorado: evita "burlar" o par com lixo).
 */
export async function resolveEmpresaFromWsQuery(query: URLSearchParams): Promise<AnonymousEmpresaResolution> {
  const kinds = [["panelId", "panel"], ["totemId", "totem"], ["ticketId", "ticket"], ["unitId", "unit"]] as const;
  const empresas = new Set<number>();
  let informed = 0;

  for (const [param, kind] of kinds) {
    const raw = query.get(param);
    if (raw === null) continue;
    informed++;
    const id = positiveInt(raw);
    const empresaId = id === null ? null : await resolveEmpresaOf({ kind, id });
    if (empresaId === null) return { kind: "not_found" };
    empresas.add(empresaId);
  }
  const slug = query.get("empresa");
  if (slug !== null) {
    informed++;
    const empresaId = await resolveEmpresaBySlug(slug.trim().toLowerCase());
    if (empresaId === null) return { kind: "not_found" };
    empresas.add(empresaId);
  }

  if (informed === 0) return { kind: "missing" };
  return empresas.size === 1 ? { kind: "ok", empresaId: [...empresas][0] } : { kind: "mismatch" };
}
