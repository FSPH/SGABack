/**
 * Regras de isolamento por empresa, PURAS (sem I/O): classificação de TODOS os models do schema e `scopeArgs`, que reescreve os
 * argumentos de uma operação do Prisma para só enxergar/gravar a empresa do contexto.
 *  - direct: o model tem `empresaOperadoraId` (filtro/grava direto);
 *  - via: sem coluna própria; herda a empresa de um pai OBRIGATÓRIO (filtro por relação; a LEITURA é filtrada aqui). ATENÇÃO: a escrita NÃO é protegida por FK composta: só user_roles
 *    (user+empresa, role+empresa) e tickets.priority_type têm FK composta com a empresa. Nas demais tabelas o id de relação vindo do
 *    corpo/rota é validado NA APLICAÇÃO (assertTenantRefs/requireInTenant na Chamada; checagens equivalentes na Captação) —
 *    o banco aceitaria um id de outra empresa (FK simples). architecture.test.ts (refs de tenant) tenta travar a omissão;
 *  - global: não pertence a tenant (catálogo, a própria empresa, ações de auditoria) — nunca filtrado.
 * Model novo no schema sem classificação aqui falha em tenantScope.test.ts (dmmf). SCOPED_MODELS = onde a extensão já atua;
 * cresce a cada fatia (Chamada na 4, Captação na 5).
 */
import { Prisma } from "@prisma/client";

export type TenantScopeEntry =
  | { kind: "direct" }
  | { kind: "via"; relation: string; parent: string }
  | { kind: "global"; reason: string };

const direct: TenantScopeEntry = { kind: "direct" };
const via = (relation: string, parent: string): TenantScopeEntry => ({ kind: "via", relation, parent });
const globalScope = (reason: string): TenantScopeEntry => ({ kind: "global", reason });

export const TENANT_SCOPE: Readonly<Record<string, TenantScopeEntry>> = {
  // Chamada
  Unit: direct,
  Totem: direct,
  Service: direct,
  Room: direct,
  Ticket: direct,
  TicketEvent: direct,
  Workflow: direct,
  DisplaySettings: direct,
  PriorityType: direct,
  SystemSetting: direct,
  OperatorDirectory: direct,
  RoomOccupancy: via("room", "Room"),
  ServiceCancelReason: via("service", "Service"),
  RoomCancelReason: via("room", "Room"),
  WorkflowStep: via("workflow", "Workflow"),
  WorkflowStepRoom: via("workflowStep", "WorkflowStep"),
  DisplayPanelService: via("panel", "DisplaySettings"),
  DisplayPanelRoom: via("panel", "DisplaySettings"),
  ServiceRoom: via("service", "Service"),
  TotemService: via("totem", "Totem"),
  // Captação
  CaptacaoAgenda: direct,
  CaptacaoCampanha: direct,
  CaptacaoTipoAcao: direct,
  CaptacaoParceiro: direct,
  CaptacaoAgendamento: direct,
  CaptacaoGlobalConsentVersion: direct,
  CaptacaoGlobalConsentHead: direct,
  CaptacaoAuditLog: direct,
  CaptacaoEmailOutbox: direct,
  CaptacaoEmailQuota: direct,
  CaptacaoDoador: direct,
  CaptacaoDoadorCodigo: direct,
  CaptacaoPaginaAgendamento: direct,
  CaptacaoNotificacaoConfig: direct,
  CaptacaoNotificacaoDestinatario: direct,
  CaptacaoNotificacaoOutbox: direct,
  CaptacaoNotificacaoWhatsappConfig: direct,
  CaptacaoNotificacaoWhatsappDestinatario: direct,
  CaptacaoNotificacaoWhatsappOutbox: direct,
  CaptacaoConvocacaoAutoConfig: direct,
  CaptacaoAgendaRegra: via("agenda", "CaptacaoAgenda"),
  CaptacaoBloqueio: via("agenda", "CaptacaoAgenda"),
  CaptacaoCampanhaMeta: via("campanha", "CaptacaoCampanha"),
  CaptacaoCampanhaMetaOpcao: via("parent", "CaptacaoCampanhaMeta"),
  CaptacaoCampanhaSituacao: via("campanha", "CaptacaoCampanha"),
  CaptacaoAgendamentoMeta: via("agendamento", "CaptacaoAgendamento"),
  CaptacaoCampanhaMetaContagem: via("campanha", "CaptacaoCampanha"),
  CaptacaoQuestionario: via("agenda", "CaptacaoAgenda"),
  CaptacaoPergunta: via("questionario", "CaptacaoQuestionario"),
  CaptacaoOpcao: via("pergunta", "CaptacaoPergunta"),
  CaptacaoRegraInelegibilidade: via("questionario", "CaptacaoQuestionario"),
  CaptacaoConsentVersion: via("agenda", "CaptacaoAgenda"),
  CaptacaoResposta: via("agendamento", "CaptacaoAgendamento"),
  CaptacaoAuditAction: globalScope("catálogo de ações de auditoria (sem dado de empresa)"),
  HemovidaAjusteTelefone: direct,
  HemovidaContato: direct,
  HemovidaConvocacao: direct,
  HemovidaConvocacaoEnvio: direct,
  HemovidaConvocacaoConversa: direct,
  HemovidaBloqueioContato: globalScope("bloqueio de WhatsApp por telefone vale para todas as empresas (quem pediu para parar não recebe de nenhuma)"),
  HemovidaWhatsappInbox: globalScope("dedupe das mensagens recebidas pelo webhook da Evolution (sem empresa; só o hash da mensagem)"),
  HemovidaEstoqueParam: direct,
  HemovidaMensagemTemplate: direct,
  HemovidaDoadorEspelho: globalScope("espelho da base de doadores do hemocentro, compartilhada entre as empresas (ajustes/contatos por empresa ficam em tabelas próprias)"),
  HemovidaDoadorSyncEstado: globalScope("estado único (id = 1) do sync do espelho global de doadores"),
  HemovidaDoadorSyncExecucao: globalScope("log das rodadas do sync do espelho global de doadores (empresa solicitante opcional e explícita)"),
  // Identidade (acesso de login/refresh é por dbUnscoped; dentro de uma empresa vale o filtro)
  User: direct,
  Role: direct,
  UserRole: direct,
  AuthAuditLog: direct,
  UserPermissionOverride: via("user", "User"),
  RefreshToken: via("user", "User"),
  RolePermission: via("role", "Role"),
  EmpresaOperadora: globalScope("é o próprio tenant; gerida só pela plataforma (super-admin)"),
  Permission: globalScope("catálogo global de permissões"),
  // Cobrança (plataforma): tabelas globais; a empresa é `empresaId` EXPLÍCITO nos repositórios (dbUnscoped em modules/cobranca/infra), nunca injetada pela extensão.
  BillingModule: globalScope("catálogo comercial de módulos, igual para todas as empresas (gerido só pelo super-admin)"),
  BillingModulePrice: globalScope("preço versionado do catálogo global de módulos (gerido só pelo super-admin)"),
  BillingRegua: globalScope("régua de inadimplência global + override por empresa (empresaId explícito; gerida pela plataforma)"),
  BillingConta: globalScope("conta de cobrança 1:1 da empresa, gerida pela plataforma/Stripe (empresaId explícito, dbUnscoped em cobranca/infra)"),
  BillingSubscription: globalScope("assinatura Stripe da conta de cobrança (acesso só pela infra da cobrança, por contaId)"),
  BillingSubscriptionItem: globalScope("item da assinatura (módulo + versão de preço; acesso só pela infra da cobrança, por assinatura)"),
  BillingInvoice: globalScope("fatura Stripe da conta de cobrança (acesso só pela infra da cobrança, por contaId)"),
  BillingStripeEvent: globalScope("inbox global dos webhooks do Stripe (sem empresa; idempotência por stripe_event_id)"),
  BillingStateHistory: globalScope("histórico de estado de acesso da conta de cobrança (acesso só pela infra da cobrança, por contaId)"),
  BillingAuditLog: globalScope("auditoria administrativa da cobrança (empresaId opcional e explícito; ações globais não têm empresa)"),
};

/** Models da Chamada (fatia 4): a extensão do Prisma injeta/valida a empresa neles (e lança sem contexto de tenant). */
export const CHAMADA_SCOPED_MODELS: readonly string[] = [
  "Unit", "Totem", "Service", "Room", "Ticket", "TicketEvent", "Workflow", "DisplaySettings", "PriorityType", "SystemSetting",
  "OperatorDirectory", "RoomOccupancy", "ServiceCancelReason", "RoomCancelReason", "WorkflowStep", "WorkflowStepRoom",
  "DisplayPanelService", "DisplayPanelRoom", "ServiceRoom", "TotemService",
];

/**
 * Models da Captação (fatia 5): modelos `Captacao*` não-globais + modelos `Hemovida*` (captação de doadores).
 * Derivado de TENANT_SCOPE para que model novo classificado como direct|via entre automaticamente no escopo.
 */
export const CAPTACAO_SCOPED_MODELS: readonly string[] = Object.entries(TENANT_SCOPE)
  .filter(([name, entry]) => (name.startsWith("Captacao") || name.startsWith("Hemovida")) && entry.kind !== "global")
  .map(([name]) => name);

/**
 * Models em que a extensão do Prisma já injeta/valida a empresa. Cresce a cada fatia: Chamada (4), Captação (5) e identidade
 * (que acessa por dbUnscoped com empresa explícita) entra quando o módulo for escopado.
 */
export const SCOPED_MODELS: ReadonlySet<string> = new Set<string>([...CHAMADA_SCOPED_MODELS, ...CAPTACAO_SCOPED_MODELS]);

/** Violação de isolamento (tentativa de gravar/ler outra empresa ou forma de operação não suportada): nunca é ignorada. */
export class TenantScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantScopeError";
  }
}

const MAX_DEPTH = 8;

/** Filtro de empresa do model (direct: coluna; via: relação do pai, recursivo). null para global. */
export function tenantFilter(model: string, empresaId: number, depth = 0): Record<string, unknown> | null {
  const entry = TENANT_SCOPE[model];
  if (!entry) throw new TenantScopeError(`Model sem classificação de tenant: ${model}`);
  if (depth > MAX_DEPTH) throw new TenantScopeError(`Cadeia de escopo muito profunda em ${model}`);
  if (entry.kind === "global") return null;
  if (entry.kind === "direct") return { empresaOperadoraId: empresaId };
  const parent = tenantFilter(entry.parent, empresaId, depth + 1);
  return { [entry.relation]: parent };
}

let relationFieldsCache: Map<string, ReadonlySet<string>> | null = null;

/**
 * Relações DONO da FK: usá-las no dado de criação força a forma "checked" (sem escalares de FK). O dmmf de runtime não traz
 * `relationFromFields`; no schema toda FK simples é `<relação>Id` (service/serviceId, unit/unitId, empresaOperadora/empresaOperadoraId...),
 * então "dono" = existe o escalar `<relação>Id`. Relações inversas (listas como `steps`, `tickets`) convivem com os escalares na forma
 * "unchecked" (nested create permitido).
 */
function owningRelationFields(model: string): ReadonlySet<string> {
  if (!relationFieldsCache) {
    relationFieldsCache = new Map(
      Prisma.dmmf.datamodel.models.map((m) => {
        const scalars = new Set(m.fields.filter((f) => f.kind !== "object").map((f) => f.name));
        return [m.name, new Set(m.fields.filter((f) => f.kind === "object" && scalars.has(`${f.name}Id`)).map((f) => f.name))];
      }),
    );
  }
  return relationFieldsCache.get(model) ?? new Set();
}

const FILTERED_OPS = new Set([
  "findFirst", "findFirstOrThrow", "findMany", "findUnique", "findUniqueOrThrow",
  "count", "aggregate", "groupBy",
  "update", "updateMany", "updateManyAndReturn", "delete", "deleteMany",
]);
const CREATE_OPS = new Set(["create", "createMany", "createManyAndReturn"]);

type Args = Record<string, any> | undefined;

function andWhere(where: Record<string, any> | undefined, filter: Record<string, unknown>) {
  const existing = where?.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND];
  return { ...where, AND: [...existing, filter] };
}

function assertNoForeignTenant(model: string, data: Record<string, any> | undefined, empresaId: number): void {
  if (!data) return;
  if (data.empresaOperadora !== undefined) {
    throw new TenantScopeError(`${model}: não defina a empresa por relação; ela vem do contexto de tenant`);
  }
  if (data.empresaOperadoraId !== undefined && data.empresaOperadoraId !== empresaId) {
    throw new TenantScopeError(`${model}: empresaOperadoraId diferente da empresa do contexto`);
  }
}

/** Dado de criação com a empresa do contexto (forma "unchecked" ou, se há relação dona de FK no dado, "checked" via connect). */
function withTenantData(model: string, data: Record<string, any>, empresaId: number): Record<string, any> {
  assertNoForeignTenant(model, data, empresaId);
  const fields = owningRelationFields(model);
  const checked = Object.keys(data).some((k) => fields.has(k));
  if (checked) return { ...data, empresaOperadora: { connect: { id: empresaId } } };
  return { ...data, empresaOperadoraId: empresaId };
}

/**
 * Reescreve `args` de `model.operation` para a empresa `empresaId`. Model global => inalterado. Operação desconhecida num model
 * escopado => TenantScopeError (fail-closed). Não altera o objeto recebido.
 *
 * Limites conhecidos: escritas ANINHADAS (`data.filhos.create`) e `include/select` não são reescritos (o pai já está no tenant
 * e o id do pai foi checado na aplicação; NÃO há FK composta protegendo os filhos, exceto user_roles/tickets.priority_type);
 * criação direta de model `via` não é validada aqui: quem grava precisa checar o pai/referências (assertTenantRefs/requireInTenant).
 */
export function scopeArgs(model: string, operation: string, args: Args, empresaId: number): Args {
  const filter = tenantFilter(model, empresaId);
  if (filter === null) return args;
  const entry = TENANT_SCOPE[model];

  if (CREATE_OPS.has(operation)) {
    if (entry.kind !== "direct") return args;
    if (operation === "createMany" || operation === "createManyAndReturn") {
      const data = args?.data;
      const rows = Array.isArray(data) ? data : data ? [data] : [];
      const scoped = rows.map((row: Record<string, any>) => {
        assertNoForeignTenant(model, row, empresaId);
        return { ...row, empresaOperadoraId: empresaId };
      });
      return { ...args, data: Array.isArray(data) ? scoped : scoped[0] };
    }
    return { ...args, data: withTenantData(model, args?.data ?? {}, empresaId) };
  }

  if (operation === "upsert") {
    assertNoForeignTenant(model, args?.update, empresaId);
    return {
      ...args,
      where: andWhere(args?.where, filter),
      create: entry.kind === "direct" ? withTenantData(model, args?.create ?? {}, empresaId) : args?.create,
    };
  }

  if (FILTERED_OPS.has(operation)) {
    if (operation === "update" || operation === "updateMany" || operation === "updateManyAndReturn") {
      assertNoForeignTenant(model, args?.data, empresaId);
    }
    return { ...args, where: andWhere(args?.where, filter) };
  }

  throw new TenantScopeError(`${model}.${operation}: operação não suportada no escopo de tenant`);
}
