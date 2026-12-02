import { describe, it, expect, vi } from "vitest";
import { buildConsentReport, formatConsentReport, loadConsentReport, proofKey, type ReportVersion } from "./captacaoConsentReport.ts";

const v = (agendaId: number, over: Partial<ReportVersion> = {}): ReportVersion => ({
  agendaId,
  slug: `a${agendaId}`,
  status: "ACTIVE",
  kind: "PRIVACY",
  text: "Aviso A",
  sha256: "a".repeat(64),
  ...over,
});

describe("relatório de textos de consentimento por agenda (prova legada, somente leitura)", () => {
  it("agrupa por tipo + sha256 da prova, contando agendas ACTIVE (uma vez) e só os aceites daquele texto", () => {
    const report = buildConsentReport(
      [
        v(1),
        v(1, { sha256: "a".repeat(64) }), // segunda versão com o mesmo texto: não conta a agenda de novo
        v(2, { status: "INACTIVE" }),
        v(3, { text: "Aviso B", sha256: "b".repeat(64) }),
        v(3, { kind: "HEALTH", text: "Saúde", sha256: "c".repeat(64) }),
        v(4, { kind: "GUARDIAN", text: "   ", sha256: "d".repeat(64) }), // branco ignorado
        v(5, { kind: "OUTRO", sha256: "e".repeat(64) }), // tipo desconhecido ignorado
      ],
      new Map([
        [proofKey("PRIVACY", "a".repeat(64)), 15],
        [proofKey("HEALTH", "c".repeat(64)), 1],
        [proofKey("HEALTH", "a".repeat(64)), 99], // mesmo sha de outro tipo não se mistura
      ]),
    );
    const privacyA = report.find((e) => e.kind === "PRIVACY" && e.sha256 === "a".repeat(64))!;
    expect(privacyA).toMatchObject({ agendas: 2, activeAgendas: 1, agendamentos: 15, slugs: ["a1", "a2"], length: 7 });
    expect(privacyA).not.toHaveProperty("agendaIds");
    expect(report.filter((e) => e.kind === "PRIVACY")).toHaveLength(2);
    expect(report.find((e) => e.kind === "HEALTH")).toMatchObject({ agendas: 1, agendamentos: 1 });
    expect(report.some((e) => e.kind === "GUARDIAN")).toBe(false);
  });

  it("loadConsentReport só lê: prova e aceites legados (consent_source AGENDA) agrupados pelo sha256 de cada tipo", async () => {
    const client: any = {
      captacaoConsentVersion: {
        findMany: vi.fn(async () => [
          { agendaId: 1, kind: "PRIVACY", noticeText: "Aviso", noticeSha256: "f".repeat(64), agenda: { slug: "a1", status: "ACTIVE" } },
        ]),
        update: vi.fn(),
      },
      captacaoAgendamento: {
        groupBy: vi.fn(async (args: any) =>
          args.by[0] === "consentNoticeSha256" ? [{ consentNoticeSha256: "f".repeat(64), _count: { _all: 4 } }] : [],
        ),
        update: vi.fn(),
      },
    };
    expect(await loadConsentReport(client)).toMatchObject([{ kind: "PRIVACY", sha256: "f".repeat(64), agendamentos: 4 }]);
    for (const [args] of client.captacaoAgendamento.groupBy.mock.calls) {
      expect(args.where.consentSource).toBe("AGENDA");
    }
    expect(client.captacaoAgendamento.groupBy.mock.calls.map(([a]: any) => a.by[0])).toEqual([
      "consentNoticeSha256",
      "healthConsentSha256",
      "guardianConsentSha256",
    ]);
    expect(client.captacaoConsentVersion.update).not.toHaveBeenCalled();
    expect(client.captacaoAgendamento.update).not.toHaveBeenCalled();
  });

  it("formata para o terminal: trecho por padrão, texto inteiro com full; vazio tem mensagem", () => {
    const long = "x".repeat(300);
    const [entry] = buildConsentReport([v(1, { text: long })], new Map());
    expect(formatConsentReport([entry])).toContain(`${"x".repeat(160)}...`);
    expect(formatConsentReport([entry], true)).toContain(long);
    expect(formatConsentReport([])).toMatch(/Nenhum texto/);
  });
});
