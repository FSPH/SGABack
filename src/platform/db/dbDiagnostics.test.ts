import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_CHECKS, formatDiagnostics, runDiagnostics, type QueryRunner } from "./dbDiagnostics.ts";

function fakeClient(failOn?: string): QueryRunner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async query(sql: string) {
      calls.push(sql);
      if (failOn && sql.includes(failOn)) throw new Error("boom");
      return { rows: [{ n: 1 }] };
    },
  };
}

describe("dbDiagnostics", () => {
  it("todas as consultas são só leitura (SELECT) e sem colunas de dado pessoal", () => {
    for (const { sql } of DIAGNOSTIC_CHECKS) {
      expect(sql.trimStart()).toMatch(/^SELECT/i);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|GRANT)\b/i);
      expect(sql).not.toMatch(/donor_(name|email|phone|cpf|birth_date)|customer_name|notes/i);
    }
  });

  it("roda em transação READ ONLY e sempre faz ROLLBACK", async () => {
    const client = fakeClient();
    const res = await runDiagnostics(client, [{ label: "a", sql: "SELECT 1" }]);
    expect(client.calls[0]).toBe("BEGIN TRANSACTION READ ONLY");
    expect(client.calls.at(-1)).toBe("ROLLBACK");
    expect(res).toEqual([{ label: "a", rows: [{ n: 1 }] }]);
  });

  it("erro numa consulta não interrompe as demais (savepoint)", async () => {
    const client = fakeClient("FAIL");
    const res = await runDiagnostics(client, [
      { label: "ruim", sql: "SELECT FAIL" },
      { label: "boa", sql: "SELECT 2" },
    ]);
    expect(res[0]).toEqual({ label: "ruim", error: "boom" });
    expect(res[1].rows).toEqual([{ n: 1 }]);
    expect(client.calls).toContain("ROLLBACK TO SAVEPOINT diag");
  });

  it("formata seções, vazio e erro", () => {
    const out = formatDiagnostics([
      { label: "x", rows: [{ a: 1, b: null }] },
      { label: "y", rows: [] },
      { label: "z", error: "e" },
    ]);
    expect(out).toContain("## x\na | b\n1 | null");
    expect(out).toContain("## y\n(nenhuma linha)");
    expect(out).toContain("## z\nERRO: e");
  });
});
