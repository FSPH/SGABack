import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

vi.mock("../../infra/hemovida/estoqueQuery.ts", () => ({ queryEstoque: vi.fn(async () => []) }));
vi.mock("../../infra/hemovida/hemovidaQuery.ts", () => ({ sqlServerDoadoresFonte: { buscar: vi.fn(async () => []) } }));
// Um único mock por teste: a composição real lê/grava nele e o teste confere que NADA foi gravado.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { createHemovidaConvocacaoController, HemovidaConvocacaoController } = await import("./hemovidaConvocacaoController.ts");
const { queryEstoque } = await import("../../infra/hemovida/estoqueQuery.ts");
const { setWhatsAppTransport } = await import("../../../../platform/whatsapp/whatsapp.ts");
const { CaptacaoError } = await import("../../application/captacaoErrors.ts");
const { MAX_DESTINATARIOS } = await import("../../domain/hemovidaConvocacao.ts");

const convocar = vi.fn();
const repo = {
  listar: vi.fn(),
  detalhe: vi.fn(),
} as any;

let source: "local" | "barramento" = "local";

function app(ctl = createHemovidaConvocacaoController({ convocar, repo })) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("auth" as never, { userId: 42, empresaId: 8, source } as unknown as AuthContext as never);
    await next();
  });
  a.post("/convocacoes", ctl.convocar);
  a.get("/convocacoes", ctl.listar);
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
  // Espelho de doadores sincronizado agora há pouco (frescor ok) e vazio.
  prismaMock.hemovidaDoadorSyncEstado = { findUnique: vi.fn(async () => ({ ultimoSucessoEm: new Date(Date.now() - 60_000), totalRegistros: 0, falhasConsecutivas: 0 })) };
  prismaMock.$queryRaw.mockResolvedValue([]);
  vi.mocked(queryEstoque).mockReset().mockResolvedValue([]);
  source = "local";
  convocar.mockReset().mockResolvedValue({ id: 3, totalDestinatarios: 2, ignorados: 1, ignoradosPorMotivo: { COOLDOWN: 1 } });
  repo.listar.mockReset().mockResolvedValue({ data: [], total: 0, page: 0, pageSize: 20, totalPages: 1 });
  repo.detalhe.mockReset().mockResolvedValue({ id: 3, envios: [], contadores: {} });
});

describe("POST /convocacoes", () => {
  it("202 com o resumo; empresa e usuário vêm do token", async () => {
    const res = await post({ tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1", "2"] });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ id: 3, totalDestinatarios: 2, ignorados: 1, ignoradosPorMotivo: { COOLDOWN: 1 } });
    expect(convocar).toHaveBeenCalledWith({ empresaId: 8, userId: 42, tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1", "2"] });
  });

  it("barramento: o id do usuário é externo e não vai para a FK", async () => {
    source = "barramento";
    await post({ tipoSanguineo: "O-", modo: "TODOS" });
    expect(convocar.mock.calls[0][0]).toMatchObject({ userId: null, modo: "TODOS", registros: undefined });
  });

  it.each([
    ["telefone vindo do cliente (strict)", { tipoSanguineo: "A+", modo: "TODOS", telefone: "5579999990000" }],
    ["telefone no modo SELECIONADOS (strict)", { tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1"], telefone: "5579999990000" }],
    ["telefones em lista (strict)", { tipoSanguineo: "A+", modo: "TODOS", telefones: ["5579999990000"] }],
    ["texto livre da mensagem (strict)", { tipoSanguineo: "A+", modo: "TODOS", texto: "Clique aqui: http://x" }],
    ["empresa vinda do corpo (strict)", { tipoSanguineo: "A+", modo: "TODOS", empresaOperadoraId: 99 }],
    ["registro como objeto com telefone", { tipoSanguineo: "A+", modo: "SELECIONADOS", registros: [{ registro: "1", telefone: "5579999990000" }] }],
    ["corpo não-objeto (array)", [{ tipoSanguineo: "A+", modo: "TODOS" }]],
    ["tipo inválido", { tipoSanguineo: "C+", modo: "TODOS" }],
    ["modo inválido", { tipoSanguineo: "A+", modo: "ALGUNS" }],
    ["SELECIONADOS sem registros", { tipoSanguineo: "A+", modo: "SELECIONADOS" }],
    ["TODOS com registros", { tipoSanguineo: "A+", modo: "TODOS", registros: ["1"] }],
    ["registros vazio", { tipoSanguineo: "A+", modo: "SELECIONADOS", registros: [] }],
    ["registro com caractere inválido", { tipoSanguineo: "A+", modo: "SELECIONADOS", registros: ["1; DROP"] }],
    ["registros acima do teto", { tipoSanguineo: "A+", modo: "SELECIONADOS", registros: Array.from({ length: MAX_DESTINATARIOS + 1 }, (_, i) => String(i)) }],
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

  it("CaptacaoError do caso de uso vira a resposta (ex.: 409 DEMO_MODE)", async () => {
    convocar.mockRejectedValue(new CaptacaoError(409, "DEMO_MODE", "Modo demonstração"));
    const res = await post({ tipoSanguineo: "A+", modo: "TODOS" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("DEMO_MODE");
  });

  it.each([
    [503, "WHATSAPP_DISABLED", undefined],
    [409, "ESTOQUE_NAO_CRITICO", { situacao: "ALERTA" }],
    [422, "SEM_DESTINATARIOS", { ignorados: 2, ignoradosPorMotivo: { COOLDOWN: 2 } }],
  ])("erro %i %s do caso de uso chega ao cliente com os extras", async (status, code, extra) => {
    convocar.mockRejectedValue(new CaptacaoError(status as 409, code, "msg", undefined, extra));
    const res = await post({ tipoSanguineo: "A+", modo: "TODOS" });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: "msg", code, ...(extra ?? {}) });
  });

  it("registros são aparados (trim) antes de ir ao caso de uso", async () => {
    await post({ tipoSanguineo: "A+", modo: "SELECIONADOS", registros: [" 12 "] });
    expect(convocar.mock.calls[0][0].registros).toEqual(["12"]);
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
      const res = await post({ tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("DEMO_MODE");
    } finally {
      delete process.env.HEMOVIDA_DEMO;
    }
  });

  it("sem Evolution configurada => 503 WHATSAPP_DISABLED", async () => {
    setWhatsAppTransport(null);
    try {
      const res = await post({ tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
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
        const res = await post({ tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("DEMO_MODE");
        expect(queryEstoque).not.toHaveBeenCalled();
        nadaGravado();
      });
    });

    it("HEMOVIDA_DEMO diferente de '1' não é demo (segue para a checagem de estoque)", async () => {
      await comTransporte(async () => {
        process.env.HEMOVIDA_DEMO = "0";
        const res = await post({ tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect((await res.json()).code).toBe("ESTOQUE_NAO_CRITICO");
      });
    });

    it.each(["Alerta", "Ideal"])("estoque %s no momento do POST => 409 ESTOQUE_NAO_CRITICO, nada gravado", async (sit) => {
      await comTransporte(async () => {
        vi.mocked(queryEstoque).mockResolvedValue(estoqueA(sit));
        const res = await post({ tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "ESTOQUE_NAO_CRITICO", situacao: sit.toUpperCase() });
        expect(queryEstoque).toHaveBeenCalledWith(8, true); // faixas da empresa do token, leitura fresca (sem cache)
        nadaGravado();
      });
    });

    it.each([
      ["nunca sincronizou", null, "HEMOVIDA_SYNC_PENDENTE"],
      ["último sucesso há mais de 24 h", new Date(Date.now() - 25 * 3_600_000), "HEMOVIDA_DADOS_DESATUALIZADOS"],
    ])("espelho de doadores %s => 503 %s antes do estoque, nada gravado", async (_l, ultimoSucessoEm, code) => {
      await comTransporte(async () => {
        prismaMock.hemovidaDoadorSyncEstado.findUnique.mockResolvedValue(ultimoSucessoEm ? { ultimoSucessoEm } : null);
        vi.mocked(queryEstoque).mockResolvedValue(estoqueA("Crítico"));
        const res = await post({ tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).toBe(503);
        expect((await res.json()).code).toBe(code);
        expect(queryEstoque).not.toHaveBeenCalled();
        nadaGravado();
      });
    });

    it("estoque crítico mas nenhum doador elegível => 422 SEM_DESTINATARIOS, nada gravado", async () => {
      await comTransporte(async () => {
        vi.mocked(queryEstoque).mockResolvedValue(estoqueA("Crítico"));
        const res = await post({ tipoSanguineo: "A+", modo: "TODOS" }, app(HemovidaConvocacaoController));
        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({ code: "SEM_DESTINATARIOS", ignorados: 0 });
        nadaGravado();
      });
    });
  });
});
