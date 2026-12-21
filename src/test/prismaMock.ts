import { vi } from "vitest";
import { invalidateGlobalConsentCache } from "../modules/captacao/application/captacaoConsentCache.ts";
import { GLOBAL_VERSION, GUARDIAN_CONSENT_TEXT, HEALTH_CONSENT_TEXT, NOW, PRIVACY_NOTICE, globalConsentRows, type GlobalConsentTexts } from "./captacaoFixtures.ts";

/** Delegate genérico com as operações usadas pelos models (unit/service/captacao*). */
function crud() {
  return {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    // Como o Prisma devolve: { count }. Testes sobrescrevem quando importa.
    updateMany: vi.fn(async () => ({ count: 0 })),
    upsert: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  };
}

/**
 * Cria um mock mínimo do client Prisma usado pelos models/controllers.
 * `$transaction` executa o callback passando o próprio mock como `tx`,
 * assim os testes podem configurar as mesmas fns (room.*, roomOccupancy.*)
 * independente de estarem "dentro" ou "fora" da transação.
 */
/** Texto SQL de uma chamada de tagged template ($queryRaw`...`). */
const sqlText = (strings: unknown) => (Array.isArray(strings) ? strings.join("?") : String(strings));

/**
 * Estado simulado do consentimento global (por mock): ponteiro (head) e linhas das versões. Padrão: global
 * configurado (versão G-1 com aviso, saúde e responsável). `setGlobalConsent(mock, ...)` altera; `null` = vazio.
 * `mock.lockLog` registra a ordem dos locks ("head:SHARE" | "head:UPDATE" | "head:READ" | "campanha:SHARE" | "campanha:UPDATE" | "agenda:UPDATE").
 */
export function setGlobalConsent(mock: any, texts: GlobalConsentTexts | null, version = GLOBAL_VERSION) {
  mock.globalConsent = texts
    ? { head: { current_version: version, updated_at: NOW, updated_by: 7 }, rows: globalConsentRows(version, texts) }
    : { head: { current_version: null, updated_at: null, updated_by: null }, rows: [] };
}

export function createPrismaMock() {
  const mock: any = {
    room: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    roomOccupancy: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
      delete: vi.fn(),
    },
    ticket: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    workflow: { findFirst: vi.fn(async () => null) },
    priorityType: { createMany: vi.fn(async () => ({ count: 0 })) },
    workflowStep: { findMany: vi.fn() },
    ticketEvent: {
      create: vi.fn(),
      createMany: vi.fn(),
      findMany: vi.fn(),
    },
    operatorDirectory: {
      upsert: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    roomCancelReason: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    unit: crud(),
    service: crud(),
    captacaoNotificacaoConfig: crud(),
    captacaoNotificacaoDestinatario: crud(),
    captacaoNotificacaoOutbox: crud(),
    captacaoNotificacaoWhatsappConfig: crud(),
    captacaoNotificacaoWhatsappDestinatario: crud(),
    captacaoNotificacaoWhatsappOutbox: crud(),
    captacaoConvocacaoAutoConfig: crud(),
    captacaoAgenda: crud(),
    captacaoCampanha: crud(),
    captacaoParceiro: crud(),
    captacaoTipoAcao: crud(),
    // Página de agendamento: padrões do banco (publicada, todos os serviços, regras ligadas).
    captacaoPaginaAgendamento: { ...crud(), upsert: vi.fn(async () => ({ id: 1, published: true, title: "Agende seu atendimento", subtitle: "", headerName: "", logoUrl: null, servicesMode: "all", serviceIds: [], allowSaveData: true, allowRecover: true, allowCancel: true, emptyMessage: "", receiptMessage: "", embedDomains: [], embedEvents: true, updatedAt: new Date(0) })) },
    captacaoAgendaRegra: crud(),
    captacaoBloqueio: crud(),
    captacaoQuestionario: crud(),
    captacaoPergunta: crud(),
    captacaoOpcao: crud(),
    captacaoRegraInelegibilidade: crud(),
    captacaoAgendamento: { ...crud(), findMany: vi.fn(async () => []) },
    captacaoResposta: crud(),
    // Metas personalizadas: sem metas/respostas por padrão (listas vazias; deleteMany como o Prisma devolve).
    captacaoCampanhaMeta: { ...crud(), findMany: vi.fn(async () => []), deleteMany: vi.fn(async () => ({ count: 0 })) },
    captacaoCampanhaMetaOpcao: { ...crud(), deleteMany: vi.fn(async () => ({ count: 0 })) },
    captacaoCampanhaSituacao: { ...crud(), findMany: vi.fn(async () => []), deleteMany: vi.fn(async () => ({ count: 0 })) },
    captacaoAgendamentoMeta: {
      ...crud(),
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      groupBy: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    // Contadores agregados das respostas anonimizadas: sem linha por padrão.
    captacaoCampanhaMetaContagem: { ...crud(), findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    captacaoEmailOutbox: crud(),
    // deleteMany como o Prisma devolve ({ count }): a varredura de pendentes limpa o orçamento a cada rodada
    captacaoEmailQuota: { ...crud(), deleteMany: vi.fn(async () => ({ count: 0 })) },
    captacaoDoador: { ...crud(), deleteMany: vi.fn(async () => ({ count: 0 })) },
    captacaoDoadorCodigo: {
      ...crud(),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      aggregate: vi.fn(async () => ({ _sum: { attempts: null } })),
    },
    captacaoConsentVersion: crud(),
    captacaoGlobalConsentVersion: crud(),
    captacaoGlobalConsentHead: crud(),
    // createMany como o Prisma devolve ({ count }): a auditoria grava em quase toda rota admin
    captacaoAuditAction: crud(),
    captacaoAuditLog: { ...crud(), createMany: vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })) },
    // Convocação de doadores (Hemovida): sem convocação por padrão.
    hemovidaConvocacao: { ...crud(), findMany: vi.fn(async () => []), count: vi.fn(async () => 0), findFirst: vi.fn(async () => null) },
    hemovidaConvocacaoEnvio: { ...crud(), findMany: vi.fn(async () => []), groupBy: vi.fn(async () => []) },
    hemovidaConvocacaoConversa: { ...crud(), findFirst: vi.fn(async () => null), groupBy: vi.fn(async () => []) },
    hemovidaEstoqueParam: { ...crud(), findMany: vi.fn(async () => []), count: vi.fn(async () => 8), findFirst: vi.fn(async () => null) },
    $queryRaw: undefined,
    $executeRaw: vi.fn(),
    $queryRawUnsafe: vi.fn(),
    $transaction: vi.fn(async (cb: (tx: any) => any) => cb(mock)),
  };
  // $queryRaw: consultas do consentimento global (head) são atendidas pelo estado simulado e NÃO entram em
  // `$queryRaw.mock.calls` (os testes antigos contam só o lock da agenda e o claim do outbox).
  invalidateGlobalConsentCache(); // cache público de 30 s por processo: cada mock começa limpo
  const rawFn = vi.fn();
  mock.lockLog = [] as string[];
  setGlobalConsent(mock, { PRIVACY: PRIVACY_NOTICE, HEALTH: HEALTH_CONSENT_TEXT, GUARDIAN: GUARDIAN_CONSENT_TEXT });
  mock.$queryRaw = new Proxy(rawFn, {
    apply(target, thisArg, args) {
      const text = sqlText(args[0]);
      if (text.includes("captacao_global_consent_head")) {
        mock.lockLog.push(`head:${text.includes("FOR SHARE") ? "SHARE" : text.includes("FOR UPDATE") ? "UPDATE" : "READ"}`);
        return Promise.resolve(mock.globalConsent.head ? [mock.globalConsent.head] : []);
      }
      if (text.includes('"captacao_campanhas"')) mock.lockLog.push(`campanha:${text.includes("FOR SHARE") ? "SHARE" : "UPDATE"}`);
      if (text.includes('"captacao_agendas"') && text.includes("FOR UPDATE")) mock.lockLog.push("agenda:UPDATE");
      return Reflect.apply(target, thisArg, args);
    },
  });
  mock.captacaoGlobalConsentVersion.findMany.mockImplementation(async ({ where }: any) =>
    mock.globalConsent.rows.filter((r: any) => r.version === where.version),
  );
  mock.captacaoGlobalConsentVersion.createMany.mockImplementation(async ({ data }: any) => {
    data.forEach((d: any, i: number) => mock.globalConsent.rows.push({ id: 1000 + mock.globalConsent.rows.length + i, createdAt: NOW, ...d }));
    return { count: data.length };
  });
  mock.captacaoGlobalConsentHead.update.mockImplementation(async ({ data }: any) => {
    mock.globalConsent.head = {
      current_version: data.currentVersion,
      updated_at: data.updatedAt,
      updated_by: data.updatedBy,
    };
    return mock.globalConsent.head;
  });
  return mock;
}
