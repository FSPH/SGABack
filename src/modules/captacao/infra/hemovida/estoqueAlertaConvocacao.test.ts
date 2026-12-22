import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptacaoError } from "../../application/captacaoErrors.ts";
import { createConvocar, type ConvocarInput, type ConvocarResult } from "../../application/hemovidaConvocacao.ts";
import type { EstoqueCriticoEvent } from "../../domain/estoqueAlerta.ts";
import type { EstadoConvocacaoAuto } from "../../application/captacaoConvocacaoAutomaticaAdmin.ts";
import { AVISO_SEM_AGENDA_MS, ConvocacaoEstoqueNotifier, type ConvocacaoAutoDeps } from "./estoqueAlertaConvocacao.ts";

const ev = (tipo: string, evento: EstoqueCriticoEvent["evento"] = "estoque.critico"): EstoqueCriticoEvent => ({
  tipoSanguineo: tipo, situacao: "CRITICO", situacaoAnterior: null, quantidade: 3, minimo: 10, ideal: 30, detectadoEm: new Date("2026-12-18T12:00:00Z"), evento,
});
const ok = (id = 1): ConvocarResult => ({ id, totalDestinatarios: 5, ignorados: 0, ignoradosPorMotivo: {} });

const LIGADA: EstadoConvocacaoAuto = { enabled: true, agendaId: 31, bloqueio: null };

function setup(
  convocar: (i: ConvocarInput) => Promise<ConvocarResult>,
  ligada: boolean | EstadoConvocacaoAuto = true,
  disponivel = true,
  agoraMs?: () => number,
) {
  const noTenant = vi.fn();
  const estado = typeof ligada === "boolean" ? (ligada ? LIGADA : { enabled: false, agendaId: 31, bloqueio: null }) : ligada;
  const notifier = new ConvocacaoEstoqueNotifier({ empresaId: 7, convocar, noTenant: ((id: number, fn: () => Promise<unknown>) => { noTenant(id); return fn(); }) as ConvocacaoAutoDeps["noTenant"], disponivel: () => disponivel, estado: async () => estado, agoraMs });
  return { noTenant, notifier };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("ConvocacaoEstoqueNotifier: parâmetros da tela", () => {
  it("tipoAlvo COMPATIVEIS libera os tipos compatíveis; EXATO (e ausente) restringe ao tipo em falta; repassa o teto", async () => {
    for (const [tipoAlvo, exato] of [["COMPATIVEIS", false], ["EXATO", true], [undefined, true]] as const) {
      const convocar = vi.fn(async (_: ConvocarInput) => ok());
      await setup(convocar, { ...LIGADA, tipoAlvo, maxDestinatarios: 40 }).notifier.notificar([ev("O-")]);
      expect(convocar.mock.calls[0][0]).toMatchObject({ somenteTipoExato: exato, maxDestinatarios: 40 });
    }
  });
});

describe("ConvocacaoEstoqueNotifier", () => {
  it("chave desligada na tela (config da empresa): não convoca nada", async () => {
    const convocar = vi.fn(async () => ok());
    await setup(convocar, false).notifier.notificar([ev("O-")]);
    expect(convocar).not.toHaveBeenCalled();
  });

  it("sem Evolution / modo demo (env): não convoca nem lê a configuração, mesmo com a chave ligada", async () => {
    const convocar = vi.fn(async () => ok());
    const { notifier, noTenant } = setup(convocar, true, false);
    await notifier.notificar([ev("O-")]);
    expect(convocar).not.toHaveBeenCalled();
    expect(noTenant).not.toHaveBeenCalled();
  });

  it("falha ao ler a configuração: não convoca, não lança e o log não traz PII", async () => {
    const convocar = vi.fn(async () => ok());
    const notifier = new ConvocacaoEstoqueNotifier({
      empresaId: 7, convocar, noTenant: ((_id: number, fn: () => Promise<unknown>) => fn()) as ConvocacaoAutoDeps["noTenant"],
      disponivel: () => true, estado: async () => { throw Object.assign(new Error("db caiu"), { code: "ECONNRESET" }); },
    });
    await expect(notifier.notificar([ev("O-")])).resolves.toBeUndefined();
    expect(convocar).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });

  it("ligado: convoca em modo TODOS, na empresa e no tenant da gestora, um por tipo crítico; ignora normalização e tipo inválido", async () => {
    const convocar = vi.fn(async (i: ConvocarInput) => ok(i.tipoSanguineo === "O-" ? 1 : 2));
    const { notifier, noTenant } = setup(convocar);
    await notifier.notificar([ev("O-"), ev("A+", "estoque.normalizado"), ev("XX"), ev("B+", "estoque.emergencia")]);
    expect(convocar.mock.calls.map(([i]) => i)).toEqual([
      { empresaId: 7, userId: null, tipoSanguineo: "O-", modo: "TODOS", agendaId: 31, somenteTipoExato: true },
      { empresaId: 7, userId: null, tipoSanguineo: "B+", modo: "TODOS", agendaId: 31, somenteTipoExato: true },
    ]);
    expect(noTenant).toHaveBeenCalledTimes(3); // 1 leitura da config da empresa + 1 convocação por tipo, todas no tenant 7
    expect(noTenant.mock.calls.map((c) => c[0])).toEqual([7, 7, 7]);
  });

  it.each([
    ["sem agenda", "AGENDA_AUSENTE", "AGENDA_NAO_CONFIGURADA"],
    ["com agenda que deixou de ser convocável", "AGENDA_INDISPONIVEL", "AGENDA_INDISPONIVEL"],
  ] as const)("ligada %s: não convoca e avisa com código fixo (%s => %s), no máximo 1x/hora", async (_l, bloqueio, codigo) => {
    const convocar = vi.fn(async () => ok());
    let agora = 1_000_000;
    const { notifier } = setup(convocar, { enabled: true, agendaId: bloqueio === "AGENDA_AUSENTE" ? null : 31, bloqueio }, true, () => agora);
    await notifier.notificar([ev("O-")]);
    agora += AVISO_SEM_AGENDA_MS - 1;
    await notifier.notificar([ev("O-")]);
    expect(convocar).not.toHaveBeenCalled();
    expect(vi.mocked(console.warn).mock.calls.map((c) => String(c[0]))).toEqual([
      `[convocacaoAuto] empresa 7: ligada sem agenda convocável, nada convocado (${codigo})`,
    ]);
    agora += 1; // passou 1 hora do primeiro aviso
    await notifier.notificar([ev("O-")]);
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it("aviso volta a sair na hora depois que a agenda é corrigida e se perde de novo", async () => {
    const convocar = vi.fn(async () => ok());
    let estado: EstadoConvocacaoAuto = { enabled: true, agendaId: null, bloqueio: "AGENDA_AUSENTE" };
    const notifier = new ConvocacaoEstoqueNotifier({
      empresaId: 7, convocar, noTenant: ((_id: number, fn: () => Promise<unknown>) => fn()) as ConvocacaoAutoDeps["noTenant"],
      disponivel: () => true, estado: async () => estado, agoraMs: () => 5,
    });
    await notifier.notificar([ev("O-")]);
    estado = LIGADA;
    await notifier.notificar([ev("O-")]);
    estado = { enabled: true, agendaId: 31, bloqueio: "AGENDA_INDISPONIVEL" };
    await notifier.notificar([ev("O-")]);
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(convocar).toHaveBeenCalledTimes(1);
  });

  it("desligada: nem convoca nem avisa (mesmo sem agenda)", async () => {
    const convocar = vi.fn(async () => ok());
    await setup(convocar, { enabled: false, agendaId: null, bloqueio: null }).notifier.notificar([ev("O-")]);
    expect(convocar).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each(["SEM_DESTINATARIOS", "ESTOQUE_NAO_CRITICO", "DEMO_MODE"])("%s é normal: não lança nem registra erro", async (code) => {
    const convocar = vi.fn(async () => { throw new CaptacaoError(422, code, "x"); });
    await expect(setup(convocar).notifier.notificar([ev("O-")])).resolves.toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("falha de um tipo não derruba os demais, nunca lança e o log não traz PII", async () => {
    const convocar = vi.fn(async (i: ConvocarInput) => {
      if (i.tipoSanguineo === "O-") throw Object.assign(new Error("falha com telefone 5579999999999 e nome Maria"), { code: "ECONNRESET" });
      return ok();
    });
    await expect(setup(convocar).notifier.notificar([ev("O-"), ev("A+")])).resolves.toBeUndefined();
    expect(convocar).toHaveBeenCalledTimes(2);
    const logado = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logado).not.toContain("5579999999999");
    expect(logado).not.toContain("Maria");
  });

  it.each(["NUNCA", "VENCIDO"] as const)(
    "espelho de doadores %s (gate de frescor do convocar real): pula com log de erro sem PII, não lança nem lê estoque/doadores",
    async (bloqueio) => {
      const ler = vi.fn();
      const listar = vi.fn();
      const criarLote = vi.fn();
      const convocar = createConvocar({
        estoque: { ler },
        doadores: { listar },
        espelho: { frescor: async () => ({ bloqueio }) },
        hemocentro: { nome: async () => "Hemose" },
        templates: { convocacao: async () => null },
        agendas: { exigir: vi.fn() },
        repo: { criarLote, convocadosDesde: vi.fn() } as never,
        clock: { now: () => new Date("2026-12-18T12:00:00Z") },
        cooldownDias: () => 7,
        dddPrioritario: async () => "79",
        hasher: { configurado: () => false, calcularChave: () => null, chavesBusca: () => [] },
        bloqueios: { bloqueadas: vi.fn() },
        whatsappHabilitado: () => true,
        demo: () => false,
      });
      await expect(setup(convocar).notifier.notificar([ev("O-"), ev("A+")])).resolves.toBeUndefined();
      expect([ler, listar, criarLote].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
      const code = bloqueio === "NUNCA" ? "HEMOVIDA_SYNC_PENDENTE" : "HEMOVIDA_DADOS_DESATUALIZADOS";
      expect(vi.mocked(console.error).mock.calls.map((c) => String(c[0]))).toEqual([
        `[convocacaoAuto] tipo O-: falha (${code})`,
        `[convocacaoAuto] tipo A+: falha (${code})`,
      ]);
    },
  );
});
