import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { startEstoqueAlertaJob } from "./estoqueAlertaJob.ts";
import type { VerificacaoResult } from "../application/estoqueAlerta.ts";

const OK: VerificacaoResult = { notificados: 0, resolvidos: 0, erros: 0 };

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

describe("startEstoqueAlertaJob", () => {
  it("sem webhook configurado: no-op com aviso, nunca verifica", async () => {
    const verificar = vi.fn(async () => OK);
    const job = startEstoqueAlertaJob({ configurado: false, verificar }, 60_000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(verificar).not.toHaveBeenCalled();
    expect(String((console.warn as any).mock.calls[0][0])).toContain("desligado");
    await job.stop();
  });

  it("roda a cada intervalo, sem sobrepor rodadas; stop() aguarda a rodada atual", async () => {
    let liberar!: () => void;
    let terminou = false;
    const verificar = vi.fn(
      () =>
        new Promise<VerificacaoResult>((resolve) => {
          liberar = () => {
            terminou = true;
            resolve({ notificados: 1, resolvidos: 0, erros: 0 });
          };
        }),
    );
    const job = startEstoqueAlertaJob({ configurado: true, verificar }, 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(verificar).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(verificar).toHaveBeenCalledTimes(1);

    const parado = job.stop();
    liberar();
    await parado;
    expect(terminou).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(verificar).toHaveBeenCalledTimes(1);
  });

  it("falha da rodada é logada só pelo código e não para o job", async () => {
    const verificar = vi
      .fn<() => Promise<VerificacaoResult>>()
      .mockRejectedValueOnce(Object.assign(new Error("https://hook?token=x"), { code: "ETIMEDOUT" }))
      .mockResolvedValue(OK);
    const job = startEstoqueAlertaJob({ configurado: true, verificar }, 60_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(verificar).toHaveBeenCalledTimes(2);
    const msg = String((console.error as any).mock.calls[0][0]);
    expect(msg).toContain("ETIMEDOUT");
    expect(msg).not.toContain("token");
    await job.stop();
  });
});
