import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EstoqueSanguineoRow } from "../domain/estoque.ts";
import { TEMPLATE_CONVOCACAO, montarMensagem, type DoadorConvocavel } from "../domain/hemovidaConvocacao.ts";
import { CaptacaoError } from "./captacaoErrors.ts";
import { agendaIndisponivel } from "./convocacaoAgenda.ts";
import { NOME_EXEMPLO, createConvocar, createPreviaConvocacao, type ConvocarDeps, type ParametrosFila } from "./hemovidaConvocacao.ts";
import type { ConvocacaoRepository } from "./hemovidaConvocacaoPorts.ts";
import { fakeHasher } from "../../../test/convocacaoRespostaFakes.ts";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const DAY = 86_400_000;

const linha = (grupoabo: string, fatorrh: string, situacao: string, estoque = 3) =>
  ({ grupoabo, fatorrh, situacao, estoque, minimo: 10, ideal: 20, updated: null, cobertura: null }) as unknown as EstoqueSanguineoRow;

const doador = (registro: string, over: Partial<DoadorConvocavel> = {}): DoadorConvocavel => ({
  registro,
  nome: "ANA SOUZA",
  tipoSanguineo: "A+",
  situacao: "INTERVALO CUMPRIDO",
  whatsapp: "5579999990000",
  doacoes: 0,
  doacoes365: 0,
  ...over,
});

function fakeRepo(): ConvocacaoRepository & { criarLote: ReturnType<typeof vi.fn>; convocadosDesde: ReturnType<typeof vi.fn> } {
  return {
    criarLote: vi.fn(async () => ({ id: 77 as number | null, emCooldown: [] as string[] })),
    convocadosDesde: vi.fn(async () => new Set<string>()),
    listar: vi.fn(),
    detalhe: vi.fn(),
    claim: vi.fn(),
    countSentOrSendingSince: vi.fn(),
    failExhaustedStale: vi.fn(),
    marcarEnviado: vi.fn(),
    marcarRetry: vi.fn(),
    marcarFalha: vi.fn(),
  } as any;
}

let repo: ReturnType<typeof fakeRepo>;
let deps: ConvocarDeps;
let estoque: EstoqueSanguineoRow[];
let doadores: DoadorConvocavel[];
/** Chaves no bloqueio global (o fakeHasher gera `k:<digitos>` e, da rotação, `old:<digitos>`). */
let bloqueadas: Set<string>;

beforeEach(() => {
  repo = fakeRepo();
  estoque = [linha("A", "POS", "Crítico", 4), linha("O", "NEG", "Ideal", 40)];
  doadores = [doador("1"), doador("2", { tipoSanguineo: "O-", nome: "BRUNO LIMA" }), doador("3", { tipoSanguineo: "B+" })];
  bloqueadas = new Set();
  deps = {
    estoque: { ler: vi.fn(async () => estoque) },
    doadores: { listar: vi.fn(async () => doadores) },
    hemocentro: { nome: vi.fn(async () => "Hemose") },
    templates: { convocacao: vi.fn(async () => null) },
    agendas: { exigir: vi.fn(async () => ({}) as never) },
    repo,
    clock: { now: () => NOW },
    cooldownDias: () => 7,
    espelho: { frescor: vi.fn(async () => ({ bloqueio: null })) },
    whatsappHabilitado: () => true,
    demo: () => false,
    hasher: fakeHasher,
    bloqueios: { bloqueadas: vi.fn(async (chaves: readonly string[]) => new Set(chaves.filter((c) => bloqueadas.has(c)))) },
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const input = (over: Record<string, unknown> = {}) => ({
  empresaId: 5,
  userId: 9,
  tipoSanguineo: "A+",
  modo: "SELECIONADOS" as const,
  registros: ["1", "2", "3"],
  agendaId: 31,
  ...over,
});

async function erro(p: Promise<unknown>): Promise<CaptacaoError> {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(CaptacaoError);
  return e as CaptacaoError;
}

describe("createConvocar", () => {
  it("valida, grava convocação + envios (telefone do cadastro, texto interpolado) e responde o resumo", async () => {
    const r = await createConvocar(deps)(input());
    expect(r).toEqual({ id: 77, totalDestinatarios: 2, ignorados: 1, ignoradosPorMotivo: { TIPO_INCOMPATIVEL: 1 } });
    expect(deps.estoque.ler).toHaveBeenCalledWith(5); // faixas da empresa da convocação
    expect(repo.convocadosDesde).toHaveBeenCalledWith(5, new Date(NOW.getTime() - 7 * DAY));
    const [conv, envios] = repo.criarLote.mock.calls[0];
    expect(conv).toEqual({
      empresaOperadoraId: 5,
      tipoSanguineo: "A+",
      situacaoEstoque: "CRITICO",
      quantidadeEstoque: 4,
      modo: "SELECIONADOS",
      template: TEMPLATE_CONVOCACAO,
      criadoPorUserId: 9,
      agendaId: 31,
    });
    expect(deps.agendas.exigir).toHaveBeenCalledWith(5, 31); // agenda conferida na empresa do pedido
    expect(envios).toHaveLength(2);
    expect(envios[0]).toMatchObject({ registro: "1", telefone: "5579999990000" });
    expect(envios[0].texto).toContain("Olá, Ana!");
    expect(envios[1].texto).toContain("Olá, Bruno!");
    expect(envios[1].texto).toContain("do Hemose");
    // SELECIONADOS: o espelho é lido só pelos registros pedidos
    expect(deps.doadores.listar).toHaveBeenCalledWith(5, { registros: ["1", "2", "3"] });
    expect(deps.hemocentro.nome).toHaveBeenCalledWith(5);
  });

  it("modo TODOS ignora a lista e usa o universo compatível", async () => {
    const r = await createConvocar(deps)(input({ modo: "TODOS", registros: undefined }));
    expect(r.totalDestinatarios).toBe(2);
    expect(repo.criarLote.mock.calls[0][0].modo).toBe("TODOS");
    // TODOS: o espelho é lido já filtrado pelos tipos compatíveis e aptos (SQL)
    expect(deps.doadores.listar).toHaveBeenCalledWith(5, { tipos: ["A+", "A-", "O+", "O-"], apenasAptos: true });
  });

  it("cooldown: doador convocado recentemente fica de fora", async () => {
    repo.convocadosDesde.mockResolvedValue(new Set(["1"]));
    const r = await createConvocar(deps)(input());
    expect(r.ignoradosPorMotivo).toEqual({ TIPO_INCOMPATIVEL: 1, COOLDOWN: 1 });
  });

  describe("reconferência do cooldown dentro do lock do criarLote (corrida entre requisições)", () => {
    it("passa ao repositório o início da janela de cooldown (mesma da seleção)", async () => {
      await createConvocar(deps)(input());
      expect(repo.criarLote.mock.calls[0][2]).toEqual(new Date(NOW.getTime() - 7 * DAY));
    });

    it("doador convocado por outra requisição no meio do caminho sai como COOLDOWN no resumo", async () => {
      repo.criarLote.mockResolvedValue({ id: 77, emCooldown: ["1"] });
      const r = await createConvocar(deps)(input());
      expect(r).toEqual({ id: 77, totalDestinatarios: 1, ignorados: 2, ignoradosPorMotivo: { TIPO_INCOMPATIVEL: 1, COOLDOWN: 1 } });
    });

    it("todos já convocados pela outra requisição (nada gravado) => 422 SEM_DESTINATARIOS com o COOLDOWN", async () => {
      repo.convocadosDesde.mockResolvedValue(new Set(["2"]));
      repo.criarLote.mockResolvedValue({ id: null, emCooldown: ["1"] });
      const e = await erro(createConvocar(deps)(input()));
      expect(e.status).toBe(422);
      expect(e.code).toBe("SEM_DESTINATARIOS");
      expect(e.extra).toEqual({ ignorados: 3, ignoradosPorMotivo: { TIPO_INCOMPATIVEL: 1, COOLDOWN: 2 } });
    });
  });

  it("EMERGENCIA também pode convocar", async () => {
    estoque = [linha("A", "POS", "Emergência", 1)];
    await createConvocar(deps)(input());
    expect(repo.criarLote.mock.calls[0][0].situacaoEstoque).toBe("EMERGENCIA");
  });

  it("modo demo => 409 DEMO_MODE, sem tocar em nada", async () => {
    deps.demo = () => true;
    const e = await erro(createConvocar(deps)(input()));
    expect([e.status, e.code]).toEqual([409, "DEMO_MODE"]);
    expect(deps.estoque.ler).not.toHaveBeenCalled();
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("WhatsApp desligado => 503 WHATSAPP_DISABLED", async () => {
    deps.whatsappHabilitado = () => false;
    const e = await erro(createConvocar(deps)(input()));
    expect([e.status, e.code]).toEqual([503, "WHATSAPP_DISABLED"]);
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("estoque fora do ar => 503 ESTOQUE_INDISPONIVEL", async () => {
    deps.estoque.ler = vi.fn(async () => {
      throw new Error("ECONNREFUSED 10.0.0.1");
    });
    const e = await erro(createConvocar(deps)(input()));
    expect([e.status, e.code]).toEqual([503, "ESTOQUE_INDISPONIVEL"]);
  });

  it.each([
    ["ALERTA", "Alerta"],
    ["IDEAL", "Ideal"],
  ])("estoque não crítico (%s) não bloqueia mais a convocação", async (_l, situacao) => {
    estoque = [linha("A", "POS", situacao)];
    const r = await createConvocar(deps)(input());
    expect(r.id).toBe(77);
    expect(repo.criarLote).toHaveBeenCalled();
  });

  it("tipo sem nenhuma linha de estoque => 409 ESTOQUE_NAO_CRITICO", async () => {
    estoque = [linha("B", "POS", "Crítico")];
    const e = await erro(createConvocar(deps)(input()));
    expect([e.status, e.code]).toEqual([409, "ESTOQUE_NAO_CRITICO"]);
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("ninguém elegível => 422 SEM_DESTINATARIOS com os motivos, sem gravar", async () => {
    const e = await erro(createConvocar(deps)(input({ registros: ["3", "999"] })));
    expect([e.status, e.code]).toEqual([422, "SEM_DESTINATARIOS"]);
    expect(e.extra).toEqual({ ignorados: 2, ignoradosPorMotivo: { TIPO_INCOMPATIVEL: 1, NAO_ENCONTRADO: 1 } });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("TODOS com todos os compatíveis em cooldown => 422 SEM_DESTINATARIOS (COOLDOWN), sem gravar", async () => {
    repo.convocadosDesde.mockResolvedValue(new Set(["1", "2"]));
    const e = await erro(createConvocar(deps)(input({ modo: "TODOS", registros: undefined })));
    expect([e.status, e.code]).toEqual([422, "SEM_DESTINATARIOS"]);
    expect(e.extra).toEqual({ ignorados: 2, ignoradosPorMotivo: { COOLDOWN: 2 } });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("empresa sem nenhum doador => 422 SEM_DESTINATARIOS", async () => {
    doadores = [];
    const e = await erro(createConvocar(deps)(input({ modo: "TODOS", registros: undefined })));
    expect([e.status, e.code]).toEqual([422, "SEM_DESTINATARIOS"]);
    expect(e.extra).toEqual({ ignorados: 0, ignoradosPorMotivo: {} });
  });

  it("deduplicação: registro repetido no pedido gera UM envio", async () => {
    const r = await createConvocar(deps)(input({ registros: ["1", "1", "2", "1"] }));
    expect(r.totalDestinatarios).toBe(2);
    expect(r.ignoradosPorMotivo).toEqual({ DUPLICADO: 2 });
    expect(repo.criarLote.mock.calls[0][1].map((e: { registro: string }) => e.registro)).toEqual(["1", "2"]);
  });

  it("o tipo crítico de OUTRO tipo não impede convocar o tipo ideal (A+ crítico, pedido O- ideal => segue)", async () => {
    const r = await createConvocar(deps)(input({ tipoSanguineo: "O-", modo: "TODOS", registros: undefined }));
    expect(r.id).toBe(77);
  });
});

describe("createConvocar: convite individual", () => {
  const individual = (over: Record<string, unknown> = {}) => input({ registros: ["1"], individual: true, ...over });

  it("não consulta o estoque e grava o snapshot DESCONHECIDA/0", async () => {
    const r = await createConvocar(deps)(individual());
    expect(r).toEqual({ id: 77, totalDestinatarios: 1, ignorados: 0, ignoradosPorMotivo: {} });
    expect(deps.estoque.ler).not.toHaveBeenCalled();
    expect(repo.criarLote.mock.calls[0][0]).toMatchObject({ situacaoEstoque: "DESCONHECIDA", quantidadeEstoque: 0, modo: "SELECIONADOS" });
  });

  it("estoque fora do ar não afeta o convite individual", async () => {
    deps.estoque.ler = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await createConvocar(deps)(individual());
    expect(repo.criarLote).toHaveBeenCalled();
  });

  it("aceita doador ainda no intervalo (convite antecipado)", async () => {
    doadores = [doador("1", { situacao: "PROXIMO DO RETORNO" })];
    const r = await createConvocar(deps)(individual());
    expect(r.totalDestinatarios).toBe(1);
  });

  it("sem a flag, o mesmo doador fora do intervalo => 422 SEM_DESTINATARIOS (NAO_APTO)", async () => {
    doadores = [doador("1", { situacao: "PROXIMO DO RETORNO" })];
    const e = await erro(createConvocar(deps)(input({ registros: ["1"] })));
    expect([e.status, e.code]).toEqual([422, "SEM_DESTINATARIOS"]);
    expect(e.extra).toEqual({ ignorados: 1, ignoradosPorMotivo: { NAO_APTO: 1 } });
  });

  it("cooldown continua bloqueando o convite individual", async () => {
    repo.convocadosDesde.mockResolvedValue(new Set(["1"]));
    const e = await erro(createConvocar(deps)(individual()));
    expect([e.status, e.code]).toEqual([422, "SEM_DESTINATARIOS"]);
    expect(e.extra).toEqual({ ignorados: 1, ignoradosPorMotivo: { COOLDOWN: 1 } });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("doador no bloqueio global (pediu PARAR) continua barrado no convite individual: 422 BLOQUEADO, nada gravado", async () => {
    doadores = [doador("1", { situacao: "AGUARDANDO INTERVALO" })];
    bloqueadas = new Set(["k:5579999990000"]);
    const e = await erro(createConvocar(deps)(individual()));
    expect([e.status, e.code]).toEqual([422, "SEM_DESTINATARIOS"]);
    expect(e.extra).toEqual({ ignorados: 1, ignoradosPorMotivo: { BLOQUEADO: 1 } });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("doador sem WhatsApp no espelho: 422 SEM_WHATSAPP (o bypass é só do intervalo)", async () => {
    doadores = [doador("1", { situacao: "PROXIMO DO RETORNO", whatsapp: "" })];
    const e = await erro(createConvocar(deps)(individual()));
    expect(e.extra).toEqual({ ignorados: 1, ignoradosPorMotivo: { SEM_WHATSAPP: 1 } });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("registro fora da empresa do token: 422 NAO_ENCONTRADO (o espelho é lido só na empresa do pedido)", async () => {
    doadores = [];
    const e = await erro(createConvocar(deps)(individual({ registros: ["999"] })));
    expect(e.extra).toEqual({ ignorados: 1, ignoradosPorMotivo: { NAO_ENCONTRADO: 1 } });
    expect(deps.doadores.listar).toHaveBeenCalledWith(5, { registros: ["999"] });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("agenda indisponível também barra o convite individual (antes de ler doadores), nada gravado", async () => {
    deps.agendas.exigir = vi.fn(async () => {
      throw agendaIndisponivel("INATIVA");
    });
    const e = await erro(createConvocar(deps)(individual()));
    expect([e.status, e.code]).toEqual([422, "AGENDA_INDISPONIVEL"]);
    expect(deps.doadores.listar).not.toHaveBeenCalled();
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it.each([
    ["espelho nunca sincronizado", () => (deps.espelho.frescor = vi.fn(async () => ({ bloqueio: "NUNCA" as const }))), 503, "HEMOVIDA_SYNC_PENDENTE"],
    ["WhatsApp desligado", () => (deps.whatsappHabilitado = () => false), 503, "WHATSAPP_DISABLED"],
    ["modo demo", () => (deps.demo = () => true), 409, "DEMO_MODE"],
  ])("guardas de ambiente valem no convite individual: %s", async (_l, arrange, status, code) => {
    arrange();
    const e = await erro(createConvocar(deps)(individual()));
    expect([e.status, e.code]).toEqual([status, code]);
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("envio gravado com o texto padrão neutro e a chave HMAC do telefone (worker rechecará bloqueio e abrirá a conversa)", async () => {
    doadores = [doador("1", { situacao: "PROXIMO DO RETORNO" })];
    await createConvocar(deps)(individual());
    const [conv, envios] = repo.criarLote.mock.calls[0];
    expect(conv).toMatchObject({ template: TEMPLATE_CONVOCACAO, agendaId: 31, criadoPorUserId: 9, empresaOperadoraId: 5 });
    expect(envios).toEqual([
      expect.objectContaining({ registro: "1", telefone: "5579999990000", telefoneChave: expect.any(String), texto: montarMensagem("ANA SOUZA", "A+", "Hemose", null) }),
    ]);
    expect(envios[0].texto).not.toMatch(/cr[ií]tico|j[aá] pode doar/i);
  });

  it.each([
    ["modo TODOS", { modo: "TODOS", registros: undefined }],
    ["mais de 1 registro", { registros: ["1", "2"] }],
    ["sem registros", { registros: undefined }],
  ])("%s => 422 CONVITE_INDIVIDUAL_INVALIDO, nada lido nem gravado", async (_l, over) => {
    const e = await erro(createConvocar(deps)(individual(over)));
    expect([e.status, e.code]).toEqual([422, "CONVITE_INDIVIDUAL_INVALIDO"]);
    expect(deps.estoque.ler).not.toHaveBeenCalled();
    expect(deps.doadores.listar).not.toHaveBeenCalled();
    expect(repo.criarLote).not.toHaveBeenCalled();
  });
});

describe("createConvocar: ordem das guardas (nada é lido/gravado antes delas)", () => {
  it("demo tem precedência sobre WhatsApp desligado: 409 DEMO_MODE e nenhuma leitura", async () => {
    deps.demo = () => true;
    deps.whatsappHabilitado = () => false;
    const e = await erro(createConvocar(deps)(input()));
    expect([e.status, e.code]).toEqual([409, "DEMO_MODE"]);
    expect(deps.doadores.listar).not.toHaveBeenCalled();
    expect(repo.convocadosDesde).not.toHaveBeenCalled();
    expect(deps.hemocentro.nome).not.toHaveBeenCalled();
  });

  it("WhatsApp desligado: não consulta estoque nem doadores", async () => {
    deps.whatsappHabilitado = () => false;
    await erro(createConvocar(deps)(input()));
    expect(deps.estoque.ler).not.toHaveBeenCalled();
    expect(deps.doadores.listar).not.toHaveBeenCalled();
  });

  it("tipo sem estoque: devolve a situação atual e não lê doadores (sem PII à toa)", async () => {
    estoque = [linha("B", "POS", "Crítico")];
    const e = await erro(createConvocar(deps)(input()));
    expect(e.extra).toEqual({ situacao: "DESCONHECIDA" });
    expect(deps.doadores.listar).not.toHaveBeenCalled();
    expect(repo.convocadosDesde).not.toHaveBeenCalled();
  });

  it("estoque fora do ar: log só com o código (sem host/mensagem crua) e nada gravado", async () => {
    deps.estoque.ler = vi.fn(async () => {
      throw Object.assign(new Error("ECONNREFUSED 10.0.0.1:3306"), { code: "ECONNREFUSED" });
    });
    await erro(createConvocar(deps)(input()));
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("10.0.0.1");
    expect(repo.criarLote).not.toHaveBeenCalled();
  });
});

describe("createConvocar: agenda do link (agendaId)", () => {
  it.each(["NAO_ENCONTRADA", "INATIVA", "CAMPANHA_FECHADA", "FORA_DA_JANELA"] as const)(
    "agenda %s: 422 AGENDA_INDISPONIVEL com o motivo e o campo; nada lido do estoque/doadores nem gravado",
    async (motivo) => {
      deps.agendas.exigir = vi.fn(async () => {
        throw agendaIndisponivel(motivo);
      });
      const e = await erro(createConvocar(deps)(input()));
      expect([e.status, e.code]).toEqual([422, "AGENDA_INDISPONIVEL"]);
      expect(e.extra).toEqual({ motivo });
      expect(e.fields).toEqual({ agendaId: expect.any(String) });
      expect(deps.estoque.ler).not.toHaveBeenCalled();
      expect(deps.doadores.listar).not.toHaveBeenCalled();
      expect(repo.criarLote).not.toHaveBeenCalled();
    },
  );

  it("a agenda é validada depois das guardas de ambiente (demo/WhatsApp/espelho)", async () => {
    deps.whatsappHabilitado = () => false;
    await erro(createConvocar(deps)(input()));
    expect(deps.agendas.exigir).not.toHaveBeenCalled();
  });
});

describe("createConvocar: cooldown (janela de N dias contra o histórico de envios)", () => {
  // Simula o contrato do repositório: devolve quem tem envio com createdAt >= desde (ver HemovidaConvocacaoRepository.test).
  const comHistorico = (diasAtras: number) =>
    repo.convocadosDesde.mockImplementation(async (_empresa: number, desde: Date) => {
      const createdAt = new Date(NOW.getTime() - diasAtras * DAY);
      return new Set(createdAt >= desde ? ["1"] : []);
    });

  it.each([
    [6, false],
    [7, false], // exatamente na borda (gte): ainda em cooldown
    [8, true],
  ])("doador convocado há %i dias => entra no lote? %s", async (dias, entra) => {
    comHistorico(dias);
    const r = await createConvocar(deps)(input({ registros: ["1", "2"] }));
    const registros = repo.criarLote.mock.calls[0][1].map((e: { registro: string }) => e.registro);
    expect(registros.includes("1")).toBe(entra);
    expect(registros).toContain("2");
    expect(r.ignoradosPorMotivo.COOLDOWN ?? 0).toBe(entra ? 0 : 1);
  });

  it("cooldown configurável: a janela segue cooldownDias()", async () => {
    deps.cooldownDias = () => 30;
    await createConvocar(deps)(input());
    expect(repo.convocadosDesde).toHaveBeenCalledWith(5, new Date(NOW.getTime() - 30 * DAY));
  });
});

describe("createConvocar: isolamento por empresa", () => {
  const EMPRESA_A = 5;
  const EMPRESA_B = 6;

  beforeEach(() => {
    const porEmpresa: Record<number, DoadorConvocavel[]> = {
      [EMPRESA_A]: [doador("1"), doador("2", { tipoSanguineo: "O-" })],
      [EMPRESA_B]: [doador("B1", { whatsapp: "5511988887777" }), doador("B2")],
    };
    deps.doadores.listar = vi.fn(async (empresaId: number) => porEmpresa[empresaId] ?? []);
  });

  it("registros de outra empresa são ignorados (NAO_ENCONTRADO) e não geram envio", async () => {
    const r = await createConvocar(deps)(input({ empresaId: EMPRESA_A, registros: ["1", "B1", "B2"] }));
    expect(r.totalDestinatarios).toBe(1);
    expect(r.ignoradosPorMotivo).toEqual({ NAO_ENCONTRADO: 2 });
    const [conv, envios] = repo.criarLote.mock.calls[0];
    expect(conv.empresaOperadoraId).toBe(EMPRESA_A);
    expect(envios.map((e: { registro: string }) => e.registro)).toEqual(["1"]);
    expect(JSON.stringify(envios)).not.toContain("5511988887777");
  });

  it("pedido só com registros de outra empresa => 422 SEM_DESTINATARIOS, nada gravado", async () => {
    const e = await erro(createConvocar(deps)(input({ empresaId: EMPRESA_A, registros: ["B1", "B2"] })));
    expect([e.status, e.code]).toEqual([422, "SEM_DESTINATARIOS"]);
    expect(e.extra).toEqual({ ignorados: 2, ignoradosPorMotivo: { NAO_ENCONTRADO: 2 } });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("TODOS só alcança os doadores da empresa do token; cooldown e hemocentro também são da empresa", async () => {
    await createConvocar(deps)(input({ empresaId: EMPRESA_B, modo: "TODOS", registros: undefined }));
    expect(deps.doadores.listar).toHaveBeenCalledWith(EMPRESA_B, expect.anything());
    expect(deps.doadores.listar).not.toHaveBeenCalledWith(EMPRESA_A, expect.anything());
    expect(repo.convocadosDesde.mock.calls[0][0]).toBe(EMPRESA_B);
    expect(deps.hemocentro.nome).toHaveBeenCalledWith(EMPRESA_B);
    const [conv, envios] = repo.criarLote.mock.calls[0];
    expect(conv.empresaOperadoraId).toBe(EMPRESA_B);
    expect(envios.map((e: { registro: string }) => e.registro).sort()).toEqual(["B1", "B2"]);
  });
});

describe("createConvocar: frescor do espelho de doadores", () => {
  it.each([
    ["NUNCA", "HEMOVIDA_SYNC_PENDENTE"],
    ["VENCIDO", "HEMOVIDA_DADOS_DESATUALIZADOS"],
  ] as const)("espelho %s => 503 %s antes de ler estoque/doadores, nada gravado", async (bloqueio, code) => {
    deps.espelho.frescor = vi.fn(async () => ({ bloqueio }));
    const e = await erro(createConvocar(deps)(input()));
    expect([e.status, e.code]).toEqual([503, code]);
    expect(deps.estoque.ler).not.toHaveBeenCalled();
    expect(deps.doadores.listar).not.toHaveBeenCalled();
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("demo e WhatsApp desligado continuam com precedência (nem consulta o frescor)", async () => {
    deps.demo = () => true;
    expect((await erro(createConvocar(deps)(input()))).code).toBe("DEMO_MODE");
    deps.demo = () => false;
    deps.whatsappHabilitado = () => false;
    expect((await erro(createConvocar(deps)(input()))).code).toBe("WHATSAPP_DISABLED");
    expect(deps.espelho.frescor).not.toHaveBeenCalled();
  });
});

describe("createPreviaConvocacao (contagem do diálogo = mesma seleção do envio)", () => {
  it("por tipo compatível: aptos, sem WhatsApp, em cooldown e elegíveis; total soma tudo; não grava nem exige WhatsApp", async () => {
    doadores = [
      doador("1"), doador("2", { whatsapp: "" }), doador("3", { tipoSanguineo: "O-" }), doador("4", { tipoSanguineo: "O-" }),
      doador("5", { tipoSanguineo: "O+", situacao: "PROXIMO DO RETORNO" }), doador("6", { tipoSanguineo: "B+" }),
    ];
    repo.convocadosDesde.mockResolvedValue(new Set(["4"]));
    deps.whatsappHabilitado = () => false;
    const p = await createPreviaConvocacao(deps)({ empresaId: 5, tipoSanguineo: "A+" });
    expect(deps.doadores.listar).toHaveBeenCalledWith(5, { tipos: ["A+", "A-", "O+", "O-"], apenasAptos: true });
    expect(repo.convocadosDesde).toHaveBeenCalledWith(5, new Date(NOW.getTime() - 7 * DAY));
    expect(p.tiposCompativeis).toEqual(["A+", "A-", "O+", "O-"]);
    expect(p.mensagemExemplo).toBe(montarMensagem(NOME_EXEMPLO, "A+", "Hemose"));
    expect(p.mensagemExemplo).toContain("Olá, Maria!");
    expect(p.mensagemExemplo).not.toMatch(/Ana|Bruno/); // nunca o nome de um doador real
    expect(deps.hemocentro.nome).toHaveBeenCalledWith(5);
    expect(p.porTipo).toEqual([
      { tipoSanguineo: "A+", aptos: 2, semWhatsapp: 1, bloqueados: 0, emCooldown: 0, elegiveis: 1 },
      { tipoSanguineo: "A-", aptos: 0, semWhatsapp: 0, bloqueados: 0, emCooldown: 0, elegiveis: 0 },
      { tipoSanguineo: "O+", aptos: 0, semWhatsapp: 0, bloqueados: 0, emCooldown: 0, elegiveis: 0 },
      { tipoSanguineo: "O-", aptos: 2, semWhatsapp: 0, bloqueados: 0, emCooldown: 1, elegiveis: 1 },
    ]);
    expect(p.total).toEqual({ tipoSanguineo: "A+", aptos: 4, semWhatsapp: 1, bloqueados: 0, emCooldown: 1, elegiveis: 2, limite: 0 });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("teto de destinatários: elegíveis param no máximo e o excedente vai em `limite` (igual ao envio real)", async () => {
    doadores = Array.from({ length: 503 }, (_, i) => doador(String(i + 1)));
    const p = await createPreviaConvocacao(deps)({ empresaId: 5, tipoSanguineo: "A+" });
    expect(p.total).toMatchObject({ aptos: 503, elegiveis: 500, limite: 3 });
  });

  it("tipo desconhecido: nenhum tipo compatível, tudo zero", async () => {
    const p = await createPreviaConvocacao(deps)({ empresaId: 5, tipoSanguineo: "X" });
    expect(p.porTipo).toEqual([]);
    expect(p.total).toMatchObject({ aptos: 0, elegiveis: 0 });
  });
});

describe("DDD prioritário (mesma seleção no envio real e na prévia)", () => {
  // 3 aptos do mesmo tipo; o de DDD 11 tem menos doações, mas o DDD prioritário o põe na frente da fila.
  const fila = () => [
    doador("1", { whatsapp: "5579999990001", doacoes: 9 }),
    doador("2", { whatsapp: "5511999990002", doacoes: 0 }),
    doador("3", { whatsapp: "5579999990003", doacoes: 5 }),
  ];

  it("envio: o DDD prioritário (async) vai na frente da fila; sem a dep, ordem só por doações", async () => {
    doadores = fila();
    deps.dddPrioritario = vi.fn(async () => "11");
    await createConvocar(deps)(input({ modo: "TODOS", registros: undefined }));
    expect(repo.criarLote.mock.calls[0][1].map((e: { registro: string }) => e.registro)).toEqual(["2", "1", "3"]);

    repo.criarLote.mockClear();
    delete deps.dddPrioritario;
    await createConvocar(deps)(input({ modo: "TODOS", registros: undefined }));
    expect(repo.criarLote.mock.calls[0][1].map((e: { registro: string }) => e.registro)).toEqual(["1", "3", "2"]);
  });

  it("prévia: o DDD prioritário decide quem cabe no teto (mesma ordem do envio)", async () => {
    // 499 do mesmo tipo + 2 compatíveis disputando a última vaga: sem DDD vence quem doou mais (O+); com DDD 11 vence o O-.
    doadores = [
      ...Array.from({ length: 499 }, (_, i) => doador(String(i + 1), { whatsapp: "5579999990000", doacoes: 3 })),
      doador("OP", { tipoSanguineo: "O+", whatsapp: "5579999990000", doacoes: 9 }),
      doador("ON", { tipoSanguineo: "O-", whatsapp: "5511999990000", doacoes: 0 }),
    ];
    const elegiveis = (p: Awaited<ReturnType<ReturnType<typeof createPreviaConvocacao>>>, t: string) =>
      p.porTipo.find((x) => x.tipoSanguineo === t)?.elegiveis;
    const semDdd = await createPreviaConvocacao(deps)({ empresaId: 5, tipoSanguineo: "A+" });
    expect([elegiveis(semDdd, "O+"), elegiveis(semDdd, "O-")]).toEqual([1, 0]);

    deps.dddPrioritario = () => "11";
    const comDdd = await createPreviaConvocacao(deps)({ empresaId: 5, tipoSanguineo: "A+" });
    expect([elegiveis(comDdd, "O+"), elegiveis(comDdd, "O-")]).toEqual([0, 1]);
    expect(comDdd.total).toMatchObject({ elegiveis: 500, limite: 1 });
  });
});

describe("parâmetros da fila da empresa (parametrosFila) e da convocação automática", () => {
  const ordemDoLote = () => repo.criarLote.mock.calls[0][1].map((e: { registro: string }) => e.registro);
  const params = (over: Partial<ParametrosFila> = {}): ParametrosFila => ({ dddPrioritario: "", ordem: { frequencia: true, recencia: true }, cooldownDias: null, ...over });

  it("DDD e critérios da fila vêm da empresa (no lugar de dddPrioritario)", async () => {
    doadores = [
      doador("1", { doacoes365: 1, ultimaDoacao: "2026-11-01" }),
      doador("2", { doacoes365: 6, ultimaDoacao: "2026-02-01" }),
      doador("3", { doacoes365: 1, ultimaDoacao: "2026-02-01", whatsapp: "5511999990003" }),
    ];
    deps.dddPrioritario = () => "11"; // ignorado: parametrosFila manda
    deps.parametrosFila = vi.fn(async () => params({ dddPrioritario: "79" }));
    await createConvocar(deps)(input({ modo: "TODOS", registros: undefined }));
    expect(ordemDoLote()).toEqual(["2", "1", "3"]);

    repo.criarLote.mockClear();
    deps.parametrosFila = async () => params({ dddPrioritario: "79", ordem: { frequencia: false, recencia: true } });
    await createConvocar(deps)(input({ modo: "TODOS", registros: undefined }));
    expect(ordemDoLote()).toEqual(["1", "2", "3"]);
  });

  it("cooldown da empresa vale no lugar do do servidor; null usa o do servidor", async () => {
    doadores = [doador("1")];
    deps.parametrosFila = async () => params({ cooldownDias: 30 });
    await createConvocar(deps)(input({ modo: "TODOS", registros: undefined }));
    expect(repo.convocadosDesde).toHaveBeenLastCalledWith(5, new Date(NOW.getTime() - 30 * DAY));
    deps.parametrosFila = async () => params({ cooldownDias: 0 });
    await createConvocar(deps)(input({ modo: "TODOS", registros: undefined }));
    expect(repo.convocadosDesde).toHaveBeenLastCalledWith(5, new Date(NOW.getTime()));
    deps.parametrosFila = async () => params();
    await createConvocar(deps)(input({ modo: "TODOS", registros: undefined }));
    expect(repo.convocadosDesde).toHaveBeenLastCalledWith(5, new Date(NOW.getTime() - 7 * DAY));
  });

  it("somenteTipoExato: o leitor recebe só o tipo em falta; maxDestinatarios corta a fila", async () => {
    doadores = [doador("1", { doacoes: 5 }), doador("2", { doacoes: 3 }), doador("3", { doacoes: 1 }), doador("4", { tipoSanguineo: "O-", doacoes: 99 })];
    const listar = deps.doadores.listar as ReturnType<typeof vi.fn>;
    await createConvocar(deps)(input({ modo: "TODOS", registros: undefined, somenteTipoExato: true, maxDestinatarios: 2 }));
    expect(listar).toHaveBeenLastCalledWith(5, { tipos: ["A+"], apenasAptos: true });
    expect(ordemDoLote()).toEqual(["1", "2"]);
  });
});

describe("bloqueio de contato (chave HMAC do telefone) na seleção, no envio e na prévia", () => {
  const TEL_1 = "5579999990001";
  const TEL_2 = "5579999990002";

  beforeEach(() => {
    doadores = [doador("1", { whatsapp: TEL_1 }), doador("2", { whatsapp: TEL_2, tipoSanguineo: "O-" }), doador("3", { whatsapp: "" })];
  });

  it("convocar: cada envio grava a chave HMAC ATUAL do telefone (telefoneChave), calculada pelo mesmo hasher do webhook", async () => {
    await createConvocar(deps)(input({ registros: ["1", "2"] }));
    const envios = repo.criarLote.mock.calls[0][1];
    expect(envios).toEqual([
      expect.objectContaining({ registro: "1", telefone: TEL_1, telefoneChave: `k:${TEL_1}` }),
      expect.objectContaining({ registro: "2", telefone: TEL_2, telefoneChave: `k:${TEL_2}` }),
    ]);
  });

  it("convocar: candidato com telefone bloqueado sai como BLOQUEADO (uma consulta em lote com as chaves atual + anterior)", async () => {
    bloqueadas = new Set([`old:${TEL_2}`]); // bloqueado antes da rotação da chave HMAC
    const r = await createConvocar(deps)(input({ registros: ["1", "2"] }));
    expect(r).toMatchObject({ totalDestinatarios: 1, ignoradosPorMotivo: { BLOQUEADO: 1 } });
    expect(repo.criarLote.mock.calls[0][1].map((e: { registro: string }) => e.registro)).toEqual(["1"]);
    expect(deps.bloqueios.bloqueadas).toHaveBeenCalledTimes(1);
    expect([...vi.mocked(deps.bloqueios.bloqueadas).mock.calls[0][0]].sort()).toEqual([`k:${TEL_1}`, `k:${TEL_2}`, `old:${TEL_1}`, `old:${TEL_2}`]);
  });

  it("convocar: todos bloqueados => 422 SEM_DESTINATARIOS (BLOQUEADO), nada gravado", async () => {
    bloqueadas = new Set([`k:${TEL_1}`, `k:${TEL_2}`]);
    const e = await erro(createConvocar(deps)(input({ modo: "TODOS", registros: undefined })));
    expect([e.status, e.code]).toEqual([422, "SEM_DESTINATARIOS"]);
    expect(e.extra).toEqual({ ignorados: 3, ignoradosPorMotivo: { BLOQUEADO: 2, SEM_WHATSAPP: 1 } });
    expect(repo.criarLote).not.toHaveBeenCalled();
  });

  it("dois doadores com o MESMO telefone: o bloqueio vale para os dois registros", async () => {
    doadores = [doador("1", { whatsapp: TEL_1 }), doador("9", { whatsapp: TEL_1 })];
    bloqueadas = new Set([`k:${TEL_1}`]);
    const e = await erro(createConvocar(deps)(input({ registros: ["1", "9"] })));
    expect(e.extra).toEqual({ ignorados: 2, ignoradosPorMotivo: { BLOQUEADO: 2 } });
  });

  it("sem a chave HMAC configurada: sem consulta de bloqueio e envio sem telefoneChave (não há bloqueio possível sem ela)", async () => {
    deps.hasher = { ...fakeHasher, configurado: () => false, calcularChave: () => { throw new Error("não deveria calcular"); } };
    await createConvocar(deps)(input({ registros: ["1", "2"] }));
    expect(deps.bloqueios.bloqueadas).not.toHaveBeenCalled();
    expect(repo.criarLote.mock.calls[0][1].map((e: { telefoneChave: string | null }) => e.telefoneChave)).toEqual([null, null]);
  });

  it("nenhum candidato com WhatsApp: não consulta o bloqueio", async () => {
    doadores = [doador("3", { whatsapp: "" })];
    await erro(createConvocar(deps)(input({ registros: ["3"] })));
    expect(deps.bloqueios.bloqueadas).not.toHaveBeenCalled();
  });

  it("prévia: conta bloqueados por tipo e no total (depois de sem WhatsApp, antes do cooldown) e eles não são elegíveis", async () => {
    doadores = [
      doador("1", { whatsapp: TEL_1 }),
      doador("2", { whatsapp: TEL_2, tipoSanguineo: "O-" }),
      doador("3", { whatsapp: "" }),
      doador("4", { whatsapp: "5579999990004" }),
    ];
    bloqueadas = new Set([`k:${TEL_1}`, `k:${TEL_2}`]);
    repo.convocadosDesde.mockResolvedValue(new Set(["2"])); // bloqueado E em cooldown: conta só como bloqueado
    const p = await createPreviaConvocacao(deps)({ empresaId: 5, tipoSanguineo: "A+" });
    expect(p.porTipo.find((t) => t.tipoSanguineo === "A+")).toEqual({ tipoSanguineo: "A+", aptos: 3, semWhatsapp: 1, bloqueados: 1, emCooldown: 0, elegiveis: 1 });
    expect(p.porTipo.find((t) => t.tipoSanguineo === "O-")).toEqual({ tipoSanguineo: "O-", aptos: 1, semWhatsapp: 0, bloqueados: 1, emCooldown: 0, elegiveis: 0 });
    expect(p.total).toMatchObject({ aptos: 4, semWhatsapp: 1, bloqueados: 2, emCooldown: 0, elegiveis: 1 });
  });
});
