import { describe, it, expect, vi, afterEach } from "vitest";
import { checkConsentIntegrityAtBoot, consentIntegrityProblems, objectProblems } from "./captacaoReadiness.ts";
import { EXPECTED_PARTIAL_INDEX_DEFS, EXPECTED_TRIGGER_DEFS } from "../../../platform/db/expectedDbObjects.ts";

const client = (row: unknown) => ({ $queryRaw: vi.fn().mockResolvedValue(row === undefined ? [] : [row]) }) as any;
const healthy = {
  head_table: "captacao_global_consent_head",
  versions_table: "captacao_global_consent_versions",
  triggers: EXPECTED_TRIGGER_DEFS.map((t) => ({ name: t.name, def: t.def, enabled: "O" })),
  indexes: EXPECTED_PARTIAL_INDEX_DEFS.map((i) => ({ name: i.name, def: i.def })),
  not_valid_checks: [] as string[],
};
const IMMUTABLE = "captacao_global_consent_versions_immutable";
const PER_AGENDA = "captacao_consent_versions_no_update";
const PER_DAY = "captacao_agendamentos_person_day_active_key";

afterEach(() => vi.restoreAllMocks());

describe("objectProblems", () => {
  const expected = [
    { name: "a", def: "A" },
    { name: "b", def: "B" },
    { name: "c", def: "C" },
  ];
  it("ausente, divergente (homônimo adulterado) e desabilitado viram mensagens separadas", () => {
    const problems = objectProblems("trigger", expected, [
      { name: "b", def: "B em outra tabela", enabled: "O" },
      { name: "c", def: "C", enabled: "D" },
    ]);
    expect(problems).toEqual([
      "triggers ausentes: a",
      "triggers com definição divergente da esperada: b",
      "triggers desabilitados: c",
    ]);
  });

  it("tudo igual: vazio", () => {
    expect(objectProblems("índice", expected, expected)).toEqual([]);
  });
});

describe("consentIntegrityProblems", () => {
  it("tudo presente: sem problemas", async () => {
    expect(await consentIntegrityProblems(client(healthy))).toEqual([]);
  });

  it("db push sem migrations: tabela head e todos os triggers/índices ausentes (inclui a prova por agenda)", async () => {
    const problems = (await consentIntegrityProblems(client({ ...healthy, head_table: null, triggers: [], indexes: [] }))).join("|");
    expect(problems).toContain("captacao_global_consent_head ausente");
    expect(problems).toContain(IMMUTABLE);
    expect(problems).toContain(PER_AGENDA);
    expect(problems).toContain(PER_DAY);
  });

  it("trigger de imutabilidade com eventos reduzidos e trigger desabilitado são acusados", async () => {
    const triggers = healthy.triggers.map((t) => {
      if (t.name === IMMUTABLE) return { ...t, def: t.def.replace("DELETE OR UPDATE", "UPDATE") };
      if (t.name === PER_AGENDA) return { ...t, enabled: "D" };
      return t;
    });
    expect(await consentIntegrityProblems(client({ ...healthy, triggers }))).toEqual([
      `triggers com definição divergente da esperada: ${IMMUTABLE}`,
      `triggers desabilitados: ${PER_AGENDA}`,
    ]);
  });

  it("índice único ausente (duplicatas), homônimo não-único e CHECK NOT VALID", async () => {
    const indexes = healthy.indexes
      .filter((i) => i.name !== PER_DAY)
      .map((i) => (i.name === "captacao_agendamentos_ticket_id_key" ? { ...i, def: i.def.replace("UNIQUE ", "") } : i));
    expect(
      await consentIntegrityProblems(client({ ...healthy, indexes, not_valid_checks: ["captacao_agendas_status_check"] })),
    ).toEqual([
      `índices ausentes: ${PER_DAY}`,
      "índices com definição divergente da esperada: captacao_agendamentos_ticket_id_key",
      "CHECKs NOT VALID (linhas antigas violam): captacao_agendas_status_check",
    ]);
  });

  it("consulta os nomes esperados por parâmetro (lista única de platform/db)", async () => {
    const c = client(healthy);
    await consentIntegrityProblems(c);
    expect(c.$queryRaw.mock.calls[0]).toContainEqual(EXPECTED_TRIGGER_DEFS.map((t) => t.name));
    expect(c.$queryRaw.mock.calls[0]).toContainEqual(EXPECTED_PARTIAL_INDEX_DEFS.map((i) => i.name));
  });

  it("resposta vazia/nula do banco => tudo ausente", async () => {
    expect((await consentIntegrityProblems(client(undefined))).length).toBeGreaterThanOrEqual(4);
    const nulls = { head_table: null, versions_table: null, triggers: null, indexes: null, not_valid_checks: null };
    expect((await consentIntegrityProblems(client(nulls))).length).toBeGreaterThanOrEqual(4);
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
      client({ ...healthy, head_table: null, triggers: [] }),
    );
    expect(problems.length).toBeGreaterThanOrEqual(2);
    expect(err).toHaveBeenCalledTimes(problems.length);
    expect(err.mock.calls[0][0]).toContain("CRITICAL");
    expect(err.mock.calls[0][0]).toContain("docs/banco-refatoracao.md");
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
