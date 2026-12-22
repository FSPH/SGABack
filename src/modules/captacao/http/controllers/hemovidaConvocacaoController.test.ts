import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

vi.mock("../../infra/hemovida/estoqueQuery.ts", () => ({ queryEstoque: vi.fn(async () => []) }));
vi.mock("../../infra/hemovida/hemovidaQuery.ts", () => ({ sqlServerDoadoresFonte: { buscar: vi.fn(async () => []) } }));
// Um único mock por teste: a composição real lê/grava nele e o teste confere que NADA foi gravado.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { createHemovidaConvocacaoController, HemovidaConvocacaoController, CONVITE_LIMITER_JANELA_MS, CONVITE_LIMITER_MAX } = await import(
  "./hemovidaConvocacaoController.ts"
);
const { createRateLimiter } = await import("../../../../platform/http/rateLimit.ts");
const { queryEstoque } = await import("../../infra/hemovida/estoqueQuery.ts");
const { setWhatsAppTransport } = await import("../../../../platform/whatsapp/whatsapp.ts");
const { CaptacaoError } = await import("../../application/captacaoErrors.ts");
const agendaRow = (over: Record<string, unknown> = {}) => ({
  id: 31, slug: "doacao", name: "Doação", status: "ACTIVE", timezone: "America/Maceio", unit: { name: "Hemose Centro" }, campanha: null, ...over,
});
/** Campanha ativa, aberta e com o período cobrindo hoje (ajustável). */
const campanha = (over: Record<string, unknown> = {}) => ({
  name: "Campanha de inverno", status: "ACTIVE", startsOn: new Date(Date.now() - 10 * 86_400_000), endsOn: new Date(Date.now() + 10 * 86_400_000),
  bookingOpensAt: null, bookingClosesAt: null, audienceKind: "ABERTO", ...over,
});
const { MAX_DESTINATARIOS } = await import("../../domain/hemovidaConvocacao.ts");

const convocar = vi.fn();
const repo = {
  listar: vi.fn(),
  detalhe: vi.fn(),
} as any;
const agendas = { listar: vi.fn() };

let source: "local" | "barramento" = "local";
/** Permissões do chamador (o POST confere `captacao.chamadas.disparar` para convocar em massa). */
let permissions: Set<string> = new Set();
const DISPARAR = "captacao.chamadas.disparar";
const GERIR = "captacao.agendamentos.gerir";

const novoController = (conviteLimiter = createRateLimiter({ windowMs: 60_000, max: 1000 })) =>
  createHemovidaConvocacaoController({ convocar, repo, agendas, conviteLimiter });

function app(ctl = novoController()) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("auth" as never, { userId: 42, empresaId: 8, source, permissions } as unknown as AuthContext as never);
    await next();
  });
  a.post("/convocacoes", ctl.convocar);
  a.get("/convocacoes", ctl.listar);
  a.get("/convocacoes/agendas", ctl.agendas);
  a.get("/convocacoes/:id", ctl.detalhe);
  return a;
}

const post = (body: unknown, a = app()) =>
  a.request("/convocacoes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

beforeEach(() => {
  prismaMock = createPrismaMock();
  prismaMock.hemovidaAjusteTelefone = { findMany: vi.fn(async () => []) };
  prismaMock.hemovidaContato = { findMany: vi.fn(async () => []) };
  prismaMock.empresaOperadora = { findUnique: vi.fn(async () => ({ nome: "Hemose" })) };
  prismaMock.hemovidaMensagemTemplate = { findUnique: vi.fn(async () => null) };
  // Espelho de doadores sincronizado agora há pouco (frescor ok) e vazio.
  prismaMock.hemovidaDoadorSyncEstado = { findUnique: vi.fn(async () => ({ ultimoSucessoEm: new Date(Date.now() - 60_000), totalRegistros: 0, falhasConsecutivas: 0 })) };
  prismaMock.$queryRaw.mockResolvedValue([]);
  // Agenda 31 da empresa 8: ativa, sem campanha (convocável).
  prismaMock.captacaoAgenda.findFirst.mockResolvedValue(agendaRow());
  vi.mocked(queryEstoque).mockReset().mockResolvedValue([]);
  source = "local";
  permissions = new Set([DISPARAR]);
  convocar.mockReset().mockResolvedValue({ id: 3, totalDestinatarios: 2, ignorados: 1, ignoradosPorMotivo: { COOLDOWN: 1 } });
  repo.listar.mockReset().mockResolvedValue({ data: [], total: 0, page: 0, pageSize: 20, totalPages: 1 });
  repo.detalhe.mockReset().mockResolvedValue({ id: 3, envios: [], contadores: {} });
  agendas.listar.mockReset().mockResolvedValue([]);
});

describe("POST /convocacoes", () => {
  it("202 com o resumo; empresa e usuário vêm do token", async () => {
    const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1", "2"] });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ id: 3, totalDestinatarios: 2, ignorados: 1, ignoradosPorMotivo: { COOLDOWN: 1 } });
    expect(convocar).toHaveBeenCalledWith({ empresaId: 8, userId: 42, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1", "2"], agendaId: 31, individual: false });
  });

  it("barramento: o id do usuário é externo e não vai para a FK", async () => {
    source = "barramento";
    await post({ agendaId: 31, tipoSanguineo: "O-", modo: "TODOS" });
    expect(convocar.mock.calls[0][0]).toMatchObject({ userId: null, modo: "TODOS", registros: undefined });
  });

  it.each([
    ["telefone vindo do cliente (strict)", { agendaId: 31, tipoSanguineo: "A+", modo: "TODOS", telefone: "5579999990000" }],
    ["telefone no modo SELECIONADOS (strict)", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1"], telefone: "5579999990000" }],
    ["telefones em lista (strict)", { agendaId: 31, tipoSanguineo: "A+", modo: "TODOS", telefones: ["5579999990000"] }],
    ["texto livre da mensagem (strict)", { agendaId: 31, tipoSanguineo: "A+", modo: "TODOS", texto: "Clique aqui: http://x" }],
    ["empresa vinda do corpo (strict)", { agendaId: 31, tipoSanguineo: "A+", modo: "TODOS", empresaOperadoraId: 99 }],
    ["registro como objeto com telefone", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: [{ registro: "1", telefone: "5579999990000" }] }],
    ["corpo não-objeto (array)", [{ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }]],
    ["tipo inválido", { agendaId: 31, tipoSanguineo: "C+", modo: "TODOS" }],
    ["modo inválido", { agendaId: 31, tipoSanguineo: "A+", modo: "ALGUNS" }],
    ["SELECIONADOS sem registros", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS" }],
    ["TODOS com registros", { agendaId: 31, tipoSanguineo: "A+", modo: "TODOS", registros: ["1"] }],
    ["registros vazio", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: [] }],
    ["registro com caractere inválido", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1; DROP"] }],
    ["sem agendaId", { tipoSanguineo: "A+", modo: "TODOS" }],
    ["agendaId nulo", { tipoSanguineo: "A+", modo: "TODOS", agendaId: null }],
    ["agendaId texto", { tipoSanguineo: "A+", modo: "TODOS", agendaId: "31" }],
    ["agendaId zero", { tipoSanguineo: "A+", modo: "TODOS", agendaId: 0 }],
    ["agendaId fracionário", { tipoSanguineo: "A+", modo: "TODOS", agendaId: 1.5 }],
    ["agendaId acima do INTEGER", { tipoSanguineo: "A+", modo: "TODOS", agendaId: 2 ** 31 }],
    ["individual com modo TODOS", { agendaId: 31, tipoSanguineo: "A+", modo: "TODOS", individual: true }],
    ["individual com mais de 1 registro", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1", "2"], individual: true }],
    ["individual sem registros", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", individual: true }],
    ["individual false (só aceita true)", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1"], individual: false }],
    ["registros acima do teto", { agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: Array.from({ length: MAX_DESTINATARIOS + 1 }, (_, i) => String(i)) }],
  ])("400 VALIDATION_ERROR: %s", async (_l, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VALIDATION_ERROR");
    expect(convocar).not.toHaveBeenCalled();
  });

  it("JSON malformado => 400 INVALID_JSON", async () => {
    const res = await post("{");
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_JSON");
  });

  it("422 AGENDA_INDISPONIVEL do caso de uso chega com fields e motivo", async () => {
    convocar.mockRejectedValue(new CaptacaoError(422, "AGENDA_INDISPONIVEL", "x", { agendaId: "A agenda não está ativa" }, { motivo: "INATIVA" }));
    const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "x", code: "AGENDA_INDISPONIVEL", fields: { agendaId: "A agenda não está ativa" }, motivo: "INATIVA" });
  });

  it("CaptacaoError do caso de uso vira a resposta (ex.: 409 DEMO_MODE)", async () => {
    convocar.mockRejectedValue(new CaptacaoError(409, "DEMO_MODE", "Modo demonstração"));
    const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("DEMO_MODE");
  });

  it.each([
    [503, "WHATSAPP_DISABLED", undefined],
    [409, "ESTOQUE_NAO_CRITICO", { situacao: "ALERTA" }],
    [422, "SEM_DESTINATARIOS", { ignorados: 2, ignoradosPorMotivo: { COOLDOWN: 2 } }],
  ])("erro %i %s do caso de uso chega ao cliente com os extras", async (status, code, extra) => {
    convocar.mockRejectedValue(new CaptacaoError(status as 409, code, "msg", undefined, extra));
    const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: "msg", code, ...(extra ?? {}) });
  });

  describe("privilégio mínimo: só quem dispara convoca em massa", () => {
    it("só AGENDAMENTOS_GERIR e sem individual => 403, caso de uso não chamado", async () => {
      permissions = new Set([GERIR]);
      const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1"] });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("FORBIDDEN");
      expect(convocar).not.toHaveBeenCalled();
    });

    it("só AGENDAMENTOS_GERIR no modo TODOS => 403", async () => {
      permissions = new Set([GERIR]);
      expect((await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" })).status).toBe(403);
      expect(convocar).not.toHaveBeenCalled();
    });

    it("só AGENDAMENTOS_GERIR com individual=true (1 registro) => 202", async () => {
      permissions = new Set([GERIR]);
      const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["7"], individual: true });
      expect(res.status).toBe(202);
      expect(convocar).toHaveBeenCalledWith({ empresaId: 8, userId: 42, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["7"], agendaId: 31, individual: true });
    });

    it("quem dispara também pode mandar o convite individual", async () => {
      const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["7"], individual: true });
      expect(res.status).toBe(202);
    });

    it("sem nenhuma das duas permissões (rota já barra; defesa do controller): convocação em massa => 403", async () => {
      permissions = new Set();
      expect((await post({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1", "2"] })).status).toBe(403);
      expect(convocar).not.toHaveBeenCalled();
    });

    it("fonte de permissões falhando: fail-closed (403) na convocação em massa, nunca concede por erro", async () => {
      permissions = { has: () => { throw new Error("fonte fora"); } } as unknown as Set<string>;
      const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" });
      expect(res.status).toBe(403);
      expect(convocar).not.toHaveBeenCalled();
    });

    it("individual como string \"true\" não conta como convite individual => 400 (literal true)", async () => {
      permissions = new Set([GERIR]);
      const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["7"], individual: "true" });
      expect(res.status).toBe(400);
      expect(convocar).not.toHaveBeenCalled();
    });

    it("validação vem antes da permissão: individual inválido => 400 mesmo sem disparar", async () => {
      permissions = new Set([GERIR]);
      const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS", individual: true });
      expect(res.status).toBe(400);
    });
  });

  describe("rate limit por usuário do convite individual (20 a cada 5 min)", () => {
    const individual = (registro: string) => ({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: [registro], individual: true });
    const limiterReal = () => createRateLimiter({ windowMs: CONVITE_LIMITER_JANELA_MS, max: CONVITE_LIMITER_MAX });

    it("parâmetros do freio: 20 por janela de 5 minutos", () => {
      expect({ CONVITE_LIMITER_JANELA_MS, CONVITE_LIMITER_MAX }).toEqual({ CONVITE_LIMITER_JANELA_MS: 300_000, CONVITE_LIMITER_MAX: 20 });
    });

    it("21º convite individual do mesmo usuário na janela => 429 RATE_LIMITED com Retry-After, caso de uso não chamado", async () => {
      const a = app(novoController(limiterReal()));
      for (let i = 0; i < CONVITE_LIMITER_MAX; i++) expect((await post(individual(String(i)), a)).status).toBe(202);
      const res = await post(individual("999"), a);
      expect(res.status).toBe(429);
      expect((await res.json()).code).toBe("RATE_LIMITED");
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
      expect(convocar).toHaveBeenCalledTimes(CONVITE_LIMITER_MAX);
    });

    it("a chave é por usuário: outro usuário (mesmo id, outra origem) não herda o limite", async () => {
      const a = app(novoController(limiterReal()));
      for (let i = 0; i < CONVITE_LIMITER_MAX; i++) await post(individual(String(i)), a);
      expect((await post(individual("x"), a)).status).toBe(429);
      source = "barramento";
      expect((await post(individual("x"), a)).status).toBe(202);
    });

    it("convocação em massa (sem individual) não passa pelo limiter", async () => {
      const limiter = createRateLimiter({ windowMs: CONVITE_LIMITER_JANELA_MS, max: 1 });
      const hit = vi.spyOn(limiter, "hit");
      const a = app(novoController(limiter));
      expect((await post(individual("1"), a)).status).toBe(202);
      expect((await post(individual("2"), a)).status).toBe(429);
      for (let i = 0; i < 3; i++) {
        expect((await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, a)).status).toBe(202);
        expect((await post({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1", "2"] }, a)).status).toBe(202);
      }
      expect(hit).toHaveBeenCalledTimes(2);
    });

    it("corpo inválido (400) não consome o limite", async () => {
      const limiter = createRateLimiter({ windowMs: CONVITE_LIMITER_JANELA_MS, max: 1 });
      const hit = vi.spyOn(limiter, "hit");
      const a = app(novoController(limiter));
      expect((await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS", individual: true }, a)).status).toBe(400);
      expect(hit).not.toHaveBeenCalled();
      expect((await post(individual("1"), a)).status).toBe(202);
    });
  });

  it("registros são aparados (trim) antes de ir ao caso de uso", async () => {
    await post({ agendaId: 31, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: [" 12 "] });
    expect(convocar.mock.calls[0][0].registros).toEqual(["12"]);
  });
});

describe("GET /convocacoes/agendas", () => {
  it("lista as agendas convocáveis da empresa do token (whitelist: id, slug, nome, unidade, nome da campanha)", async () => {
    agendas.listar.mockResolvedValue([
      { id: 1, slug: "a", name: "Agenda A", status: "ACTIVE", timezone: null, unidade: "Centro", campanha: null },
      { id: 2, slug: "b", name: "Agenda B", status: "ACTIVE", timezone: null, unidade: null, campanha: { nome: "Inverno", status: "ACTIVE", startsOn: "2026-01-01", endsOn: "2026-12-31", audienceKind: "ABERTO" } },
    ]);
    const res = await app().request("/convocacoes/agendas");
    expect(res.status).toBe(200);
    expect(agendas.listar).toHaveBeenCalledWith(8);
    expect(await res.json()).toEqual({
      data: [
        { id: 1, slug: "a", name: "Agenda A", unidade: "Centro", campanha: null },
        { id: 2, slug: "b", name: "Agenda B", unidade: null, campanha: { nome: "Inverno" } },
      ],
    });
  });

  it("composição real: só ACTIVE da empresa no banco e, delas, só as convocáveis (campanha fechada/fora da janela saem)", async () => {
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([
      agendaRow({ id: 1, slug: "livre", name: "Livre" }),
      agendaRow({ id: 2, slug: "fechada", name: "Fechada", campanha: campanha({ audienceKind: "FECHADO_PARCEIRO" }) }),
      agendaRow({ id: 3, slug: "pausada", name: "Pausada", campanha: campanha({ status: "PAUSED" }) }),
      agendaRow({ id: 4, slug: "campanha", name: "Campanha", campanha: campanha() }),
    ]);
    const res = await app(HemovidaConvocacaoController).request("/convocacoes/agendas");
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toEqual({ empresaOperadoraId: 8, status: "ACTIVE" });
    expect((await res.json()).data).toEqual([
      { id: 1, slug: "livre", name: "Livre", unidade: "Hemose Centro", campanha: null },
      { id: 4, slug: "campanha", name: "Campanha", unidade: "Hemose Centro", campanha: { nome: "Campanha de inverno" } },
    ]);
  });
});

describe("GET /convocacoes", () => {
  it("lista paginada da empresa do token", async () => {
    const res = await app().request("/convocacoes?page=2&pageSize=5");
    expect(res.status).toBe(200);
    expect(repo.listar).toHaveBeenCalledWith(8, 2, 5);
  });

  it("padrões page=0, pageSize=20", async () => {
    await app().request("/convocacoes");
    expect(repo.listar).toHaveBeenCalledWith(8, 0, 20);
  });

  it.each(["pageSize=1000", "page=-1", "foo=1"])("query inválida (%s) => 400", async (q) => {
    expect((await app().request(`/convocacoes?${q}`)).status).toBe(400);
  });
});

describe("GET /convocacoes/:id", () => {
  it("detalhe da empresa do token", async () => {
    const res = await app().request("/convocacoes/3");
    expect(res.status).toBe(200);
    expect(repo.detalhe).toHaveBeenCalledWith(3, 8);
  });

  it("outra empresa / inexistente => 404", async () => {
    repo.detalhe.mockResolvedValue(null);
    expect((await app().request("/convocacoes/3")).status).toBe(404);
  });

  it("id não numérico => 404", async () => {
    expect((await app().request("/convocacoes/abc")).status).toBe(404);
    expect(repo.detalhe).not.toHaveBeenCalled();
  });
});

describe("composição real", () => {
  it("modo demo responde 409 antes de qualquer consulta", async () => {
    process.env.HEMOVIDA_DEMO = "1";
    try {
      const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("DEMO_MODE");
    } finally {
      delete process.env.HEMOVIDA_DEMO;
    }
  });

  it("sem Evolution configurada => 503 WHATSAPP_DISABLED", async () => {
    setWhatsAppTransport(null);
    try {
      const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("WHATSAPP_DISABLED");
      expect(queryEstoque).not.toHaveBeenCalled();
    } finally {
      setWhatsAppTransport(undefined);
    }
  });

  describe("com WhatsApp habilitado (transporte fake)", () => {
    const send = vi.fn(async () => {});
    const estoqueA = (situacao: string) =>
      [{ grupoabo: "A", fatorrh: "POS", situacao, estoque: 2, minimo: 10, ideal: 20, updated: null, cobertura: null }] as any;
    const comTransporte = async (fn: () => Promise<void>) => {
      setWhatsAppTransport({ send });
      try {
        await fn();
      } finally {
        setWhatsAppTransport(undefined);
        delete process.env.HEMOVIDA_DEMO;
      }
    };
    const nadaGravado = () => {
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.hemovidaConvocacao.create).not.toHaveBeenCalled();
      expect(prismaMock.hemovidaConvocacaoEnvio.createMany).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    };

    beforeEach(() => send.mockClear());

    it("demo com WhatsApp LIGADO continua 409 DEMO_MODE: nenhum envio, nada gravado, estoque nem consultado", async () => {
      await comTransporte(async () => {
        process.env.HEMOVIDA_DEMO = "1";
        vi.mocked(queryEstoque).mockResolvedValue(estoqueA("Crítico"));
        const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("DEMO_MODE");
        expect(queryEstoque).not.toHaveBeenCalled();
        nadaGravado();
      });
    });

    it("HEMOVIDA_DEMO diferente de '1' não é demo (segue para a checagem de estoque)", async () => {
      await comTransporte(async () => {
        process.env.HEMOVIDA_DEMO = "0";
        const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect((await res.json()).code).toBe("ESTOQUE_NAO_CRITICO");
      });
    });

    it.each(["Alerta", "Ideal"])("estoque %s no momento do POST não bloqueia mais (segue para a seleção de destinatários)", async (sit) => {
      await comTransporte(async () => {
        vi.mocked(queryEstoque).mockResolvedValue(estoqueA(sit));
        const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).not.toBe(409);
        expect(queryEstoque).toHaveBeenCalledWith(8, true); // faixas da empresa do token, leitura fresca (sem cache)
      });
    });

    it.each([
      ["nunca sincronizou", null, "HEMOVIDA_SYNC_PENDENTE"],
      ["último sucesso há mais de 24 h", new Date(Date.now() - 25 * 3_600_000), "HEMOVIDA_DADOS_DESATUALIZADOS"],
    ])("espelho de doadores %s => 503 %s antes do estoque, nada gravado", async (_l, ultimoSucessoEm, code) => {
      await comTransporte(async () => {
        prismaMock.hemovidaDoadorSyncEstado.findUnique.mockResolvedValue(ultimoSucessoEm ? { ultimoSucessoEm } : null);
        vi.mocked(queryEstoque).mockResolvedValue(estoqueA("Crítico"));
        const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).toBe(503);
        expect((await res.json()).code).toBe(code);
        expect(queryEstoque).not.toHaveBeenCalled();
        nadaGravado();
      });
    });

    it.each([
      ["de outra empresa / inexistente", null, "NAO_ENCONTRADA"],
      ["inativa", agendaRow({ status: "INACTIVE" }), "INATIVA"],
      ["de campanha de público fechado", agendaRow({ campanha: campanha({ audienceKind: "FECHADO_PARCEIRO" }) }), "CAMPANHA_FECHADA"],
      ["de campanha pausada", agendaRow({ campanha: campanha({ status: "PAUSED" }) }), "FORA_DA_JANELA"],
      ["de campanha com inscrições encerradas", agendaRow({ campanha: campanha({ bookingClosesAt: new Date(Date.now() - 60_000) }) }), "FORA_DA_JANELA"],
    ])("agenda %s => 422 AGENDA_INDISPONIVEL (%s), antes do estoque, nada gravado", async (_l, row, motivo) => {
      await comTransporte(async () => {
        prismaMock.captacaoAgenda.findFirst.mockResolvedValue(row);
        vi.mocked(queryEstoque).mockResolvedValue(estoqueA("Crítico"));
        const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).toBe(422);
        expect(await res.json()).toEqual({
          error: expect.any(String),
          code: "AGENDA_INDISPONIVEL",
          fields: { agendaId: expect.any(String) },
          motivo,
        });
        // busca escopada pela empresa do token (agenda de outra empresa = inexistente, sem enumeração)
        expect(prismaMock.captacaoAgenda.findFirst.mock.calls[0][0].where).toEqual({ id: 31, empresaOperadoraId: 8 });
        expect(queryEstoque).not.toHaveBeenCalled();
        nadaGravado();
      });
    });

    it("agenda de campanha aberta e dentro da janela é convocável (segue para o estoque)", async () => {
      await comTransporte(async () => {
        prismaMock.captacaoAgenda.findFirst.mockResolvedValue(agendaRow({ campanha: campanha() }));
        const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect((await res.json()).code).toBe("ESTOQUE_NAO_CRITICO");
      });
    });

    it("estoque crítico mas nenhum doador elegível => 422 SEM_DESTINATARIOS, nada gravado", async () => {
      await comTransporte(async () => {
        vi.mocked(queryEstoque).mockResolvedValue(estoqueA("Crítico"));
        const res = await post({ agendaId: 31, tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({ code: "SEM_DESTINATARIOS", ignorados: 0 });
        nadaGravado();
      });
    });
  });
});
