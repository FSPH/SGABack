import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncEstado } from "../../application/hemovidaDoadoresPorts.ts";

const ler = vi.fn<() => Promise<Partial<SyncEstado>>>();
const limparExecucoes = vi.fn(async () => 2);
vi.mock("./HemovidaDoadorSyncRepository.ts", () => ({ hemovidaDoadorSyncRepository: { ler, limparExecucoes } }));
vi.mock("./HemovidaDoadorEspelhoRepository.ts", () => ({ hemovidaDoadorEspelhoRepository: {} }));
vi.mock("./hemovidaQuery.ts", () => ({ sqlServerDoadoresFonte: { buscar: vi.fn() } }));
vi.mock("./hemovidaAjustes.ts", () => ({ hemovidaAjustesReader: {} }));

const compose = await import("./hemovidaDoadoresCompose.ts");

afterEach(() => vi.unstubAllEnvs());

describe("hemovidaDoadoresCompose", () => {
  it("sync habilitado só com o legado configurado ou no modo demo", () => {
    expect(compose.syncHabilitado({})).toBe(false);
    expect(compose.syncHabilitado({ HEMOVIDA_DB_SERVER: "  " })).toBe(false);
    expect(compose.syncHabilitado({ HEMOVIDA_DB_SERVER: "sqlsrv" })).toBe(true);
    expect(compose.syncHabilitado({ HEMOVIDA_DEMO: "1" })).toBe(true);
  });

  it("intervalo do env (minutos) com padrão de 15", () => {
    expect(compose.syncIntervaloMs()).toBe(15 * 60_000);
    vi.stubEnv("HEMOVIDA_SYNC_INTERVALO_MINUTOS", "30");
    expect(compose.syncIntervaloMs()).toBe(30 * 60_000);
  });

  it("job: precisa sincronizar se nunca sincronizou ou se o último sucesso passou de um intervalo; limpa log de 30 dias", async () => {
    const deps = compose.doadoresSyncJobDeps();
    ler.mockResolvedValueOnce({ ultimoSucessoEm: null });
    expect(await deps.precisaSincronizar()).toBe(true);
    ler.mockResolvedValueOnce({ ultimoSucessoEm: new Date(Date.now() - 16 * 60_000) });
    expect(await deps.precisaSincronizar()).toBe(true);
    ler.mockResolvedValueOnce({ ultimoSucessoEm: new Date(Date.now() - 60_000) });
    expect(await deps.precisaSincronizar()).toBe(false);
    expect(await deps.limparLog()).toBe(2);
    const antes = (limparExecucoes.mock.calls[0] as unknown as [Date])[0];
    expect(Date.now() - antes.getTime()).toBeGreaterThanOrEqual(compose.SYNC_LOG_RETENCAO_MS - 1000);
  });
});
