import { describe, it, expect, vi } from "vitest";
import { buildConsentReport, formatConsentReport, loadConsentReport, type ReportAgenda } from "./captacaoConsentReport.ts";

const agenda = (id: number, over: Partial<ReportAgenda> = {}): ReportAgenda => ({
  id,
  slug: `a${id}`,
  status: "ACTIVE",
  privacyNotice: "Aviso A",
  healthConsentText: null,
  guardianConsentText: null,
  ...over,
});

describe("relatório de textos de consentimento por agenda (somente leitura)", () => {
  it("agrupa por tipo + sha256 do texto exato, contando agendas ACTIVE e agendamentos", () => {
    const report = buildConsentReport(
      [
        agenda(1),
        agenda(2, { status: "INACTIVE" }),
        agenda(3, { privacyNotice: "Aviso B", healthConsentText: "Saúde" }),
        agenda(4, { privacyNotice: "Aviso A ", guardianConsentText: "   " }), // espaço no fim = outro texto; branco ignorado
      ],
      new Map([[1, 10], [2, 5], [3, 1]]),
    );
    const privacyA = report.find((e) => e.kind === "PRIVACY" && e.text === "Aviso A")!;
    expect(privacyA).toMatchObject({ agendas: 2, activeAgendas: 1, agendamentos: 15, slugs: ["a1", "a2"], length: 7 });
    expect(privacyA.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(report.filter((e) => e.kind === "PRIVACY")).toHaveLength(3);
    expect(report.find((e) => e.kind === "HEALTH")).toMatchObject({ agendas: 1, agendamentos: 1 });
    expect(report.some((e) => e.kind === "GUARDIAN")).toBe(false);
  });

  it("loadConsentReport só faz leituras (findMany/groupBy)", async () => {
    const client: any = {
      captacaoAgenda: { findMany: vi.fn(async () => [agenda(1)]), update: vi.fn(), updateMany: vi.fn() },
      captacaoAgendamento: { groupBy: vi.fn(async () => [{ agendaId: 1, _count: { _all: 4 } }]), update: vi.fn() },
    };
    expect(await loadConsentReport(client)).toMatchObject([{ kind: "PRIVACY", agendamentos: 4 }]);
    expect(client.captacaoAgenda.update).not.toHaveBeenCalled();
    expect(client.captacaoAgenda.updateMany).not.toHaveBeenCalled();
    expect(client.captacaoAgendamento.update).not.toHaveBeenCalled();
  });

  it("formata para o terminal: trecho por padrão, texto inteiro com full; vazio tem mensagem", () => {
    const long = "x".repeat(300);
    const [entry] = buildConsentReport([agenda(1, { privacyNotice: long })], new Map());
    expect(formatConsentReport([entry])).toContain(`${"x".repeat(160)}...`);
    expect(formatConsentReport([entry], true)).toContain(long);
    expect(formatConsentReport([])).toMatch(/Nenhum texto/);
  });
});
