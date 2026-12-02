import { describe, it, expect, vi, afterEach } from "vitest";
import { REQUIRED_CONSENT_TRIGGERS, checkConsentIntegrityAtBoot, consentIntegrityProblems } from "./captacaoReadiness.ts";

const ALL = Object.values(REQUIRED_CONSENT_TRIGGERS).flat() as string[];
const client = (row: unknown) => ({ $queryRaw: vi.fn().mockResolvedValue(row === undefined ? [] : [row]) }) as any;
const healthy = { head_table: "captacao_global_consent_head", versions_table: "captacao_global_consent_versions", triggers: ALL };

afterEach(() => vi.restoreAllMocks());

describe("consentIntegrityProblems", () => {
  it("tudo presente: sem problemas", async () => {
    expect(await consentIntegrityProblems(client(healthy))).toEqual([]);
  });

  it("tabela head ausente e trigger de imutabilidade ausente (db push sem migrations SQL)", async () => {
    const problems = await consentIntegrityProblems(
      client({ head_table: null, versions_table: "captacao_global_consent_versions", triggers: [] }),
    );
    expect(problems.join("|")).toContain("captacao_global_consent_head ausente");
    expect(problems.join("|")).toContain("captacao_global_consent_versions_immutable");
    expect(problems.join("|")).toContain("20261030000005");
  });

  it("só a migration 5 pendente: aponta apenas os triggers dela", async () => {
    const triggers = ["captacao_global_consent_versions_immutable"];
    const problems = await consentIntegrityProblems(client({ ...healthy, triggers }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/20261030000005.*no_truncate.*check_insert/);
  });

  it("resposta vazia/nula do banco => tudo ausente", async () => {
    expect((await consentIntegrityProblems(client(undefined))).length).toBeGreaterThanOrEqual(4);
    expect((await consentIntegrityProblems(client({ head_table: null, versions_table: null, triggers: null }))).length).toBeGreaterThanOrEqual(4);
  });
});

describe("checkConsentIntegrityAtBoot", () => {
  it("fora de produção: não consulta nem loga", async () => {
    const c = client(healthy);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await checkConsentIntegrityAtBoot({ NODE_ENV: "development" }, c)).toEqual([]);
    expect(c.$queryRaw).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
  });

  it("produção com faltas: console.error CRITICAL por problema, sem lançar", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const problems = await checkConsentIntegrityAtBoot(
      { NODE_ENV: "production" },
      client({ head_table: null, versions_table: "x", triggers: [] }),
    );
    expect(problems.length).toBeGreaterThanOrEqual(2);
    expect(err).toHaveBeenCalledTimes(problems.length);
    expect(err.mock.calls[0][0]).toContain("CRITICAL");
    expect(err.mock.calls[0][0]).toContain("docs/captacao.md");
  });

  it("produção ok: silencioso", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await checkConsentIntegrityAtBoot({ NODE_ENV: "production" }, client(healthy))).toEqual([]);
    expect(err).not.toHaveBeenCalled();
  });

  it("falha na própria consulta: loga CRITICAL e NÃO derruba (sem vazar a mensagem do erro)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const c = { $queryRaw: vi.fn().mockRejectedValue(new Error("senha=secreta")) } as any;
    const problems = await checkConsentIntegrityAtBoot({ NODE_ENV: "production" }, c);
    expect(problems).toHaveLength(1);
    expect(err.mock.calls[0][0]).toContain("CRITICAL");
    expect(String(err.mock.calls[0][0])).not.toContain("secreta");
  });
});
