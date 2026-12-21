import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResultadoSync } from "../../application/hemovidaDoadoresSync.ts";
import { startDoadoresSyncJob, type DoadoresSyncJobDeps } from "./doadoresSyncJob.ts";

const OK: ResultadoSync = { execucaoId: 1n, status: "SUCESSO", contadores: { unicos: 3 }, erroCodigo: null };
const MIN = 60_000;

function deps(over: Partial<DoadoresSyncJobDeps> = {}): DoadoresSyncJobDeps {
  return {
    habilitado: true,
    sincronizar: vi.fn(async () => OK),
    precisaSincronizar: vi.fn(async () => true),
    limparLog: vi.fn(async () => 0),
    ...over,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("startDoadoresSyncJob", () => {
  it("desabilitado: no-op com aviso, nunca sincroniza", async () => {
    const d = deps({ habilitado: false });
    const job = startDoadoresSyncJob(d, { intervalMs: 15 * MIN });
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(d.sincronizar).not.toHaveBeenCalled();
    expect(String(vi.mocked(console.warn).mock.calls[0][0])).toContain("desligado");
    await job.stop();
  });

  it("primeira rodada ~30 s após o boot só se o espelho estiver vencido; depois, a cada intervalo (com limpeza do log)", async () => {
    const d = deps();
    const job = startDoadoresSyncJob(d, { intervalMs: 15 * MIN });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(d.sincronizar).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(d.precisaSincronizar).toHaveBeenCalledTimes(1);
    expect(d.sincronizar).toHaveBeenCalledTimes(1);
    expect(d.limparLog).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * MIN);
    expect(d.sincronizar).toHaveBeenCalledTimes(2);
    expect(d.precisaSincronizar).toHaveBeenCalledTimes(1);
    await job.stop();
  });

  it("espelho fresco no boot: pula a primeira rodada e espera o intervalo", async () => {
    const d = deps({ precisaSincronizar: vi.fn(async () => false) });
    const job = startDoadoresSyncJob(d, { intervalMs: 15 * MIN, primeiraRodadaMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(d.sincronizar).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15 * MIN);
    expect(d.sincronizar).toHaveBeenCalledTimes(1);
    await job.stop();
  });

  it("rodadas não se sobrepõem; stop() aguarda a rodada atual e cancela as próximas", async () => {
    let liberar!: () => void;
    let terminou = false;
    const d = deps({
      precisaSincronizar: vi.fn(async () => false),
      sincronizar: vi.fn(() => new Promise<ResultadoSync>((resolve) => {
        liberar = () => { terminou = true; resolve(OK); };
      })),
    });
    const job = startDoadoresSyncJob(d, { intervalMs: MIN });
    await vi.advanceTimersByTimeAsync(MIN);
    expect(d.sincronizar).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(d.sincronizar).toHaveBeenCalledTimes(1);
    const parado = job.stop();
    liberar();
    await parado;
    expect(terminou).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(d.sincronizar).toHaveBeenCalledTimes(1);
  });

  it("falha da rodada é logada só pelo código e não para o job; rodada FALHA/ABORTADO vira aviso com o código", async () => {
    const d = deps({
      precisaSincronizar: vi.fn(async () => false),
      sincronizar: vi.fn<() => Promise<ResultadoSync | null>>()
        .mockRejectedValueOnce(Object.assign(new Error("connect 10.1.1.1 senha=x"), { code: "ECONNREFUSED" }))
        .mockResolvedValueOnce({ ...OK, status: "ABORTADO", erroCodigo: "QUEDA_SUSPEITA" })
        .mockResolvedValue(null),
    });
    const job = startDoadoresSyncJob(d, { intervalMs: MIN });
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(d.sincronizar).toHaveBeenCalledTimes(3);
    const erro = String(vi.mocked(console.error).mock.calls[0][0]);
    expect(erro).toContain("ECONNREFUSED");
    expect(erro).not.toMatch(/10\.1\.1\.1|senha/);
    expect(vi.mocked(console.warn).mock.calls.flat().join(" ")).toContain("ABORTADO: QUEDA_SUSPEITA");
    await job.stop();
  });
});
