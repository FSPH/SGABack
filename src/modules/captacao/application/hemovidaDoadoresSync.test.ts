import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DoadorOrigem, RegistroEspelho } from "../domain/hemovidaDoador.ts";
import { EspelhoOcupadoError, type FimExecucao, type PedidoLease, type SyncEstado, type SyncEstadoRepository } from "./hemovidaDoadoresPorts.ts";
import { createSincronizarDoadores, createStatusSync, type SincronizarDeps } from "./hemovidaDoadoresSync.ts";

const T0 = new Date("2026-12-21T12:00:00Z");
const MIN = 60_000;

const origem = (registro: string, atendidoEm = 1, celular = "79999887766"): DoadorOrigem => ({
  registro, nome: `DOADOR ${registro}`, dtNasc: "1990-01-01", celular, tipoSanguineo: "O+",
  doacoes: 2, doacoes365: 1, ultimaDoacao: "2026-10-01", proximaDoacao: "2026-12-01", atendidoEm,
});

const estadoVazio = (over: Partial<SyncEstado> = {}): SyncEstado => ({
  leaseAte: null, ultimaTentativaEm: null, ultimoSucessoEm: null, ultimoStatus: null, ultimoErroCodigo: null,
  totalRegistros: 0, falhasConsecutivas: 0, ultimoSyncManualEm: null, ...over,
});

function setup(over: { linhas?: DoadorOrigem[]; atual?: number; estado?: Partial<SyncEstado>; lease?: boolean } = {}) {
  let now = T0;
  const pedidos: PedidoLease[] = [];
  const fins: Array<{ id: bigint; fim: FimExecucao }> = [];
  const gravados: RegistroEspelho[][] = [];
  const estado: SyncEstadoRepository = {
    adquirirLease: vi.fn(async (p: PedidoLease) => (pedidos.push(p), over.lease === false ? null : { execucaoId: 7n })),
    finalizar: vi.fn(async (id: bigint, fim: FimExecucao) => void fins.push({ id, fim })),
    ler: vi.fn(async () => estadoVazio(over.estado)),
    limparExecucoes: vi.fn(async () => 0),
  };
  const deps: SincronizarDeps = {
    fonte: { buscar: vi.fn(async () => over.linhas ?? [origem("1"), origem("1", 5), origem("2")]) },
    writer: { substituirTudo: vi.fn(async (r: readonly RegistroEspelho[]) => (gravados.push([...r]), { inseridos: 1, atualizados: 1, removidos: 3, inalterados: 0 })) },
    reader: { contar: vi.fn(async () => over.atual ?? 0) },
    estado,
    clock: { now: () => now },
    dddPadrao: () => "79",
    leaseMs: 10 * MIN,
    manualCooldownMs: () => 5 * MIN,
  };
  return { deps, pedidos, fins, gravados, avancar: (ms: number) => (now = new Date(now.getTime() + ms)), sync: createSincronizarDoadores(deps) };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("createSincronizarDoadores", () => {
  it("SUCESSO: lease -> fonte -> dedup/normaliza -> substituirTudo -> finaliza com contadores e total", async () => {
    const s = setup();
    const r = await s.sync.sincronizar({ origem: "AGENDADO" });
    expect(s.pedidos).toEqual([{ origem: "AGENDADO", agora: T0, leaseAte: new Date(T0.getTime() + 10 * MIN), manualAntesDe: undefined, userId: null, empresaId: null }]);
    expect(s.gravados[0].map((g) => g.registro)).toEqual(["1", "2"]);
    expect(s.gravados[0][0]).toMatchObject({ whatsapp: "5579999887766", ddd: "79" });
    expect(r).toEqual({
      execucaoId: 7n, status: "SUCESSO", erroCodigo: null,
      contadores: { lidosOrigem: 3, unicos: 2, inseridos: 1, atualizados: 1, removidos: 3, inalterados: 0 },
    });
    expect(s.fins).toEqual([{ id: 7n, fim: expect.objectContaining({ status: "SUCESSO", erroCodigo: null, totalRegistros: 2, duracaoMs: 0 }) }]);
  });

  it("lease ocupado: não lê a fonte nem grava (null no job)", async () => {
    const s = setup({ lease: false, estado: { leaseAte: new Date(T0.getTime() + MIN) } });
    expect(await s.sync.sincronizar({ origem: "AGENDADO" })).toBeNull();
    expect(s.deps.fonte.buscar).not.toHaveBeenCalled();
    expect(await s.sync.iniciar({ origem: "MANUAL" })).toEqual({ iniciado: false, motivo: "EM_ANDAMENTO" });
  });

  it("MANUAL: pede o lease com o cooldown e responde COOLDOWN (com disponivelEm) quando o lease está livre mas o último manual é recente", async () => {
    const ultimo = new Date(T0.getTime() - 2 * MIN);
    const s = setup({ lease: false, estado: { ultimoSyncManualEm: ultimo } });
    const r = await s.sync.iniciar({ origem: "MANUAL", userId: 3, empresaId: 9 });
    expect(s.pedidos[0]).toMatchObject({ origem: "MANUAL", manualAntesDe: new Date(T0.getTime() - 5 * MIN), userId: 3, empresaId: 9 });
    expect(r).toEqual({ iniciado: false, motivo: "COOLDOWN", disponivelEm: new Date(ultimo.getTime() + 5 * MIN) });
  });

  it("iniciar concedido não roda nada até `executar` (o HTTP responde 202 antes)", async () => {
    const s = setup();
    const inicio = await s.sync.iniciar({ origem: "MANUAL" });
    expect(inicio).toMatchObject({ iniciado: true, execucaoId: 7n });
    expect(s.deps.fonte.buscar).not.toHaveBeenCalled();
    if (!inicio.iniciado) throw new Error("esperava lease");
    s.avancar(1500);
    expect((await inicio.executar()).status).toBe("SUCESSO");
    expect(s.fins[0].fim.duracaoMs).toBe(1500);
  });

  it("legado fora do ar: FALHA só com o código (nunca a mensagem do driver), espelho intocado", async () => {
    const s = setup();
    const err = Object.assign(new Error("Login failed for user 'sa' 10.0.0.5 CPF 123"), { code: "ELOGIN" });
    vi.mocked(s.deps.fonte.buscar).mockRejectedValueOnce(err);
    const r = await s.sync.sincronizar({ origem: "AGENDADO" });
    expect(r).toMatchObject({ status: "FALHA", erroCodigo: "ELOGIN" });
    expect(s.deps.writer.substituirTudo).not.toHaveBeenCalled();
    const logs = vi.mocked(console.error).mock.calls.flat().join(" ");
    expect(logs).toContain("ELOGIN");
    expect(logs).not.toMatch(/Login failed|10\.0\.0\.5|CPF/);
    // erro sem code => código genérico
    vi.mocked(s.deps.fonte.buscar).mockRejectedValueOnce(new Error("x"));
    expect((await s.sync.sincronizar({ origem: "AGENDADO" }))?.erroCodigo).toBe("ORIGEM_INDISPONIVEL");
  });

  it("origem vazia com espelho cheio: ABORTADO (ORIGEM_VAZIA) sem gravar", async () => {
    const s = setup({ linhas: [], atual: 500 });
    expect(await s.sync.sincronizar({ origem: "AGENDADO" })).toMatchObject({ status: "ABORTADO", erroCodigo: "ORIGEM_VAZIA" });
    expect(s.deps.writer.substituirTudo).not.toHaveBeenCalled();
  });

  it("1ª carga com origem vazia (espelho vazio): ABORTADO (ORIGEM_VAZIA), nunca SUCESSO com 0 (não libera a convocação)", async () => {
    const s = setup({ linhas: [], atual: 0 });
    expect(await s.sync.sincronizar({ origem: "AGENDADO" })).toMatchObject({ status: "ABORTADO", erroCodigo: "ORIGEM_VAZIA" });
    expect(s.deps.writer.substituirTudo).not.toHaveBeenCalled();
    expect(s.fins).toEqual([{ id: 7n, fim: expect.objectContaining({ status: "ABORTADO", erroCodigo: "ORIGEM_VAZIA", totalRegistros: undefined }) }]);
  });

  it("exceção na normalização: finaliza como FALHA com o código real (o lease não fica preso), sem gravar", async () => {
    const s = setup();
    s.deps.dddPadrao = () => {
      throw Object.assign(new Error("ddd inválido para doador 123"), { code: "DDD_INVALIDO" });
    };
    const r = await createSincronizarDoadores(s.deps).sincronizar({ origem: "AGENDADO" });
    expect(r).toMatchObject({ status: "FALHA", erroCodigo: "DDD_INVALIDO" });
    expect(s.fins).toEqual([{ id: 7n, fim: expect.objectContaining({ status: "FALHA", erroCodigo: "DDD_INVALIDO" }) }]);
    expect(s.deps.writer.substituirTudo).not.toHaveBeenCalled();
    expect(vi.mocked(console.error).mock.calls.flat().join(" ")).not.toContain("doador 123");
    // erro sem code => código genérico
    s.deps.dddPadrao = () => {
      throw new Error("x");
    };
    expect((await createSincronizarDoadores(s.deps).sincronizar({ origem: "AGENDADO" }))?.erroCodigo).toBe("NORMALIZACAO_FALHOU");
  });

  it("queda suspeita (mais da metade sumiu): ABORTADO (QUEDA_SUSPEITA) sem gravar", async () => {
    const s = setup({ linhas: [origem("1"), origem("2")], atual: 10 });
    expect(await s.sync.sincronizar({ origem: "AGENDADO" })).toMatchObject({ status: "ABORTADO", erroCodigo: "QUEDA_SUSPEITA" });
    expect(s.deps.writer.substituirTudo).not.toHaveBeenCalled();
  });

  it("advisory lock ocupado no writer: ABORTADO (ESPELHO_OCUPADO); outro erro de escrita: FALHA com código", async () => {
    const s = setup();
    vi.mocked(s.deps.writer.substituirTudo).mockRejectedValueOnce(new EspelhoOcupadoError());
    expect(await s.sync.sincronizar({ origem: "AGENDADO" })).toMatchObject({ status: "ABORTADO", erroCodigo: "ESPELHO_OCUPADO" });
    vi.mocked(s.deps.writer.substituirTudo).mockRejectedValueOnce(Object.assign(new Error("deadlock em doador X"), { code: "P2034" }));
    expect(await s.sync.sincronizar({ origem: "AGENDADO" })).toMatchObject({ status: "FALHA", erroCodigo: "P2034" });
    expect(vi.mocked(console.error).mock.calls.flat().join(" ")).not.toContain("doador X");
  });
});

describe("createStatusSync", () => {
  const deps = (estado: Partial<SyncEstado>, now = T0) => ({
    estado: { ler: async () => estadoVazio(estado) },
    clock: { now: () => now },
    intervaloMs: () => 15 * MIN,
    bloqueioMs: () => 24 * 60 * MIN,
    manualCooldownMs: () => 5 * MIN,
  });

  it("nunca sincronizou: desatualizado e convocação bloqueada", async () => {
    const st = await createStatusSync(deps({})).status();
    expect(st).toEqual({
      atualizadoEm: null, defasagemSegundos: null, desatualizado: true, convocacaoBloqueada: true, emAndamento: false,
      ultimoStatus: null, ultimoErroCodigo: null, totalDoadores: 0, syncManualDisponivelEm: null,
    });
    expect((await createStatusSync(deps({})).frescor()).bloqueio).toBe("NUNCA");
  });

  it("recente, em andamento e com cooldown manual ativo", async () => {
    const st = await createStatusSync(deps({
      ultimoSucessoEm: new Date(T0.getTime() - 10 * MIN), leaseAte: new Date(T0.getTime() + MIN), ultimoStatus: "SUCESSO",
      totalRegistros: 1234, ultimoSyncManualEm: new Date(T0.getTime() - 2 * MIN),
    })).status();
    expect(st).toMatchObject({
      atualizadoEm: new Date(T0.getTime() - 10 * MIN).toISOString(), defasagemSegundos: 600, desatualizado: false,
      convocacaoBloqueada: false, emAndamento: true, totalDoadores: 1234,
      syncManualDisponivelEm: new Date(T0.getTime() + 3 * MIN).toISOString(),
    });
  });

  it("legado fora do ar há 31 min: aviso na tela, convocação ainda liberada; há mais de 24 h: bloqueada", async () => {
    const st = await createStatusSync(deps({ ultimoSucessoEm: new Date(T0.getTime() - 31 * MIN), ultimoStatus: "FALHA", ultimoErroCodigo: "ETIMEOUT" })).status();
    expect(st).toMatchObject({ desatualizado: true, convocacaoBloqueada: false, ultimoStatus: "FALHA", ultimoErroCodigo: "ETIMEOUT", emAndamento: false });
    const velho = await createStatusSync(deps({ ultimoSucessoEm: new Date(T0.getTime() - 25 * 60 * MIN) })).frescor();
    expect(velho.bloqueio).toBe("VENCIDO");
  });
});
