import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import {
  EXPECTED_PARTIAL_INDEX_DEFS,
  EXPECTED_PARTIAL_INDEXES,
  EXPECTED_TRIGGER_DEFS,
  EXPECTED_TRIGGERS,
} from "./expectedDbObjects.ts";
import { AUDIT_ACTIONS } from "../../modules/captacao/application/captacaoAudit.ts";

/**
 * Revisão estática de prisma/migrations (a execução real contra Postgres roda no job `migrations` do CI).
 */
const DIR = join(process.cwd(), "prisma", "migrations");
const read = (name: string) => readFileSync(join(DIR, name, "migration.sql"), "utf8");
const INTEGRIDADE = "20261201000001_restaura_integridade";

describe("prisma/migrations", () => {
  it("baseline primeiro e nomes ordenáveis (o deploy aplica em ordem lexicográfica)", () => {
    const dirs = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(dirs[0]).toBe("0_baseline");
    expect(dirs.slice(1).every((d) => /^\d{14}_[a-z0-9_]+$/.test(d))).toBe(true);
    expect([...dirs].sort()).toEqual(dirs);
    expect(readFileSync(join(DIR, "migration_lock.toml"), "utf8")).toContain('provider = "postgresql"');
  });

  it("baseline cria todos os índices parciais esperados", () => {
    const base = read("0_baseline");
    for (const name of EXPECTED_PARTIAL_INDEXES) expect(base).toMatch(new RegExp(`CREATE (UNIQUE )?INDEX "${name}" .* WHERE `));
  });

  describe(INTEGRIDADE, () => {
    const sql = read(INTEGRIDADE);

    it("transacional e idempotente (sem CREATE sem guarda)", () => {
      expect(sql).toMatch(/^BEGIN;$/m);
      expect(sql).not.toContain("IF NOT EXISTS (SELECT 1 FROM pg_trigger");
      expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
      expect(sql).not.toMatch(/CREATE FUNCTION/);
      expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
      for (const m of sql.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) {
        expect(sql).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}"`);
      }
    });

    it("CHECKs entram NOT VALID e a validação não derruba o deploy (dado antigo vira WARNING)", () => {
      const adds = [...sql.matchAll(/ADD CONSTRAINT "[^"]+" CHECK .*;$/gm)].map((m) => m[0]);
      expect(adds.length).toBe(45);
      expect(adds.every((a) => a.endsWith("NOT VALID;"))).toBe(true);
      expect(sql).toMatch(/VALIDATE CONSTRAINT[\s\S]*EXCEPTION WHEN check_violation THEN\s*RAISE WARNING/);
    });

    it("recria cada trigger (DROP IF EXISTS + CREATE) exatamente como a prontidão espera", () => {
      for (const t of EXPECTED_TRIGGER_DEFS) {
        expect(sql).toContain(`DROP TRIGGER IF EXISTS ${t.name} ON public.${t.table};\n${t.def};`);
      }
      expect(sql.match(/^CREATE TRIGGER /gm)?.length).toBe(EXPECTED_TRIGGERS.length);
    });

    it("cria os índices parciais com a definição esperada; duplicata não derruba", () => {
      for (const i of EXPECTED_PARTIAL_INDEX_DEFS) {
        expect(sql).toContain(i.def.replace(/^CREATE (UNIQUE )?INDEX /, "CREATE $1INDEX IF NOT EXISTS ") + ";");
      }
      expect(sql.match(/EXCEPTION WHEN unique_violation THEN/g)?.length).toBe(EXPECTED_PARTIAL_INDEXES.length);
    });

    it("funções com search_path fixo e sem SECURITY DEFINER; lock_timeout na transação", () => {
      const fns = sql.match(/CREATE OR REPLACE FUNCTION/g)?.length ?? 0;
      expect(fns).toBe(8);
      expect(sql.match(/ SET search_path TO pg_catalog, public, pg_temp\n/g)?.length).toBe(fns);
      expect(sql.replace(/--.*$/gm, "")).not.toMatch(/SECURITY DEFINER/);
      expect(sql).toMatch(/^BEGIN;\n[^\n]*\nSET LOCAL lock_timeout = '15s';/m);
    });

    it("CHECK da auditoria == AUDIT_ACTIONS (próxima ação nova exige migration nova)", () => {
      const def = /captacao_audit_log_action_check" CHECK \(\(action = ANY \(ARRAY\[([^\]]*)\]\)\)\)/.exec(sql);
      expect(def).not.toBeNull();
      const actions = [...def![1].matchAll(/'([A-Z_]+)'::text/g)].map((m) => m[1]);
      expect([...actions].sort()).toEqual([...AUDIT_ACTIONS].sort());
    });

    it("dados de referência idempotentes: head do consentimento global e prioridade 'scheduled'", () => {
      expect(sql).toMatch(/INSERT INTO "captacao_global_consent_head" \("id"\) VALUES \(1\) ON CONFLICT DO NOTHING;/);
      expect(sql).toMatch(/'scheduled'[\s\S]*ON CONFLICT \("code"\) DO NOTHING;/);
    });
  });
});
