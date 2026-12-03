import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import {
  EXPECTED_PARTIAL_INDEX_DEFS,
  EXPECTED_PARTIAL_INDEXES,
  EXPECTED_TRIGGER_DEFS,
  EXPECTED_TRIGGERS,
} from "./expectedDbObjects.ts";
import { ACTION_TYPE_AUDIT_ACTIONS, AUDIT_ACTIONS as ALL_AUDIT_ACTIONS } from "../../modules/captacao/application/captacaoAudit.ts";
import { normalizeNameKey } from "../../modules/captacao/domain/captacao.ts";
import { CAMPAIGN_ACTION_TYPES } from "../../modules/captacao/domain/captacaoCampanha.ts";
import { legacyActionTypeCode } from "../../modules/captacao/domain/captacaoTipoAcao.ts";
import { MEDIA_TYPES, ROOM_TYPES, TICKET_STATUSES } from "../../modules/chamada/domain/domains.ts";

/**
 * Revisão estática de prisma/migrations (a execução real contra Postgres roda no job `migrations` do CI).
 */
const DIR = join(process.cwd(), "prisma", "migrations");
const read = (name: string) => readFileSync(join(DIR, name, "migration.sql"), "utf8");
/** Ações presentes até a migration 20261205 (as de tipo de ação entram em 20261206000001, testada abaixo). */
const AUDIT_ACTIONS = ALL_AUDIT_ACTIONS.filter((a) => !(ACTION_TYPE_AUDIT_ACTIONS as readonly string[]).includes(a));
/** Código legado -> nome do tipo semeado (o backfill da migration 20261206000001). */
const LEGACY_TO_NAME: Record<string, string> = {
  COLETA_EXTERNA_MOVEL: "Ação externa / móvel",
  MUTIRAO: "Mutirão",
  CAMPANHA_ONLINE: "Campanha online",
  FIXA_NO_HEMOCENTRO: "Fixa na unidade",
  ESTOQUE_CRITICO: "Estoque crítico",
  DATA_COMEMORATIVA: "Data comemorativa",
  OUTRO: "Outro",
};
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

    it("recria cada trigger (DROP IF EXISTS + CREATE); o conjunto final das migrations é o que a prontidão espera", () => {
      expect(sql.match(/^CREATE TRIGGER /gm)?.length).toBe(8);
      const all = readdirSync(DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => read(d.name).replace(/\r\n/g, "\n"))
        .join("\n");
      for (const t of EXPECTED_TRIGGER_DEFS) {
        expect(all).toContain(`DROP TRIGGER IF EXISTS ${t.name} ON public.${t.table};\n${t.def};`);
      }
      expect(EXPECTED_TRIGGERS).not.toContain("captacao_regras_fill_interval");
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

describe("20261202000001_integridade_chamada", () => {
  const sql = read("20261202000001_integridade_chamada");

  it("transacional, com lock_timeout, e remove duplicatas ANTES de criar os UNIQUE das junções", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    for (const t of ["service_rooms", "workflow_step_rooms", "display_panel_services", "display_panel_rooms"]) {
      const del = sql.indexOf(`DELETE FROM "${t}"`);
      const uniq = sql.indexOf(`ON "${t}"(`);
      expect(del).toBeGreaterThan(-1);
      expect(del).toBeLessThan(uniq);
    }
  });

  it("histórico de senhas nunca em cascata: FKs RESTRICT entram NOT VALID e são validadas sem derrubar o deploy", () => {
    const fks = [...sql.matchAll(/ADD CONSTRAINT "([^"]+)" FOREIGN KEY .* ON DELETE (\w+) .* NOT VALID;/g)];
    expect(fks.map((m) => m[1]).sort()).toEqual(
      [
        "captacao_agendas_service_id_fkey",
        "captacao_agendas_unit_id_fkey",
        "captacao_campanhas_service_id_fkey",
        "captacao_campanhas_unit_id_fkey",
        "services_unit_id_fkey",
        "tickets_service_id_fkey",
        "tickets_unit_id_fkey",
        "workflow_steps_service_id_fkey",
      ].sort(),
    );
    expect(fks.every((m) => m[2] === "RESTRICT")).toBe(true);
    expect(sql).not.toMatch(/ON DELETE CASCADE/);
    expect(sql).toMatch(/EXCEPTION WHEN foreign_key_violation THEN\s*RAISE WARNING/);
  });

  it("UNIQUE de workflow_steps é tolerante (renumerar mudaria current_step das senhas)", () => {
    expect(sql).toMatch(/"workflow_steps_workflow_id_step_order_key"[\s\S]*EXCEPTION WHEN unique_violation THEN\s*RAISE WARNING/);
    expect(sql).not.toMatch(/UPDATE "workflow_steps"/);
  });
});

describe("20261203000001_indices_desempenho", () => {
  const sql = read("20261203000001_indices_desempenho");
  const baseline = read("0_baseline") + read("20261202000001_integridade_chamada");

  it("transacional, idempotente e sem CONCURRENTLY (o Prisma roda o arquivo como script único)", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(sql.replace(/--.*$/gm, "")).not.toMatch(/CONCURRENTLY/);
    expect(sql).not.toMatch(/CREATE INDEX (?!IF NOT EXISTS)/);
    expect(sql).not.toMatch(/DROP INDEX (?!IF EXISTS)/);
  });

  it("só remove índice coberto por outro índice/UNIQUE com as mesmas colunas iniciais", () => {
    const covering: Record<string, RegExp> = {
      tickets_service_id_idx: /"tickets_service_id_createdAt_idx" ON "tickets"\("service_id", "createdAt"\)/,
      tickets_unit_id_idx: /"tickets_unit_id_createdAt_idx" ON "tickets"\("unit_id", "createdAt"\)/,
      tickets_status_idx: /"tickets_status_service_id_createdAt_idx" ON "tickets"\("status", "service_id", "createdAt"\)/,
      room_occupancies_room_id_idx: /UNIQUE INDEX "room_occupancies_room_id_operator_id_key" ON "room_occupancies"\("room_id", "operator_id"\)/,
      service_rooms_service_id_idx: /UNIQUE INDEX IF NOT EXISTS "service_rooms_service_id_room_id_key" ON "service_rooms"\("service_id", "room_id"\)/,
      workflow_step_rooms_workflow_step_id_idx: /UNIQUE INDEX IF NOT EXISTS "workflow_step_rooms_workflow_step_id_room_id_key"/,
      display_panel_services_panel_id_idx: /UNIQUE INDEX IF NOT EXISTS "display_panel_services_panel_id_service_id_key"/,
      display_panel_rooms_panel_id_idx: /UNIQUE INDEX IF NOT EXISTS "display_panel_rooms_panel_id_room_id_key"/,
    };
    const dropped = [...sql.matchAll(/DROP INDEX IF EXISTS "([^"]+)"/g)].map((m) => m[1]).sort();
    expect(dropped).toEqual(Object.keys(covering).sort());
    for (const [name, cover] of Object.entries(covering)) expect(sql + baseline, name).toMatch(cover);
  });
});

describe("20261204000001_limpeza_legado", () => {
  const sql = read("20261204000001_limpeza_legado");

  it("copia os textos legados para a prova ANTES de remover as colunas da agenda", () => {
    const copy = sql.indexOf('INSERT INTO "captacao_consent_versions"');
    expect(copy).toBeGreaterThan(-1);
    expect(copy).toBeLessThan(sql.indexOf('DROP COLUMN IF EXISTS "privacy_notice"'));
    expect(sql).toMatch(/ON CONFLICT \("agenda_id", "kind", "version"\) DO NOTHING/);
  });

  it("congela a prova (DELETE/TRUNCATE bloqueados, FK RESTRICT) e recria a capacity_check sem a coluna removida", () => {
    expect(sql).toMatch(/BEFORE DELETE ON public\.captacao_consent_versions/);
    expect(sql).toMatch(/BEFORE TRUNCATE ON public\.captacao_consent_versions/);
    expect(sql).toMatch(/"captacao_consent_versions_agenda_id_fkey"[\s\S]*ON DELETE RESTRICT/);
    const check = /ADD CONSTRAINT "captacao_agendas_capacity_check" CHECK \(([\s\S]*?)\) NOT VALID;/.exec(sql)!;
    expect(check[1]).not.toMatch(/slot_interval_minutes/);
    expect(sql.indexOf('ADD CONSTRAINT "captacao_agendas_capacity_check"')).toBeLessThan(
      sql.indexOf('DROP COLUMN IF EXISTS "slot_interval_minutes"'),
    );
    expect(sql).toMatch(/DROP TRIGGER IF EXISTS captacao_regras_fill_interval/);
  });

  it("transacional e idempotente", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(sql.replace(/--.*$/gm, "")).not.toMatch(/DROP COLUMN (?!IF EXISTS)/);
  });
});

describe("20261205000001_normalizacao_dominios", () => {
  const sql = read("20261205000001_normalizacao_dominios");
  const arrayOf = (constraint: string) => {
    const m = new RegExp(String.raw`"${constraint}" CHECK \([a-z_]+ = ANY \(ARRAY\[([^\]]*)\]\)\) NOT VALID;`).exec(sql);
    expect(m, constraint).not.toBeNull();
    return [...m![1].matchAll(/'([A-Za-z_]+)'::text/g)].map((x) => x[1]);
  };

  it("CHECKs de domínio == constantes do código (domains.ts)", () => {
    expect(arrayOf("tickets_status_check")).toEqual([...TICKET_STATUSES]);
    expect(arrayOf("rooms_room_type_check")).toEqual([...ROOM_TYPES]);
    expect(arrayOf("display_settings_media_type_check")).toEqual([...MEDIA_TYPES]);
  });

  it("normaliza os dados legados ANTES de criar as CHECKs", () => {
    const fix = sql.indexOf(`SET "status" = 'perdida' WHERE "status" = 'perdido'`);
    expect(fix).toBeGreaterThan(-1);
    expect(fix).toBeLessThan(sql.indexOf('ADD CONSTRAINT "tickets_status_check"'));
    expect(sql).toMatch(/WHEN 'desk' THEN 'guiche' WHEN 'office' THEN 'sala' WHEN 'med' THEN 'consultorio'/);
  });

  it("lookup de ações de auditoria == AUDIT_ACTIONS; a CHECK antiga cai e a FK entra", () => {
    const block = /INSERT INTO "captacao_audit_actions" \("code"\) VALUES([\s\S]*?)ON CONFLICT/.exec(sql)!;
    const actions = [...block[1].matchAll(/\('([A-Z_]+)'\)/g)].map((m) => m[1]);
    expect([...actions].sort()).toEqual([...AUDIT_ACTIONS].sort());
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS "captacao_audit_log_action_check"/);
    expect(sql).toMatch(/"captacao_audit_log_action_fkey" FOREIGN KEY \("action"\) REFERENCES "captacao_audit_actions"\("code"\)/);
    expect(sql).toMatch(/"tickets_priority_type_fkey" FOREIGN KEY \("priority_type"\) REFERENCES "priority_types"\("code"\) ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID/);
  });

  it("transacional e idempotente", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS "captacao_audit_actions"/);
  });
});

describe("20261206000001_captacao_tipos_acao", () => {
  const sql = read("20261206000001_captacao_tipos_acao");
  const code = sql.replace(/--.*$/gm, "");

  it("transacional, com lock_timeout, aditiva (nada é dropado) e idempotente", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|TRUNCATE/i);
    expect(code).toContain('CREATE TABLE IF NOT EXISTS "captacao_tipos_acao"');
    expect(code).toContain('ADD COLUMN IF NOT EXISTS "action_type_id" INTEGER');
    expect(code).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "captacao_tipos_acao_nome_key_key" ON "captacao_tipos_acao"\("nome_key"\)/);
    expect(code).toMatch(/CREATE INDEX IF NOT EXISTS "captacao_campanhas_action_type_id_idx"/);
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}"`);
  });

  it("seed dos 7 tipos legados (nome_key já normalizada, ON CONFLICT DO NOTHING)", () => {
    const seed = /INSERT INTO "captacao_tipos_acao"[\s\S]*?ON CONFLICT \("nome_key"\) DO NOTHING;/.exec(code)![0];
    const rows = [...seed.matchAll(/\('([^']+)', '([^']+)', '([^']+)'\)/g)];
    expect(rows.map((r) => r[1])).toEqual(["Ação externa / móvel", "Mutirão", "Campanha online", "Fixa na unidade", "Estoque crítico", "Data comemorativa", "Outro"]);
    for (const r of rows) expect(r[2]).toBe(normalizeNameKey(r[1]));
  });

  it("backfill action_type -> action_type_id cobre os 7 códigos (desconhecido = outro) ANTES do SET NOT NULL; a coluna antiga fica", () => {
    const backfill = code.slice(code.indexOf('UPDATE "captacao_campanhas"'), code.indexOf("SET NOT NULL"));
    expect(backfill).toContain('c."action_type_id" IS NULL');
    for (const [codigo, nome] of Object.entries(LEGACY_TO_NAME).filter(([c]) => c !== "OUTRO")) expect(backfill).toContain(`WHEN '${codigo}' THEN '${normalizeNameKey(nome)}'`);
    expect(backfill).toContain("ELSE 'outro'");
    expect(code).toContain('ALTER COLUMN "action_type_id" SET NOT NULL');
    expect(code).not.toMatch(/DROP COLUMN "action_type"/);
    expect(code).toMatch(/FOREIGN KEY \("action_type_id"\) REFERENCES "captacao_tipos_acao"\("id"\) ON DELETE RESTRICT/);
  });

  it("o mapa código -> nome do backfill é o mesmo que o back usa ao gravar o código legado", () => {
    for (const [codigo, nome] of Object.entries(LEGACY_TO_NAME)) expect(legacyActionTypeCode(normalizeNameKey(nome))).toBe(codigo);
    expect(CAMPAIGN_ACTION_TYPES.every((c) => c in LEGACY_TO_NAME)).toBe(true);
  });

  it("ações de auditoria novas no lookup == ACTION_TYPE_AUDIT_ACTIONS", () => {
    const block = /INSERT INTO "captacao_audit_actions" \("code"\) VALUES([\s\S]*?)ON CONFLICT/.exec(sql)!;
    const actions = [...block[1].matchAll(/\('([A-Z_]+)'\)/g)].map((m) => m[1]);
    expect([...actions].sort()).toEqual([...ACTION_TYPE_AUDIT_ACTIONS].sort());
    expect([...ALL_AUDIT_ACTIONS]).toEqual(expect.arrayContaining(actions));
  });

  it("schema.prisma casa: model, FK RESTRICT, único e índice", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
    expect(schema).toMatch(/model CaptacaoTipoAcao \{[\s\S]*nomeKey\s+String\s+@unique @map\("nome_key"\)[\s\S]*@@map\("captacao_tipos_acao"\)/);
    expect(schema).toMatch(/actionTypeId\s+Int\s+@map\("action_type_id"\)/);
    expect(schema).toMatch(/tipoAcao\s+CaptacaoTipoAcao\s+@relation\(fields: \[actionTypeId\], references: \[id\], onDelete: Restrict\)/);
    expect(schema).toContain("@@index([actionTypeId])");
  });
});
