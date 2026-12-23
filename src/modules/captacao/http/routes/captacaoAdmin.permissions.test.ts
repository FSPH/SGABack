import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

// Matriz rota x permissão do admin da Captação. Enumera as rotas REAIS do router: rota nova sem entrada em EXPECTED FALHA (nunca
// fica sem decisão de RBAC). Para cada rota: cada permissão que a alcança passa (nem 401 nem 403) e qualquer outra permissão do catálogo => 403.
let perms: string[] = [];
const prismaMock: any = createPrismaMock();
vi.mock("../../infra/hemovida/estoqueQuery.ts", () => ({ queryEstoque: vi.fn().mockResolvedValue([]), invalidateEstoqueCache: vi.fn() }));
vi.mock("../../infra/hemovida/HemovidaEstoqueParamRepository.ts", () => ({
  queryParamsPg: vi.fn().mockResolvedValue([]),
  getParamByIdPg: vi.fn().mockResolvedValue(null),
  updateParamPg: vi.fn().mockResolvedValue(false),
}));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeUserAuth(42, () => perms),
}));
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const router = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { CAPTACAO_PERMISSION: P } = await import("../../domain/permissions.ts");

const app = new Hono();
app.onError(errorHandler);
app.route("/captacao", router);

const MGMT = [P.AGENDAS_GERIR, P.AGENDAMENTOS_GERIR, P.AGENDAMENTOS_LER, P.DOADORES_GERIR, P.CAMPANHAS_GERIR, P.PARCEIROS_GERIR, P.TIPOSACAO_GERIR, P.PAGINA_GERIR, P.CHAMADAS_DISPARAR];
const only = (...p: string[]) => p;
const agendas = only(P.AGENDAS_GERIR);
const bookingsRead = only(P.AGENDAMENTOS_LER, P.AGENDAMENTOS_GERIR);
const bookingsManage = only(P.AGENDAMENTOS_GERIR);
const attendance = only(P.ATENDIMENTO, P.AGENDAMENTOS_LER, P.AGENDAMENTOS_GERIR);

/** "METHOD path" (path relativo ao router) => permissões que, SOZINHAS, alcançam a rota. */
const EXPECTED: Record<string, string[]> = {
  "GET /consent-config": only(P.CONSENTIMENTO_GERIR),
  "PUT /consent-config": only(P.CONSENTIMENTO_GERIR),
  "GET /agendas": MGMT,
  "POST /agendas": agendas,
  "GET /agendas/:id": MGMT,
  "PUT /agendas/:id": agendas,
  "DELETE /agendas/:id": agendas,
  "PUT /agendas/:id/regras": agendas,
  "PUT /agendas/:id/bloqueios": agendas,
  "GET /agendas/:id/preview": agendas,
  "GET /agendas/:id/questionario": agendas,
  "PUT /agendas/:id/questionario": agendas,
  "POST /agendas/:id/questionario/publicar": agendas,
  "GET /agendas/:id/agendamentos": bookingsRead,
  "GET /agendamentos": attendance,
  "GET /agendamentos/calendario/resumo": bookingsRead,
  "GET /agendamentos/calendario/itens": bookingsRead,
  "POST /agendamentos/dia/busca": attendance,
  "POST /agendamentos/busca": bookingsManage,
  "POST /doadores/busca": only(P.DOADORES_GERIR),
  "POST /doadores/excluir": only(P.DOADORES_GERIR),
  "GET /agendamentos/:id": bookingsManage,
  "POST /agendamentos/:id/cancelar": bookingsManage,
  "POST /agendamentos/:id/cancelar-mesmo-ip": bookingsManage,
  "PATCH /agendamentos/:id/status": only(P.ATENDIMENTO, P.AGENDAMENTOS_GERIR),
  "DELETE /agendamentos/:id": bookingsManage,
  "POST /emails/:id/reenviar": bookingsManage,
  // Hemovida
  "GET /hemovida/doadores/exportar.csv": bookingsManage,
  // Leituras do diálogo de convocação (lista, contagem, status do espelho): gestão de agendamentos OU disparo da convocação.
  "GET /hemovida/doadores": only(P.AGENDAMENTOS_GERIR, P.CHAMADAS_DISPARAR),
  "GET /hemovida/doadores/contagem": only(P.AGENDAMENTOS_GERIR, P.CHAMADAS_DISPARAR),
  "GET /hemovida/doadores/sync": only(P.AGENDAMENTOS_GERIR, P.CHAMADAS_DISPARAR),
  // Sync manual (carga cheia do legado): só gestão de agendamentos.
  "POST /hemovida/doadores/sync": bookingsManage,
  "PUT /hemovida/doadores/:id/telefone": bookingsManage,
  "DELETE /hemovida/doadores/:id/telefone": bookingsManage,
  "POST /hemovida/doadores/:id/contato": bookingsManage,
  "DELETE /hemovida/doadores/:id/contato": bookingsManage,
  // Estoque sanguíneo (MySQL / Hemovida fsph_cms): a página carrega antes do diálogo de convocação => gerir OU disparar.
  "GET /hemovida/estoque": only(P.AGENDAMENTOS_GERIR, P.CHAMADAS_DISPARAR),
  "GET /hemovida/estoque/criticos": only(P.AGENDAMENTOS_GERIR, P.CHAMADAS_DISPARAR),
  // Parâmetros das faixas: só gestão.
  "GET /hemovida/params": bookingsManage,
  "PATCH /hemovida/params/:id": bookingsManage,
  // Textos de WhatsApp personalizados: só gestão.
  "GET /hemovida/mensagens": bookingsManage,
  "GET /hemovida/mensagens/modelo": bookingsManage,
  "PATCH /hemovida/mensagens": bookingsManage,
  // Convocação de doadores por WhatsApp (estoque crítico)
  // POST: a rota aceita disparar OU gerir (gerir só alcança o convite individual; a guarda fina da convocação em massa é do controller).
  "POST /hemovida/convocacoes": only(P.CHAMADAS_DISPARAR, P.AGENDAMENTOS_GERIR),
  "GET /hemovida/convocacoes": only(P.CHAMADAS_DISPARAR),
  // Agendas convocáveis do diálogo: leitura do fluxo de convocação => gerir OU disparar.
  "GET /hemovida/convocacoes/agendas": only(P.AGENDAMENTOS_GERIR, P.CHAMADAS_DISPARAR),
  "GET /hemovida/convocacoes/:id": only(P.CHAMADAS_DISPARAR),
};
for (const [method, path] of [
  ["GET", "/"], ["POST", "/"], ["GET", "/:id"], ["PUT", "/:id"], ["DELETE", "/:id"], ["PATCH", "/:id/status"], ["GET", "/:id/convite"],
  ["POST", "/:id/convite/novo"], ["POST", "/:id/convite/enviar-email"], ["POST", "/:id/agenda"], ["PUT", "/:id/agendas/:agendaId"], ["DELETE", "/:id/agendas/:agendaId"],
]) EXPECTED[`${method} /campanhas${path === "/" ? "" : path}`] = only(P.CAMPANHAS_GERIR);
for (const [method, path] of [["GET", ""], ["POST", ""], ["PUT", "/:id"], ["DELETE", "/:id"]]) EXPECTED[`${method} /parceiros${path}`] = only(P.PARCEIROS_GERIR);
for (const [method, path] of [["GET", ""], ["POST", ""], ["PATCH", "/:id"], ["DELETE", "/:id"]]) EXPECTED[`${method} /tipos-acao${path}`] = only(P.TIPOSACAO_GERIR);
for (const key of [
  "GET /config", "PUT /config", "GET /destinatarios", "POST /destinatarios", "POST /destinatarios/importar-usuarios", "POST /destinatarios/importar-csv",
  "PATCH /destinatarios/:id", "DELETE /destinatarios/:id", "POST /teste", "GET /historico", "POST /historico/:id/reenviar",
]) {
  const [method, path] = key.split(" ");
  EXPECTED[`${method} /notificacoes-internas${path}`] = only(P.NOTIFICACOES_GERIR);
}
for (const key of [
  "GET /status", "GET /config", "PUT /config", "GET /destinatarios", "POST /destinatarios", "POST /destinatarios/importar-csv",
  "PATCH /destinatarios/:id", "DELETE /destinatarios/:id", "POST /teste", "GET /historico", "POST /historico/:id/reenviar",
  "GET /convocacao-automatica", "PUT /convocacao-automatica",
]) {
  const [method, path] = key.split(" ");
  EXPECTED[`${method} /notificacoes-internas/whatsapp${path}`] = only(P.NOTIFICACOES_GERIR);
}
EXPECTED["GET /pagina"] = only(P.PAGINA_GERIR);
EXPECTED["PUT /pagina"] = only(P.PAGINA_GERIR);

const routes = (router.routes as Array<{ method: string; path: string }>)
  .filter((r) => r.method !== "ALL")
  .map((r) => ({ method: r.method, path: r.path === "/" ? r.path : r.path.replace(/\/$/, "") }));
const keyOf = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
const call = (r: { method: string; path: string }, p: string[]) => {
  perms = p;
  const url = `/captacao${r.path === "/" ? "" : r.path}`.replace(/:\w+/g, "1");
  return app.request(url, { method: r.method, headers: { "content-type": "application/json" }, body: r.method === "GET" ? undefined : "{}" });
};

describe("captacaoAdmin: matriz rota x permissão", () => {
  it("toda rota do router tem permissão mapeada (rota nova sem mapeamento falha aqui) e o mapa não tem rota fantasma", () => {
    const actual = new Set(routes.map(keyOf));
    expect([...actual].filter((k) => !(k in EXPECTED)).sort()).toEqual([]);
    expect(Object.keys(EXPECTED).filter((k) => !actual.has(k)).sort()).toEqual([]);
  });

  it("atendimento só alcança as 3 rotas do check-in", () => {
    const alcancadas = Object.entries(EXPECTED).filter(([, p]) => p.includes(P.ATENDIMENTO)).map(([k]) => k).sort();
    expect(alcancadas).toEqual(["GET /agendamentos", "PATCH /agendamentos/:id/status", "POST /agendamentos/dia/busca"]);
  });

  it.each(routes.map((r) => [keyOf(r), r] as const))("%s: sem permissão => 403; permissões erradas => 403; certas => não negada", async (key, r) => {
    const allowed = EXPECTED[key] ?? [];
    expect((await call(r, [])).status, "sem permissões").toBe(403);
    for (const wrong of Object.values(P).filter((p) => !allowed.includes(p))) {
      expect((await call(r, [wrong])).status, `${key} com só ${wrong}`).toBe(403);
    }
    for (const right of allowed) {
      const status = (await call(r, [right])).status;
      expect([401, 403], `${key} com ${right}`).not.toContain(status);
    }
  });
});
