import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { createRateLimiter } from "../../../../platform/http/rateLimit.ts";
import type { HemovidaDoadorDto, HemovidaSyncStatus } from "../../domain/hemovida.ts";
import type { PreviaConvocacao } from "../../application/hemovidaConvocacao.ts";
import type { InicioSync, PedidoSync, ResultadoSync } from "../../application/hemovidaDoadoresSync.ts";
import { errorHandler } from "../../../../platform/http/errorHandler.ts";

const { createHemovidaDoadoresController } = await import("./hemovidaController.ts");

const EMPRESA_ID = 7;

const SYNC: HemovidaSyncStatus = {
  atualizadoEm: "2026-12-21T11:50:00.000Z", defasagemSegundos: 600, desatualizado: false, convocacaoBloqueada: false,
  emAndamento: false, ultimoStatus: "SUCESSO", ultimoErroCodigo: null, totalDoadores: 3, syncManualDisponivelEm: null,
};

function doador(registro: string, nome: string, tipoSanguineo: string, over: Partial<HemovidaDoadorDto> = {}): HemovidaDoadorDto {
  return {
    registro, nome, documento: "", idade: 30, tipoSanguineo,
    doacoes: 1, doacoes365: 0, ultimaDoacao: null, proximaDoacao: null,
    diasParaRetorno: null, situacao: "INTERVALO CUMPRIDO",
    telefoneOriginal: "", telefoneNumero: "", telefoneFormatado: "",
    telefoneStatus: "ok", telefoneMotivo: "", whatsapp: "5579999999999",
    contatado: false, contatadoEm: null, ...over,
  };
}

const listar = vi.fn();
const status = { status: vi.fn(async () => SYNC), frescor: vi.fn() };
const iniciar = vi.fn<(p: PedidoSync) => Promise<InicioSync>>();
const sync = { iniciar, sincronizar: vi.fn() };
const previa = vi.fn<() => Promise<PreviaConvocacao>>();
let auth: Partial<AuthContext> = {};

function makeApp(limiterMax = 100) {
  const ctl = createHemovidaDoadoresController({
    listar, status, sync, previa, syncLimiter: createRateLimiter({ windowMs: 60_000, max: limiterMax }),
  } as never);
  const a = new Hono();
  a.onError(errorHandler);
  a.use("*", async (c, next) => {
    c.set("auth" as never, { empresaId: EMPRESA_ID, userId: 42, source: "local", ...auth } as never);
    await next();
  });
  a.get("/donors", ctl.listDonors);
  a.get("/donors/contagem", ctl.contagem);
  a.get("/donors/sync", ctl.syncStatus);
  a.post("/donors/sync", ctl.syncForcar);
  a.get("/donors/csv", ctl.exportCsv);
  return a;
}

const ids = (body: { data: HemovidaDoadorDto[] }) => body.data.map((d) => d.registro);

beforeEach(() => {
  auth = {};
  listar.mockReset();
  status.status.mockClear();
  iniciar.mockReset();
  previa.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("GET /doadores (lista do espelho)", () => {
  it("contagens=1 (padrão): lê a base inteira da empresa, contadores sobre tudo, filtro/ordenação/paginação na lista, + sync", async () => {
    listar.mockResolvedValue([doador("1", "ZOE", "A+"), doador("2", "ANA", "O-"), doador("3", "BIA", "B+", { whatsapp: "" })]);
    const body = await (await makeApp().request("/donors?tipo=A%2B,O-")).json();
    expect(listar).toHaveBeenCalledWith(EMPRESA_ID);
    expect(ids(body)).toEqual(["2", "1"]);
    expect(body.counts).toMatchObject({ total: 3, prontos: 2, CUMPRIDO: 3 });
    expect(body).toMatchObject({ total: 2, page: 0, pageSize: 50, totalPages: 1, sync: SYNC });
  });

  it("contagens=0: passa os filtros para a leitura (pré-filtro no banco) e não calcula contadores", async () => {
    listar.mockResolvedValue([doador("1", "ANA", "O-")]);
    const body = await (await makeApp().request("/donors?contagens=0&tipo=O-,o%2B&situacao=INTERVALO%20CUMPRIDO&search=%20Ana%20&ddd=7a9&page=0&pageSize=10")).json();
    expect(listar).toHaveBeenCalledWith(EMPRESA_ID, { tipos: ["O-", "O+"], situacao: "INTERVALO CUMPRIDO", search: "ana", ddd: "79" });
    expect(body).toMatchObject({ counts: null, total: 1, pageSize: 10, sync: SYNC });
  });

  it("atualizar=1 é aceito e ignorado (não dispara sync nem I/O no legado)", async () => {
    listar.mockResolvedValue([]);
    expect((await makeApp().request("/donors?atualizar=1")).status).toBe(200);
    expect(iniciar).not.toHaveBeenCalled();
  });

  it("tipo inválido no CSV é ignorado; CSV só com inválidos não filtra; duplicados e minúsculas normalizados", async () => {
    listar.mockResolvedValue([doador("1", "ANA", "A+"), doador("2", "BIA", "O-"), doador("3", "CAIO", "XYZ")]);
    expect(ids(await (await makeApp().request("/donors?tipo=A%2B,FOO,O-")).json()).sort()).toEqual(["1", "2"]);
    expect((await (await makeApp().request("/donors?tipo=FOO,BAR")).json()).total).toBe(3);
    expect(ids(await (await makeApp().request(`/donors?tipo=${encodeURIComponent(" a+ , a+ ")}`)).json())).toEqual(["1"]);
  });

  it("filtros desconhecidos/ inválidos não viram 400 (situacao/telStatus/telGroup fora do domínio são ignorados)", async () => {
    listar.mockResolvedValue([doador("1", "ANA", "A+")]);
    const res = await makeApp().request("/donors?contagens=0&situacao=XPTO&telStatus=foo&telGroup=bar&page=abc&pageSize=-5");
    expect(res.status).toBe(200);
    expect(listar).toHaveBeenCalledWith(EMPRESA_ID, {});
    expect(await res.json()).toMatchObject({ page: 0, pageSize: 1 });
  });

  it("ordena por nome (pt-BR) antes de paginar; fronteira exata sem página extra", async () => {
    listar.mockResolvedValue([doador("1", "ZOE", "A+"), doador("2", "ana", "A+"), doador("3", "Bia", "A+"), doador("4", "Água", "A+")]);
    const p0 = await (await makeApp().request("/donors?pageSize=2&page=0")).json();
    expect(p0.data.map((d: HemovidaDoadorDto) => d.nome)).toEqual(["Água", "ana"]);
    const p1 = await (await makeApp().request("/donors?pageSize=2&page=1")).json();
    expect(p1).toMatchObject({ totalPages: 2, total: 4 });
  });
});

describe("GET /doadores/contagem (diálogo de convocação, uma chamada)", () => {
  const PREVIA: PreviaConvocacao = {
    tipoSanguineo: "A-", mensagemExemplo: "Olá, Maria! ...", tiposCompativeis: ["A-", "O-"],
    porTipo: [
      { tipoSanguineo: "A-", aptos: 2, semWhatsapp: 1, bloqueados: 0, emCooldown: 0, elegiveis: 1 },
      { tipoSanguineo: "O-", aptos: 1, semWhatsapp: 0, bloqueados: 0, emCooldown: 0, elegiveis: 1 },
    ],
    total: { tipoSanguineo: "A-", aptos: 3, semWhatsapp: 1, bloqueados: 0, emCooldown: 0, elegiveis: 2, limite: 0 },
  };

  it("prévia da empresa do token + status do sync", async () => {
    previa.mockResolvedValue(PREVIA);
    const res = await makeApp().request("/donors/contagem?tipoSanguineo=A-");
    expect(res.status).toBe(200);
    expect(previa).toHaveBeenCalledWith({ empresaId: EMPRESA_ID, tipoSanguineo: "A-" });
    expect(await res.json()).toEqual({ ...PREVIA, sync: SYNC });
  });

  it.each(["", "?tipoSanguineo=C%2B", "?tipoSanguineo=A-&x=1"])("query inválida (%s) => 400", async (q) => {
    expect((await makeApp().request(`/donors/contagem${q}`)).status).toBe(400);
    expect(previa).not.toHaveBeenCalled();
  });
});

describe("/doadores/sync", () => {
  const RESULT: ResultadoSync = { execucaoId: 9n, status: "SUCESSO", contadores: {}, erroCodigo: null };

  it("GET devolve o status", async () => {
    expect(await (await makeApp().request("/donors/sync")).json()).toEqual(SYNC);
  });

  it("POST: 202 e a rodada segue fora do request; usuário local vai para o log, barramento não", async () => {
    const executar = vi.fn(async () => RESULT);
    iniciar.mockResolvedValue({ iniciado: true, execucaoId: 9n, executar });
    const res = await makeApp().request("/donors/sync", { method: "POST" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ execucaoId: "9", emAndamento: true });
    expect(iniciar).toHaveBeenCalledWith({ origem: "MANUAL", userId: 42, empresaId: EMPRESA_ID });
    expect(executar).toHaveBeenCalledTimes(1);

    auth = { source: "barramento" as const };
    await makeApp().request("/donors/sync", { method: "POST" });
    expect(iniciar.mock.calls[1][0]).toMatchObject({ userId: null });
  });

  it("POST: falha inesperada da rodada em segundo plano só é logada pelo código", async () => {
    iniciar.mockResolvedValue({ iniciado: true, execucaoId: 9n, executar: async () => { throw Object.assign(new Error("senha=123"), { code: "EPIPE" }); } });
    expect((await makeApp().request("/donors/sync", { method: "POST" })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 0));
    const log = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(log).toContain("EPIPE");
    expect(log).not.toContain("senha");
  });

  it("POST: 409 se já há rodada em andamento", async () => {
    iniciar.mockResolvedValue({ iniciado: false, motivo: "EM_ANDAMENTO" });
    const res = await makeApp().request("/donors/sync", { method: "POST" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SYNC_EM_ANDAMENTO");
  });

  it("POST: 429 com Retry-After no cooldown do banco (vale entre réplicas)", async () => {
    const disponivelEm = new Date(Date.now() + 120_000);
    iniciar.mockResolvedValue({ iniciado: false, motivo: "COOLDOWN", disponivelEm });
    const res = await makeApp().request("/donors/sync", { method: "POST" });
    expect(res.status).toBe(429);
    const retry = Number(res.headers.get("Retry-After"));
    expect(retry).toBeGreaterThanOrEqual(119);
    expect(retry).toBeLessThanOrEqual(120);
    expect(await res.json()).toMatchObject({ code: "SYNC_COOLDOWN", disponivelEm: disponivelEm.toISOString() });
  });

  it("POST: 429 pelo limiter por usuário antes de tocar no banco", async () => {
    iniciar.mockResolvedValue({ iniciado: false, motivo: "EM_ANDAMENTO" });
    const app = makeApp(1);
    expect((await app.request("/donors/sync", { method: "POST" })).status).toBe(409);
    const res = await app.request("/donors/sync", { method: "POST" });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(iniciar).toHaveBeenCalledTimes(1);
  });
});

describe("GET /doadores/exportar.csv", () => {
  it("CSV (BOM + cabeçalho) da base inteira da empresa, sem documento", async () => {
    listar.mockResolvedValue([doador("1", "ANA", "A+", { telefoneFormatado: "(79) 99999-9999", diasParaRetorno: -3 })]);
    const res = await makeApp().request("/donors/csv");
    const bytes = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    expect(listar).toHaveBeenCalledWith(EMPRESA_ID);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // BOM UTF-8 (Excel)
    expect(text).toContain("registro;nome;tipo;doacoes;ultimaDoacao;proximaDoacao;dias;situacao;telefone;status;contatado\r\n");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(text).toContain('"1";"ANA";"A+";"1";"";"";"-3";"INTERVALO CUMPRIDO";"(79) 99999-9999";"ok";"nao"');
    expect(text).not.toMatch(/documento/i);
  });

  it("escapa aspas internas e neutraliza fórmula (= + - @ TAB CR) em todas as colunas de texto", async () => {
    listar.mockResolvedValue([
      doador("1", 'ANA "BIA" SILVA', "A+"),
      doador("2", '=HYPERLINK("http://x","clique")', "O-", { telefoneFormatado: "+55 79 99999-9999" }),
      doador("@3", "-JOAO", "B+"),
    ]);
    const text = new TextDecoder().decode(await (await makeApp().request("/donors/csv")).arrayBuffer());
    const [, l1, l2, l3] = text.split("\r\n");
    expect(l1.split(";")[1]).toBe('"ANA ""BIA"" SILVA"');
    expect(l2.split(";").slice(0, 2)).toEqual(['"2"', '"\'=HYPERLINK(""http://x"",""clique"")"']);
    expect(l2).toContain('"\'+55 79 99999-9999"');
    expect(l3.split(";").slice(0, 2)).toEqual(['"\'@3"', '"\'-JOAO"']);
  });
});

describe("csvCell", () => {
  it("aspas sempre; aspas internas duplicadas; prefixo ' em texto que vira fórmula; número sem prefixo; nulo vazio", async () => {
    const { csvCell } = await import("./hemovidaController.ts");
    expect(csvCell("ANA")).toBe('"ANA"');
    expect(csvCell('A"B')).toBe('"A""B"');
    for (const p of ["=", "+", "-", "@", "\t", "\r"]) expect(csvCell(`${p}1`)).toBe(`"'${p}1"`);
    expect(csvCell("a=b")).toBe('"a=b"');
    expect(csvCell(-3)).toBe('"-3"');
    expect(csvCell(null)).toBe('""');
    expect(csvCell(undefined)).toBe('""');
  });
});
