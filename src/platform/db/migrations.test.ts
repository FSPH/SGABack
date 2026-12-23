import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import {
  EXPECTED_PARTIAL_INDEX_DEFS,
  EXPECTED_PARTIAL_INDEXES,
  EXPECTED_TRIGGER_DEFS,
  EXPECTED_TRIGGERS,
} from "./expectedDbObjects.ts";
import { WHATSAPP_CONFIG_DEFAULTS, WHATSAPP_LIMITS, WHATSAPP_SOURCES } from "../../modules/captacao/domain/notificacaoWhatsapp.ts";
import { CONVOCACAO_AUTO_DEFAULTS } from "../../modules/captacao/domain/convocacaoAutomatica.ts";
import { ACTION_TYPE_AUDIT_ACTIONS, AUDIT_ACTIONS as ALL_AUDIT_ACTIONS, CUSTOM_GOALS_AUDIT_ACTIONS, CAMPAIGN_INVITE_AUDIT_ACTIONS, CAMPAIGN_INVITE_CREATE_AUDIT_ACTIONS, BOOKING_PAGE_AUDIT_ACTIONS, NOTIFICACAO_AUDIT_ACTIONS, WHATSAPP_NOTIFICACAO_AUDIT_ACTIONS, STOCK_PARAMS_AUDIT_ACTIONS, CONVOCACAO_AUTO_AUDIT_ACTIONS, MENSAGEM_TEMPLATE_AUDIT_ACTIONS, DONOR_PHONE_AUDIT_ACTIONS } from "../../modules/captacao/application/captacaoAudit.ts";
import { ESTOQUE_PARAM_DEFAULTS, FATORES_RH, GRUPOS_ABO } from "../../modules/captacao/domain/estoqueParams.ts";
import { SHORT_CODE_ALPHABET, SHORT_CODE_LENGTH } from "../../modules/captacao/infra/captacaoToken.ts";
import { normalizeNameKey } from "../../modules/captacao/domain/captacao.ts";
import { BLOOD_TYPES, CAMPAIGN_ACTION_TYPES } from "../../modules/captacao/domain/captacaoCampanha.ts";
import { GOAL_LIMITS } from "../../modules/captacao/domain/captacaoMetas.ts";
import { legacyActionTypeCode } from "../../modules/captacao/domain/captacaoTipoAcao.ts";
import { MEDIA_TYPES, ROOM_TYPES, TICKET_STATUSES } from "../../modules/chamada/domain/domains.ts";
import { CONVOCACAO_MODOS, CONVOCACAO_SITUACOES, ENVIO_STATUSES } from "../../modules/captacao/domain/hemovidaConvocacao.ts";
import { ESTADOS_CONVERSA, MOTIVOS_BLOQUEIO, PERMANENCIAS, RESULTADOS_INBOX, TIPOS_ENVIO } from "../../modules/captacao/domain/convocacaoConversa.ts";

/**
 * Revisão estática de prisma/migrations (a execução real contra Postgres roda no job `migrations` do CI).
 */
const DIR = join(process.cwd(), "prisma", "migrations");
const read = (name: string) => readFileSync(join(DIR, name, "migration.sql"), "utf8");
/** Ações presentes até a migration 20261205 (as de tipo de ação entram em 20261206000001, as de metas em 20261207000001 e as do convite em 20261208000001, testadas abaixo). */
const AUDIT_ACTIONS = ALL_AUDIT_ACTIONS.filter((a) => !([...ACTION_TYPE_AUDIT_ACTIONS, ...CUSTOM_GOALS_AUDIT_ACTIONS, ...CAMPAIGN_INVITE_AUDIT_ACTIONS, ...CAMPAIGN_INVITE_CREATE_AUDIT_ACTIONS, ...BOOKING_PAGE_AUDIT_ACTIONS, ...NOTIFICACAO_AUDIT_ACTIONS, ...WHATSAPP_NOTIFICACAO_AUDIT_ACTIONS, ...STOCK_PARAMS_AUDIT_ACTIONS, ...CONVOCACAO_AUTO_AUDIT_ACTIONS, ...MENSAGEM_TEMPLATE_AUDIT_ACTIONS, ...DONOR_PHONE_AUDIT_ACTIONS] as readonly string[]).includes(a));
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

  it("com lock_timeout (transação gerida pelo Prisma), aditiva (nada é dropado) e idempotente", () => {
    expect(sql).toMatch(/SET LOCAL lock_timeout = '15s';/);
    expect(sql).not.toMatch(/^BEGIN;/m);
    expect(sql).not.toMatch(/^COMMIT;/m);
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
    expect(schema).toMatch(/model CaptacaoTipoAcao \{[\s\S]*nomeKey\s+String\s+@map\("nome_key"\)[\s\S]*@@unique\(\[empresaOperadoraId, nomeKey\]\)[\s\S]*@@map\("captacao_tipos_acao"\)/);
    expect(schema).toMatch(/actionTypeId\s+Int\s+@map\("action_type_id"\)/);
    expect(schema).toMatch(/tipoAcao\s+CaptacaoTipoAcao\s+@relation\(fields: \[actionTypeId\], references: \[id\], onDelete: Restrict\)/);
    expect(schema).toContain("@@index([actionTypeId])");
  });
});

describe("20261207000001_captacao_metas_personalizadas", () => {
  const sql = read("20261207000001_captacao_metas_personalizadas");
  const code = sql.replace(/--.*$/gm, "");
  const check = (name: string) => new RegExp(String.raw`ADD CONSTRAINT "${name}"\s+CHECK \(([\s\S]*?)\);`).exec(code)![1];

  it("transacional, com lock_timeout, aditiva (nada é dropado) e idempotente; colunas legadas ficam", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|TRUNCATE|ALTER TABLE "captacao_campanhas"/i);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)|CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    for (const t of ["captacao_campanha_metas", "captacao_campanha_meta_opcoes", "captacao_campanha_situacoes", "captacao_agendamento_metas"]) {
      expect(code).toContain(`CREATE TABLE IF NOT EXISTS "${t}"`);
    }
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}"`);
  });

  it("CHECKs espelham os limites do domínio (GOAL_LIMITS) e o tipo de resposta", () => {
    const metas = check("captacao_campanha_metas_check");
    expect(metas).toContain(`BETWEEN 1 AND ${GOAL_LIMITS.metaNome}`);
    expect(metas).toContain(`BETWEEN 1 AND ${GOAL_LIMITS.perguntaTexto}`);
    expect(metas).toContain(`IN ('LISTA', 'SIM_NAO')`);
    expect(metas).toContain(`"perguntar" = false OR "pergunta_texto" IS NOT NULL`);
    expect(metas).toContain(`"obrigatoria" = false OR "perguntar" = true`);
    const opcoes = check("captacao_campanha_meta_opcoes_check");
    expect(opcoes).toContain(`BETWEEN 1 AND ${GOAL_LIMITS.opcaoNome}`);
    expect(opcoes).toContain(`"meta" BETWEEN 1 AND ${GOAL_LIMITS.alvoMax}`);
    const situacoes = check("captacao_campanha_situacoes_check");
    expect(situacoes).toContain(`BETWEEN 1 AND ${GOAL_LIMITS.situacaoNome}`);
    expect(situacoes).toContain(`"meta" BETWEEN 1 AND ${GOAL_LIMITS.alvoMax}`);
    expect(situacoes).toContain(`BETWEEN 1 AND ${GOAL_LIMITS.perguntaTexto}`);
  });

  it("opção única por meta e nome; FKs: CASCADE nas definições, RESTRICT nas respostas (histórico preservado)", () => {
    expect(code).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanha_meta_opcoes_meta_id_nome_key" ON "captacao_campanha_meta_opcoes"\("meta_id", "nome"\)/);
    expect(code).toMatch(/"captacao_campanha_metas_campanha_id_fkey"\s+FOREIGN KEY \("campanha_id"\) REFERENCES "captacao_campanhas"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/"captacao_campanha_meta_opcoes_meta_id_fkey"\s+FOREIGN KEY \("meta_id"\) REFERENCES "captacao_campanha_metas"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/"captacao_campanha_situacoes_campanha_id_fkey"\s+FOREIGN KEY \("campanha_id"\) REFERENCES "captacao_campanhas"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/"captacao_agendamento_metas_agendamento_id_fkey"\s+FOREIGN KEY \("agendamento_id"\) REFERENCES "captacao_agendamentos"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/FOREIGN KEY \("meta_opcao_id", "meta_id"\) REFERENCES "captacao_campanha_meta_opcoes"\("id", "meta_id"\) ON DELETE RESTRICT/);
    expect(code).toMatch(/FOREIGN KEY \("situacao_id"\) REFERENCES "captacao_campanha_situacoes"\("id"\) ON DELETE RESTRICT/);
  });

  it("resposta é OU opção de meta OU situação; uma opção por meta e uma marcação por situação, por agendamento", () => {
    const c = check("captacao_agendamento_metas_check");
    expect(c).toContain(`"meta_id" IS NOT NULL AND "meta_opcao_id" IS NOT NULL AND "situacao_id" IS NULL`);
    expect(c).toContain(`"meta_id" IS NULL AND "meta_opcao_id" IS NULL AND "situacao_id" IS NOT NULL`);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS "captacao_agendamento_metas_meta_key" ON "captacao_agendamento_metas"\("agendamento_id", "meta_id"\) WHERE meta_id IS NOT NULL/);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS "captacao_agendamento_metas_situacao_key" ON "captacao_agendamento_metas"\("agendamento_id", "situacao_id"\) WHERE situacao_id IS NOT NULL/);
  });

  it("backfill: meta 'Tipo sanguíneo' só p/ campanha com JSON ou prioridade não vazios, 8 tipos na ordem, idempotente (NOT EXISTS + ON CONFLICT)", () => {
    const metaInsert = /INSERT INTO "captacao_campanha_metas"[\s\S]*?;\n/.exec(code)![0];
    expect(metaInsert).toContain("'Tipo sanguíneo', 'LISTA', false, false");
    expect(metaInsert).toContain(`"goal_by_blood_type" IS NOT NULL AND c."goal_by_blood_type" <> '{}'::jsonb`);
    expect(metaInsert).toContain(`cardinality(c."priority_blood_types") > 0`);
    expect(metaInsert).toMatch(/NOT EXISTS \(SELECT 1 FROM "captacao_campanha_metas" m WHERE m\."campanha_id" = c\."id" AND m\."nome" = 'Tipo sanguíneo'\)/);
    const opcaoInsert = /INSERT INTO "captacao_campanha_meta_opcoes"[\s\S]*?;\n/.exec(code)![0];
    const values = [...opcaoInsert.matchAll(/\('([A-Z+-]+)', (\d)\)/g)].map((m) => [m[1], Number(m[2])]);
    expect(values).toEqual(BLOOD_TYPES.map((t, i) => [t, i]));
    expect(opcaoInsert).toContain(`t."nome" = ANY (c."priority_blood_types")`);
    expect(opcaoInsert).toContain(`LEAST((c."goal_by_blood_type" ->> t."nome")::bigint, ${GOAL_LIMITS.alvoMax})`);
    expect(opcaoInsert).toMatch(/NOT EXISTS \(SELECT 1 FROM "captacao_campanha_meta_opcoes" o WHERE o\."meta_id" = m\."id"\)/);
    expect(opcaoInsert).toContain('ON CONFLICT ("meta_id", "nome") DO NOTHING');
    // tabelas e CHECKs existem ANTES do backfill
    expect(code.indexOf("captacao_campanha_meta_opcoes_check")).toBeLessThan(code.indexOf("INSERT INTO \"captacao_campanha_metas\""));
  });

  it("ação de auditoria nova no lookup == CUSTOM_GOALS_AUDIT_ACTIONS", () => {
    const block = /INSERT INTO "captacao_audit_actions" \("code"\) VALUES([\s\S]*?)ON CONFLICT/.exec(sql)!;
    const actions = [...block[1].matchAll(/\('([A-Z_]+)'\)/g)].map((m) => m[1]);
    expect([...actions].sort()).toEqual([...CUSTOM_GOALS_AUDIT_ACTIONS].sort());
    expect([...ALL_AUDIT_ACTIONS]).toEqual(expect.arrayContaining(actions));
  });

  it("schema.prisma casa: models, FK composta da resposta e únicos parciais", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
    for (const m of [
      /@@map\("captacao_campanha_metas"\)/,
      /@@map\("captacao_campanha_meta_opcoes"\)/,
      /@@map\("captacao_campanha_situacoes"\)/,
      /@@map\("captacao_agendamento_metas"\)/,
      /@@unique\(\[metaId, nome\]\)/,
      /fields: \[metaOpcaoId, metaId\], references: \[id, metaId\], onDelete: Restrict/,
      /@@unique\(\[agendamentoId, metaId\], map: "captacao_agendamento_metas_meta_key", where: raw\("meta_id IS NOT NULL"\)\)/,
      /@@unique\(\[agendamentoId, situacaoId\], map: "captacao_agendamento_metas_situacao_key", where: raw\("situacao_id IS NOT NULL"\)\)/,
    ]) {
      expect(schema).toMatch(m);
    }
  });
});

describe("20261208000001_captacao_convite_campanha", () => {
  const sql = read("20261208000001_captacao_convite_campanha");
  const code = sql.replace(/--.*$/gm, "");

  it("transacional, com lock_timeout, aditiva (nada dropado nem reescrito) e idempotente", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|TRUNCATE|UPDATE\s+"/i);
    expect(code).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)|CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}"`);
    expect(code).toContain('ADD COLUMN IF NOT EXISTS "invite_token_hash" TEXT;');
    expect(code).toContain('ADD COLUMN IF NOT EXISTS "invite_short_code" TEXT;');
    expect(code).toContain('ADD COLUMN IF NOT EXISTS "invite_rotated_at" TIMESTAMPTZ(3);');
  });

  it("sem coluna de token em claro; código curto UNIQUE; CHECKs espelham o alfabeto e o tamanho do código", () => {
    expect(code).not.toMatch(/"invite_token"/);
    expect(code).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanhas_invite_short_code_key" ON "captacao_campanhas"\("invite_short_code"\)/);
    expect(code).toContain(`"invite_token_hash" ~ '^[0-9a-f]{64}$'`);
    const klass = /"invite_short_code" ~ '\^\[([^\]]+)\]\{(\d+)\}\$'/.exec(code)!;
    const expanded = [...klass[1].matchAll(/(.)-(.)/g)].flatMap((m) =>
      Array.from({ length: m[2].charCodeAt(0) - m[1].charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(m[1].charCodeAt(0) + i)),
    );
    expect(expanded.join("")).toBe(SHORT_CODE_ALPHABET);
    expect(Number(klass[2])).toBe(SHORT_CODE_LENGTH);
  });

  it("ações de auditoria novas no lookup == CAMPAIGN_INVITE_AUDIT_ACTIONS (e fazem parte de AUDIT_ACTIONS)", () => {
    const block = /INSERT INTO "captacao_audit_actions" \("code"\) VALUES([\s\S]*?)ON CONFLICT/.exec(sql)!;
    const actions = [...block[1].matchAll(/\('([A-Z_]+)'\)/g)].map((m) => m[1]);
    expect([...actions].sort()).toEqual([...CAMPAIGN_INVITE_AUDIT_ACTIONS].sort());
    expect([...ALL_AUDIT_ACTIONS]).toEqual(expect.arrayContaining(actions));
  });

  it("schema.prisma casa: colunas mapeadas e código curto @unique", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
    expect(schema).toMatch(/inviteTokenHash\s+String\?\s+@map\("invite_token_hash"\)/);
    expect(schema).toMatch(/inviteShortCode\s+String\?\s+@unique @map\("invite_short_code"\)/);
    expect(schema).toMatch(/inviteRotatedAt\s+DateTime\?\s+@map\("invite_rotated_at"\) @db\.Timestamptz\(3\)/);
  });
});

describe("20261209000001_captacao_lgpd_agregados", () => {
  const sql = read("20261209000001_captacao_lgpd_agregados");
  const code = sql.replace(/--.*$/gm, "");
  const check = (name: string) => new RegExp(String.raw`ADD CONSTRAINT "${name}"\s+CHECK \(([\s\S]*?)\);`).exec(code)![1];

  it("existe, é transacional, com lock_timeout, aditiva (nada dropado nem apagado) e idempotente", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names).toContain("20261209000001_captacao_lgpd_agregados");
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|TRUNCATE/i);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)|ADD COLUMN (?!IF NOT EXISTS)|CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}"`);
    // único UPDATE: truncar ao dia o instante das respostas existentes (re-executar não muda nada: WHERE só pega quem ainda tem hora)
    expect([...code.matchAll(/UPDATE\s+"([a-z_]+)"/g)].map((m) => m[1])).toEqual(["captacao_agendamento_metas"]);
    expect(code).toMatch(/WHERE "created_at" <> date_trunc\('day', "created_at" AT TIME ZONE 'UTC'\) AT TIME ZONE 'UTC'/);
  });

  it("contadores agregados: um alvo só (opção OU situação), qtd >= 0, UNIQUE parcial por alvo (UPSERT atômico), sem dado pessoal nem instante", () => {
    expect(code).toContain('CREATE TABLE IF NOT EXISTS "captacao_campanha_meta_contagem"');
    const table = /CREATE TABLE IF NOT EXISTS "captacao_campanha_meta_contagem" \(([\s\S]*?)\n\);/.exec(code)![1];
    for (const col of ["campanha_id", "meta_opcao_id", "situacao_id", "qtd"]) expect(table).toContain(`"${col}"`);
    expect(table).not.toMatch(/agendamento|created_at|updated_at|donor|person/i);
    const c = check("captacao_campanha_meta_contagem_check");
    expect(c).toContain(`"meta_opcao_id" IS NOT NULL AND "situacao_id" IS NULL`);
    expect(c).toContain(`"meta_opcao_id" IS NULL AND "situacao_id" IS NOT NULL`);
    expect(c).toContain('"qtd" >= 0');
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS "captacao_campanha_meta_contagem_opcao_key" ON "captacao_campanha_meta_contagem"\("campanha_id", "meta_opcao_id"\) WHERE meta_opcao_id IS NOT NULL/);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS "captacao_campanha_meta_contagem_situacao_key" ON "captacao_campanha_meta_contagem"\("campanha_id", "situacao_id"\) WHERE situacao_id IS NOT NULL/);
  });

  it("FKs: campanha CASCADE; opção e situação NO ACTION (contador > 0 barra a remoção direta, sai em cascata com a campanha/meta)", () => {
    expect(code).toMatch(/"captacao_campanha_meta_contagem_campanha_id_fkey"\s+FOREIGN KEY \("campanha_id"\) REFERENCES "captacao_campanhas"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/"captacao_campanha_meta_contagem_meta_opcao_id_fkey"\s+FOREIGN KEY \("meta_opcao_id"\) REFERENCES "captacao_campanha_meta_opcoes"\("id"\) ON DELETE NO ACTION/);
    expect(code).toMatch(/"captacao_campanha_meta_contagem_situacao_id_fkey"\s+FOREIGN KEY \("situacao_id"\) REFERENCES "captacao_campanha_situacoes"\("id"\) ON DELETE NO ACTION/);
  });

  it("resposta sem o instante exato: default do banco vira o DIA (UTC); outbox ganha campanha_id (FK SET NULL, índice)", () => {
    expect(code).toMatch(/ALTER TABLE "captacao_agendamento_metas" ALTER COLUMN "created_at" SET DEFAULT \(date_trunc\('day'::text, \(now\(\) AT TIME ZONE 'UTC'::text\)\) AT TIME ZONE 'UTC'::text\)/);
    expect(code).toContain('ALTER TABLE "captacao_email_outbox" ADD COLUMN IF NOT EXISTS "campanha_id" INTEGER;');
    expect(code).toMatch(/"captacao_email_outbox_campanha_id_fkey"\s+FOREIGN KEY \("campanha_id"\) REFERENCES "captacao_campanhas"\("id"\) ON DELETE SET NULL/);
    expect(code).toContain('CREATE INDEX IF NOT EXISTS "captacao_email_outbox_campanha_id_idx" ON "captacao_email_outbox"("campanha_id")');
  });

  it("ação de auditoria nova no lookup == CAMPAIGN_INVITE_CREATE_AUDIT_ACTIONS (e faz parte de AUDIT_ACTIONS)", () => {
    const block = /INSERT INTO "captacao_audit_actions" \("code"\) VALUES([\s\S]*?)ON CONFLICT/.exec(sql)!;
    const actions = [...block[1].matchAll(/\('([A-Z_]+)'\)/g)].map((m) => m[1]);
    expect([...actions].sort()).toEqual([...CAMPAIGN_INVITE_CREATE_AUDIT_ACTIONS].sort());
    expect([...ALL_AUDIT_ACTIONS]).toEqual(expect.arrayContaining(actions));
  });

  it("schema.prisma casa: model do contador, created_at sem now() do Prisma, outbox.campanhaId", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
    for (const m of [
      /@@map\("captacao_campanha_meta_contagem"\)/,
      /@@unique\(\[campanhaId, metaOpcaoId\], map: "captacao_campanha_meta_contagem_opcao_key", where: raw\("meta_opcao_id IS NOT NULL"\)\)/,
      /@@unique\(\[campanhaId, situacaoId\], map: "captacao_campanha_meta_contagem_situacao_key", where: raw\("situacao_id IS NOT NULL"\)\)/,
      /fields: \[metaOpcaoId\], references: \[id\], onDelete: NoAction/,
      /createdAt DateTime @default\(dbgenerated\("\(date_trunc\('day'::text, \(now\(\) AT TIME ZONE 'UTC'::text\)\) AT TIME ZONE 'UTC'::text\)"\)\) @map\("created_at"\) @db\.Timestamptz\(3\)/,
      /campanhaId\s+Int\?\s+@map\("campanha_id"\)/,
    ]) {
      expect(schema).toMatch(m);
    }
  });
});

describe("multi-tenant (20261214000001..3)", () => {
  const M1 = "20261214000001_multitenant_tabelas_colunas";
  const M2 = "20261214000002_multitenant_backfill_padrao";
  const M3 = "20261214000003_multitenant_constraints";
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
  const strip = (s: string) => s.replace(/--.*$/gm, "");
  /** Tabelas com coluna direta do tenant (as demais herdam via FK). */
  const TENANT_TABLES = [
    "units", "totems", "services", "rooms", "tickets", "ticket_events", "workflows", "display_settings", "priority_types",
    "system_settings", "operator_directory", "captacao_agendas", "captacao_campanhas", "captacao_tipos_acao", "captacao_parceiros",
    "captacao_agendamentos", "captacao_global_consent_versions", "captacao_global_consent_head", "captacao_audit_log",
    "captacao_email_outbox", "captacao_email_quota", "captacao_doadores", "captacao_doador_codigos", "captacao_pagina_agendamento",
  ];

  it("sequenciais, depois da última migration antiga, transacionais e com lock_timeout", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    const i = names.indexOf(M1);
    expect(i).toBeGreaterThan(names.indexOf("20261213000001_captacao_pagina_agendamento"));
    expect(names.slice(i, i + 3)).toEqual([M1, M2, M3]);
    for (const m of [M1, M2, M3]) {
      const sql = read(m);
      expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
      expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
      expect(sql).toMatch(/Rollback/i);
    }
  });

  it("passo 1: só aditivo e idempotente; colunas do tenant NULLABLE e sem FK/índice/default", () => {
    const code = strip(read(M1));
    expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|TRUNCATE|UPDATE\s+"/i);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)|ADD COLUMN (?!IF NOT EXISTS)|CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}"`);
    for (const t of TENANT_TABLES) expect(code).toContain(`ALTER TABLE "${t}" ADD COLUMN IF NOT EXISTS "empresa_operadora_id" INTEGER;`);
    for (const t of ["empresas_operadoras", "users", "permissions", "roles", "role_permissions", "user_roles", "user_permission_overrides", "refresh_tokens", "auth_audit_log"]) {
      expect(code).toContain(`CREATE TABLE IF NOT EXISTS "${t}"`);
    }
  });

  it("sem papéis/permissões/usuários semeados em SQL e sem senha fixa (papéis nascem por tela; catálogo é sincronizado em runtime)", () => {
    for (const m of [M1, M2, M3]) {
      const code = strip(read(m));
      expect(code, m).not.toMatch(/INSERT INTO "(roles|permissions|role_permissions|user_roles|user_permission_overrides|users|refresh_tokens)"/i);
      expect(code, m).not.toMatch(/crypt\(|argon|password\s*(=|')/i);
    }
    expect(strip(read(M1))).not.toContain("is_system");
    expect(schema).not.toMatch(/isSystem|is_system/);
  });

  it("modelo de identidade: papel por empresa (NOT NULL, único por nome), papel->permissão, grant/deny por usuário, super-admin sem empresa", () => {
    const code = strip(read(M1));
    expect(code).toMatch(/CREATE TABLE IF NOT EXISTS "roles" \([\s\S]*?"empresa_operadora_id" INTEGER NOT NULL,/);
    expect(code).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "roles_empresa_operadora_id_nome_key" ON "roles"("empresa_operadora_id", "nome")');
    expect(code).toMatch(/"role_permissions_permission_key_fkey" FOREIGN KEY \("permission_key"\) REFERENCES "permissions"\("key"\)/);
    expect(code).toContain(`CHECK ("effect" IN ('GRANT', 'DENY'))`);
    expect(code).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "users_super_admin_email_key" ON "users"("email") WHERE empresa_operadora_id IS NULL');
    expect(code).toMatch(/users_tenant_check"\s+CHECK \(\("is_super_admin" AND "empresa_operadora_id" IS NULL\) OR \(NOT "is_super_admin" AND "empresa_operadora_id" IS NOT NULL\)\)/);
    // FKs compostas: papel e usuário do vínculo são da MESMA empresa
    expect(code).toMatch(/FOREIGN KEY \("user_id", "empresa_operadora_id"\) REFERENCES "users"\("id", "empresa_operadora_id"\)/);
    expect(code).toMatch(/FOREIGN KEY \("role_id", "empresa_operadora_id"\) REFERENCES "roles"\("id", "empresa_operadora_id"\)/);
    expect(code).toContain("\"token_hash\" ~ '^[0-9a-f]{64}$'");
  });

  it("passo 2: empresa Padrão (id 1, slug padrao), preenche todas as tabelas e é idempotente", () => {
    const code = strip(read(M2));
    expect(code).toContain(`INSERT INTO "empresas_operadoras" ("id", "nome", "slug") VALUES (1, 'Padrão', 'padrao') ON CONFLICT DO NOTHING`);
    for (const t of TENANT_TABLES) expect(code).toContain(`UPDATE "${t}" SET "empresa_operadora_id" = 1 WHERE "empresa_operadora_id" IS NULL;`);
    expect(code).not.toMatch(/DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|TRUNCATE/i);
    // triggers de imutabilidade do consentimento: fora só durante o backfill e reabilitados na mesma transação
    for (const trg of ["captacao_global_consent_versions_immutable", "captacao_global_consent_head_check_update"]) {
      expect(code.indexOf(`DISABLE TRIGGER "${trg}"`)).toBeGreaterThan(-1);
      expect(code.indexOf(`ENABLE TRIGGER "${trg}"`)).toBeGreaterThan(code.indexOf(`DISABLE TRIGGER "${trg}"`));
    }
  });

  it("passo 3: NOT NULL, FK RESTRICT e índice por tenant em todas as tabelas; uniques globais viram compostos", () => {
    const code = strip(read(M3));
    for (const t of TENANT_TABLES) {
      expect(code).toContain(`ALTER TABLE "${t}" ALTER COLUMN "empresa_operadora_id" SET NOT NULL`);
      expect(code).toContain(`"${t}_empresa_operadora_id_fkey" FOREIGN KEY ("empresa_operadora_id") REFERENCES "empresas_operadoras"("id") ON DELETE RESTRICT`);
    }
    // PKs compostas: trocadas num DO guardado por pg_constraint (idempotência própria)
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) if (!m[1].endsWith("_pkey")) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}"`);
    expect(code).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    for (const idx of ["priority_types_code_key", "captacao_agendas_slug_key", "captacao_campanhas_slug_key", "captacao_campanhas_campaign_code_key",
      "captacao_tipos_acao_nome_key_key", "captacao_parceiros_name_key_key", "captacao_parceiros_cnpj_key", "captacao_doadores_lookup_key_key",
      "captacao_global_consent_versions_kind_version_key"]) {
      expect(code).toContain(`DROP INDEX IF EXISTS "${idx}"`);
    }
    // os compostos são criados antes de dropar os globais
    expect(code.indexOf('"captacao_agendas_empresa_operadora_id_slug_key" ON')).toBeLessThan(code.indexOf('DROP INDEX IF EXISTS "captacao_agendas_slug_key"'));
    expect(code).toContain('PRIMARY KEY ("empresa_operadora_id", "key")');
    expect(code).toContain('PRIMARY KEY ("empresa_operadora_id", "operator_id")');
    // FK da prioridade: composta e continua NOT VALID (histórico órfão tolerado)
    expect(code).toMatch(/FOREIGN KEY \("empresa_operadora_id", "priority_type"\) REFERENCES "priority_types"\("empresa_operadora_id", "code"\)[^;]*NOT VALID;/);
    // singletons por empresa: sem CHECK id = 1; UNIQUE por empresa
    expect(code).toContain('DROP CONSTRAINT IF EXISTS "captacao_pagina_agendamento_single_check"');
    expect(code).toContain('DROP CONSTRAINT IF EXISTS "captacao_global_consent_head_single_row_check"');
    expect(code).toContain('"captacao_pagina_agendamento_empresa_operadora_id_key" ON "captacao_pagina_agendamento"("empresa_operadora_id")');
    expect(code).toContain('"captacao_global_consent_head_empresa_operadora_id_key" ON "captacao_global_consent_head"("empresa_operadora_id")');
  });

  it("passo 3: funções dos triggers do consentimento escopadas por empresa (triggers e defs inalterados)", () => {
    const code = strip(read(M3));
    expect(code).toMatch(/captacao_global_consent_versions_check_insert\(\)[\s\S]*?v\."empresa_operadora_id" = NEW\."empresa_operadora_id" AND v\."kind" = NEW\."kind"/);
    expect(code).toMatch(/h\."empresa_operadora_id" = NEW\."empresa_operadora_id"/);
    expect(code).toMatch(/captacao_global_consent_head_check_update\(\)[\s\S]*?não muda de empresa/);
    expect(code).not.toMatch(/CREATE TRIGGER|DROP TRIGGER/);
    expect(EXPECTED_TRIGGERS).toContain("captacao_global_consent_head_check_update");
  });

  it("schema.prisma casa: tenant em todas as tabelas, uniques compostos e modelos de identidade sem papel semente", () => {
    for (const t of TENANT_TABLES) {
      const body = schema.split(/^model /m).find((b) => b.includes(`@@map("${t}")`));
      expect(body, t).toBeDefined();
      expect(body, t).toContain('@map("empresa_operadora_id")');
    }
    for (const u of [
      /@@unique\(\[empresaOperadoraId, slug\]\)/, /@@unique\(\[empresaOperadoraId, code\]\)/, /@@unique\(\[empresaOperadoraId, nomeKey\]\)/,
      /@@unique\(\[empresaOperadoraId, nameKey\]\)/, /@@unique\(\[empresaOperadoraId, lookupKey\]\)/, /@@unique\(\[empresaOperadoraId, nome\]\)/,
      /@@id\(\[empresaOperadoraId, key\]\)/, /@@id\(\[empresaOperadoraId, operatorId\]\)/,
    ]) expect(schema).toMatch(u);
    expect(schema).toMatch(/model Role \{[\s\S]*?empresaOperadoraId\s+Int\s+@map\("empresa_operadora_id"\)[\s\S]*?@@map\("roles"\)/);
    expect(schema).toMatch(/permissoesTeto\s+String\[\]\s+@default\(\[\]\) @map\("permissoes_teto"\)/);
  });
});

describe("identidade (20261215000001): permissions_version", () => {
  const M = "20261215000001_identidade_permissions_version";
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
  const strip = (s: string) => s.replace(/--.*$/gm, "");

  it("migration NOVA e idempotente (não reescreve as já aplicadas): coluna com IF NOT EXISTS e DEFAULT 0", () => {
    const code = strip(read(M));
    expect(code).toMatch(/ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "permissions_version" INTEGER NOT NULL DEFAULT 0/);
    expect(code).not.toMatch(/DROP |TRUNCATE|DELETE /i);
  });

  it("schema.prisma casa com a coluna", () => {
    expect(schema).toMatch(/permissionsVersion\s+Int\s+@default\(0\) @map\("permissions_version"\)/);
  });
});

describe("identidade (20261217000001): e-mail globalmente único", () => {
  const M = "20261217000001_identidade_email_unico_global";
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("migration NOVA, transacional, com lock_timeout, idempotente, aborta em duplicados (sem apagar dados) e com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261216000001_multitenant_remove_default"));
    const sql = read(M);
    expect(sql).toMatch(/^BEGIN;\r?\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    const code = sql.replace(/--.*$/gm, "");
    expect(code).toMatch(/GROUP BY lower\(email\) HAVING count\(\*\) > 1/);
    expect(code).toMatch(/RAISE EXCEPTION/);
    expect(code).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "users_email_lower_key" ON "users" (lower("email"));');
    expect(code).not.toMatch(/DROP |TRUNCATE|DELETE |UPDATE /i);
    expect(sql).toMatch(/-- Rollback \(manual\): DROP INDEX IF EXISTS "users_email_lower_key";/);
  });

  it("schema.prisma documenta a unicidade global (índice funcional só em SQL)", () => {
    expect(schema).toMatch(/GLOBALMENTE único/);
    expect(schema).toContain("users_email_lower_key");
  });
});

describe("multi-tenant (20261216000001): remove o DEFAULT transitório do tenant", () => {
  const M = "20261216000001_multitenant_remove_default";
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("migration NOVA, transacional, com lock_timeout, idempotente (só colunas que ainda têm default) e com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261215000001_identidade_permissions_version"));
    const sql = read(M);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    const code = sql.replace(/--.*$/gm, "");
    expect(code).toMatch(/column_name = 'empresa_operadora_id'\s+AND column_default IS NOT NULL/);
    expect(code).toMatch(/ALTER COLUMN "empresa_operadora_id" DROP DEFAULT/);
    expect(code).not.toMatch(/DROP TABLE|DROP COLUMN|TRUNCATE|DELETE |UPDATE /i);
    expect(sql).toMatch(/-- Rollback/);
  });

  it("schema.prisma não tem mais @default em empresaOperadoraId (e não há mais defaultEmpresa.ts)", () => {
    expect(schema).not.toMatch(/empresaOperadoraId\s+Int\s+@default/);
    expect(existsSync(join(process.cwd(), "src", "platform", "tenant", "defaultEmpresa.ts"))).toBe(false);
  });
});

describe("20261221000001_hemovida_convocacao", () => {
  const M = "20261221000001_hemovida_convocacao";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("transacional, com lock_timeout, aditiva e idempotente, com rollback comentado", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/DROP |TRUNCATE|DELETE FROM|ALTER TABLE/i);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
  });

  it("CHECKs == constantes do domínio (tipos, situação do estoque, modo, status do envio)", () => {
    const list = (constraint: string) =>
      [...new RegExp(`"${constraint}"\\s+CHECK \\("\\w+" IN \\(([^)]*)\\)\\)`).exec(code)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(list("hemovida_convocacao_tipo_sanguineo_check")).toEqual([...BLOOD_TYPES]);
    // Migration original (antes da ampliação a qualquer situação de estoque: 20261227000001).
    expect(list("hemovida_convocacao_situacao_estoque_check")).toEqual(["CRITICO", "EMERGENCIA"]);
    expect(list("hemovida_convocacao_modo_check")).toEqual([...CONVOCACAO_MODOS]);
    // Migration original (antes do CANCELED, que veio com a conversa: 20261225000001).
    expect(list("hemovida_convocacao_envio_status_check")).toEqual(ENVIO_STATUSES.filter((st) => st !== "CANCELED"));
  });

  it("FKs: envio em CASCADE com a convocação; usuário SET NULL; empresa RESTRICT", () => {
    expect(code).toMatch(/"hemovida_convocacao_envio_convocacao_id_fkey"\s+FOREIGN KEY \("convocacao_id"\) REFERENCES "hemovida_convocacao"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/"hemovida_convocacao_criado_por_user_id_fkey"\s+FOREIGN KEY \("criado_por_user_id"\) REFERENCES "users"\("id"\) ON DELETE SET NULL/);
    expect(code.match(/REFERENCES "empresas_operadoras"\("id"\) ON DELETE RESTRICT/g)).toHaveLength(2);
  });

  it("índices: único (convocação, registro), fila, cooldown e histórico; nomes <= 63 caracteres e iguais ao schema.prisma", () => {
    const names = [...code.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual([
      "hemovida_convocacao_empresa_operadora_id_created_at_idx",
      "hemovida_convocacao_envio_convocacao_id_registro_key",
      "hemovida_convocacao_envio_status_next_attempt_at_idx",
      "hemovida_conv_envio_empresa_registro_created_idx",
      "hemovida_convocacao_envio_convocacao_id_idx",
    ]);
    for (const n of names) expect(n.length).toBeLessThanOrEqual(63);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS "hemovida_convocacao_envio_convocacao_id_registro_key"\s+ON "hemovida_convocacao_envio"\("convocacao_id", "registro"\)/);
    expect(schema).toContain('map: "hemovida_conv_envio_empresa_registro_created_idx"');
  });

  it("acrescenta a permissão nova ao módulo comercial 'captacao' com guarda (reexecutável)", () => {
    expect(code).toMatch(
      /array_append\("permission_modules", 'captacao\.chamadas\.disparar'\)\s*WHERE "code" = 'captacao' AND NOT \('captacao\.chamadas\.disparar' = ANY\("permission_modules"\)\)/,
    );
  });
});

describe("20261222000001_hemovida_estoque_param", () => {
  const M = "20261222000001_hemovida_estoque_param";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("transacional, com lock_timeout, aditiva e idempotente, com rollback comentado", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/DROP |TRUNCATE|DELETE FROM|ALTER TABLE/i);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    expect(code.match(/ON CONFLICT/g)).toHaveLength(2);
  });

  it("CHECKs de grupo/fator == constantes do domínio; ordem das faixas e não-negativos no banco", () => {
    const list = (constraint: string) =>
      [...new RegExp(`"${constraint}"\\s+CHECK \\("\\w+" IN \\(([^)]*)\\)\\)`).exec(code)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(list("hemovida_estoque_param_grupoabo_check")).toEqual([...GRUPOS_ABO]);
    expect(list("hemovida_estoque_param_fatorrh_check")).toEqual([...FATORES_RH]);
    expect(code).toContain('"hemovida_estoque_param_ordem_check"');
    expect(code).toContain('"hemovida_estoque_param_nao_negativo_check"');
  });

  it("DEFAULTs das colunas e seed == ESTOQUE_PARAM_DEFAULTS; seed cobre os 8 tipos de cada empresa", () => {
    for (const [col, v] of Object.entries(ESTOQUE_PARAM_DEFAULTS)) expect(code).toMatch(new RegExp(`"${col}"\\s+\\w+(\\(10,2\\))?\\s+NOT NULL DEFAULT ${v},`));
    const d = ESTOQUE_PARAM_DEFAULTS;
    expect(code).toContain(`SELECT e."id", t."grupoabo", t."fatorrh", ${[d.estoque_min, d.estoque_emergencia, d.estoque_critico_min, d.estoque_critico_max, d.estoque_alerta_min, d.estoque_alerta_max, d.estoque_ideal].join(", ")}`);
    const tipos = [...code.matchAll(/\('(A|B|AB|O)','([+-])'\)/g)].map((m) => `${m[1]}${m[2]}`);
    expect(tipos).toEqual(GRUPOS_ABO.flatMap((g) => FATORES_RH.map((f) => `${g}${f}`)));
  });

  it("FK da empresa em CASCADE; único (empresa, grupo, fator) com o mesmo nome do schema.prisma", () => {
    expect(code).toMatch(/"hemovida_estoque_param_empresa_operadora_id_fkey"\s+FOREIGN KEY \("empresa_operadora_id"\) REFERENCES "empresas_operadoras"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS "hemovida_estoque_param_empresa_tipo_key"\s+ON "hemovida_estoque_param"\("empresa_operadora_id", "grupoabo", "fatorrh"\)/);
    expect(schema).toContain('map: "hemovida_estoque_param_empresa_tipo_key"');
  });

  it("ação de auditoria nova no lookup == STOCK_PARAMS_AUDIT_ACTIONS", () => {
    const actions = [...code.matchAll(/INSERT INTO "captacao_audit_actions" \("code"\) VALUES \('([A-Z_]+)'\)/g)].map((m) => m[1]);
    expect(actions).toEqual([...STOCK_PARAMS_AUDIT_ACTIONS]);
    expect([...ALL_AUDIT_ACTIONS]).toEqual(expect.arrayContaining(actions));
  });
});

describe("20261223000001_captacao_notificacao_whatsapp", () => {
  const M = "20261223000001_captacao_notificacao_whatsapp";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("transacional, com lock_timeout, aditiva e idempotente, com rollback comentado", () => {
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN/i);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    expect(code.match(/ON CONFLICT/g)).toHaveLength(1);
  });

  it("nomes de índice/constraint explícitos com até 63 caracteres e iguais aos map: do schema.prisma", () => {
    const nomes = [...code.matchAll(/(?:INDEX IF NOT EXISTS|CONSTRAINT) "([^"]+)"/g)].map((x) => x[1]);
    expect(nomes.length).toBeGreaterThan(10);
    for (const n of nomes) expect(n.length, n).toBeLessThanOrEqual(63);
    for (const n of ["captacao_notif_wa_config_empresa_key", "captacao_notif_wa_dest_empresa_telefone_key", "captacao_notif_wa_outbox_empresa_status_next_idx", "captacao_notif_wa_outbox_empresa_created_idx"]) {
      expect(code).toContain(`"${n}"`);
      expect(schema).toContain(`map: "${n}"`);
    }
  });

  it("DEFAULTs da config == WHATSAPP_CONFIG_DEFAULTS; limites do CHECK == WHATSAPP_LIMITS", () => {
    const d = WHATSAPP_CONFIG_DEFAULTS;
    expect(code).toContain(`"delay_min_ms" INTEGER NOT NULL DEFAULT ${d.delayMinMs},`);
    expect(code).toContain(`"delay_max_ms" INTEGER NOT NULL DEFAULT ${d.delayMaxMs},`);
    expect(code).toContain(`"batch_size" INTEGER NOT NULL DEFAULT ${d.batchSize},`);
    expect(code).toContain(`"max_per_hour" INTEGER NOT NULL DEFAULT ${d.maxPerHour},`);
    expect(code).toContain(`"enabled" BOOLEAN NOT NULL DEFAULT false,`);
    expect(code).toContain(`"body" TEXT NOT NULL DEFAULT E'${d.body.replace(/\n/g, "\\n")}',`);
    expect(code).toContain(`"batch_size" BETWEEN ${WHATSAPP_LIMITS.batchSize.min} AND ${WHATSAPP_LIMITS.batchSize.max}`);
    expect(code).toContain(`"max_per_hour" BETWEEN ${WHATSAPP_LIMITS.maxPerHour.min} AND ${WHATSAPP_LIMITS.maxPerHour.max}`);
    expect(code).toContain(`char_length("body") BETWEEN ${WHATSAPP_LIMITS.body.min} AND ${WHATSAPP_LIMITS.body.max}`);
    expect(code).toContain(`"delay_max_ms" <= ${WHATSAPP_LIMITS.delayMaxMs}`);
  });

  it("FK da empresa em RESTRICT nas 3 tabelas; source == WHATSAPP_SOURCES; telefone 55+11 dígitos", () => {
    expect(code.match(/_empresa_operadora_id_fkey"\s+FOREIGN KEY \("empresa_operadora_id"\) REFERENCES "empresas_operadoras"\("id"\) ON DELETE RESTRICT/g)).toHaveLength(3);
    const src = /"source" IN \(([^)]*)\)/.exec(code)![1];
    expect([...src.matchAll(/'([^']+)'/g)].map((x) => x[1])).toEqual([...WHATSAPP_SOURCES]);
    expect(code).toContain(`"telefone" ~ '^55[0-9]{11}$'`);
  });

  it("ações de auditoria novas no lookup == WHATSAPP_NOTIFICACAO_AUDIT_ACTIONS", () => {
    const actions = [...code.matchAll(/^\s+\('([A-Z_]+)'\),?$/gm)].map((x) => x[1]);
    expect(actions).toEqual([...WHATSAPP_NOTIFICACAO_AUDIT_ACTIONS]);
    expect([...ALL_AUDIT_ACTIONS]).toEqual(expect.arrayContaining(actions));
  });
});

describe("20261224000001_captacao_convocacao_automatica", () => {
  const M = "20261224000001_captacao_convocacao_automatica";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("aditiva, idempotente e transacional (depois de 20261223000001_captacao_notificacao_whatsapp)", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261223000001_captacao_notificacao_whatsapp"));
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(code).not.toMatch(/\bDROP TABLE\b/);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
  });

  it("nomes de índice/constraint com até 63 caracteres e iguais ao map: do schema.prisma; padrões == defaults do domínio", () => {
    for (const n of [...code.matchAll(/(?:INDEX IF NOT EXISTS|CONSTRAINT) "([^"]+)"/g)].map((x) => x[1])) expect(n.length, n).toBeLessThanOrEqual(63);
    expect(code).toContain('"captacao_conv_auto_config_empresa_key"');
    expect(schema).toContain('map: "captacao_conv_auto_config_empresa_key"');
    expect(code).toContain('"enabled" BOOLEAN NOT NULL DEFAULT false,');
    expect(code).toContain(`"ddd_prioritario" TEXT NOT NULL DEFAULT '${CONVOCACAO_AUTO_DEFAULTS.dddPrioritario}',`);
    expect(code).toContain("FOREIGN KEY (\"empresa_operadora_id\") REFERENCES \"empresas_operadoras\"(\"id\") ON DELETE RESTRICT");
  });

  it("ações de auditoria novas no lookup == CONVOCACAO_AUTO_AUDIT_ACTIONS", () => {
    const actions = [...code.matchAll(/^\s+\('([A-Z_]+)'\),?$/gm)].map((x) => x[1]);
    expect(actions).toEqual([...CONVOCACAO_AUTO_AUDIT_ACTIONS]);
    expect([...ALL_AUDIT_ACTIONS]).toEqual(expect.arrayContaining(actions));
  });
});

describe("20261230000001_captacao_convocacao_auto_parametros", () => {
  const M = "20261230000001_captacao_convocacao_auto_parametros";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("migration NOVA depois da última, transacional, aditiva e idempotente, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261229000001_hemovida_mensagem_template"));
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN|^\s*UPDATE /im);
    for (const col of ["tipo_alvo", "priorizar_frequencia", "priorizar_recencia", "max_destinatarios", "cooldown_dias"]) {
      expect(code).toContain(`ADD COLUMN IF NOT EXISTS "${col}"`);
    }
  });

  it("padrões das colunas == CONVOCACAO_AUTO_DEFAULTS e == schema.prisma; CHECKs com nome <= 63 caracteres", () => {
    const d = CONVOCACAO_AUTO_DEFAULTS;
    expect(code).toContain(`"tipo_alvo" TEXT NOT NULL DEFAULT '${d.tipoAlvo}'`);
    expect(code).toContain(`"priorizar_frequencia" BOOLEAN NOT NULL DEFAULT ${d.priorizarFrequencia}`);
    expect(code).toContain(`"priorizar_recencia" BOOLEAN NOT NULL DEFAULT ${d.priorizarRecencia}`);
    expect(code).toContain(`"max_destinatarios" INTEGER NOT NULL DEFAULT ${d.maxDestinatarios}`);
    expect(code).toMatch(/"cooldown_dias" INTEGER;/);
    expect(schema).toMatch(/tipoAlvo\s+String\s+@default\("EXATO"\)/);
    expect(schema).toMatch(/maxDestinatarios\s+Int\s+@default\(500\)/);
    expect(code).toContain(`CHECK ("tipo_alvo" IN ('EXATO', 'COMPATIVEIS'))`);
    expect(code).toContain('CHECK ("max_destinatarios" BETWEEN 1 AND 500)');
    expect(code).toContain('CHECK ("cooldown_dias" IS NULL OR "cooldown_dias" BETWEEN 0 AND 365)');
    for (const n of [...code.matchAll(/CONSTRAINT "([^"]+)"/g)].map((x) => x[1])) expect(n.length, n).toBeLessThanOrEqual(63);
  });
});

describe("20261224000002_hemovida_doador_espelho", () => {
  const M = "20261224000002_hemovida_doador_espelho";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("migration NOVA depois da última, transacional, com lock_timeout, aditiva e idempotente, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261224000001_captacao_convocacao_automatica"));
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN|^\s*UPDATE /im);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    expect(code.match(/ON CONFLICT DO NOTHING/g)).toHaveLength(1);
  });

  it("pg_trgm opcional: a criação da extensão não derruba o deploy e o índice trigram só nasce se a extensão existir", () => {
    expect(code).toMatch(/CREATE EXTENSION IF NOT EXISTS pg_trgm;\nEXCEPTION WHEN insufficient_privilege[^\n]*THEN\n\s+RAISE WARNING/);
    expect(code).toMatch(/IF EXISTS \(SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'\) THEN\n\s+EXECUTE 'CREATE INDEX IF NOT EXISTS "hemovida_doador_espelho_busca_trgm_idx" '/);
    // ordem: extensão -> tabelas/índices -> seed
    expect(code.indexOf("CREATE EXTENSION")).toBeLessThan(code.indexOf("CREATE TABLE"));
    expect(code.lastIndexOf("CREATE TABLE")).toBeLessThan(code.indexOf("INSERT INTO"));
  });

  it("minimização (LGPD) e escopo global: sem documento/numident e sem empresa_operadora_id nas 3 tabelas", () => {
    expect(code).not.toMatch(/documento|numident|empresa_operadora_id/i);
    expect(schema).not.toMatch(/model HemovidaDoadorEspelho \{[^}]*documento/);
  });

  it("CHECKs: telefone_status, linha única do estado (id = 1, semeada), status/origem do log", () => {
    expect(code).toContain(`CHECK ("telefone_status" IN ('ok', 'corrigido', 'fixo', 'invalido'))`);
    expect(code).toContain(`CHECK ("id" = 1)`);
    expect(code).toContain(`CHECK ("ultimo_status" IS NULL OR "ultimo_status" IN ('SUCESSO', 'FALHA', 'ABORTADO'))`);
    expect(code).toContain(`CHECK ("origem" IN ('AGENDADO', 'MANUAL', 'CLI'))`);
    expect(code).toContain(`CHECK ("status" IN ('EM_ANDAMENTO', 'SUCESSO', 'FALHA', 'ABORTADO'))`);
    expect(code).toContain(`INSERT INTO "hemovida_doador_sync_estado" ("id") VALUES (1) ON CONFLICT DO NOTHING;`);
  });

  it("FKs do solicitante em SET NULL; nomes de índice/constraint <= 63 caracteres e iguais aos map: do schema.prisma", () => {
    expect(code.match(/FOREIGN KEY \("solicitado_por_(user|empresa)_id"\) REFERENCES "(users|empresas_operadoras)"\("id"\) ON DELETE SET NULL/g)).toHaveLength(2);
    const nomes = [...code.matchAll(/(?:INDEX IF NOT EXISTS|CONSTRAINT) "([^"]+)"/g)].map((x) => x[1]);
    expect(nomes.length).toBeGreaterThan(10);
    for (const n of nomes) expect(n.length, n).toBeLessThanOrEqual(63);
    for (const n of [
      "hemovida_doador_espelho_tipo_proxima_idx", "hemovida_doador_espelho_proxima_idx", "hemovida_doador_espelho_ddd_idx",
      "hemovida_doador_espelho_nome_registro_idx", "hemovida_doador_espelho_busca_trgm_idx", "hemovida_doador_sync_execucao_iniciado_idx",
    ]) {
      expect(code).toContain(`"${n}"`);
      expect(schema).toContain(`map: "${n}"`);
    }
  });
});

describe("migrations 20261224: sem colisão entre captacao_convocacao_automatica e hemovida_doador_espelho", () => {
  const nomes = (m: string) =>
    [...read(m).replace(/--.*$/gm, "").matchAll(/(?:INDEX IF NOT EXISTS|CONSTRAINT|CREATE TABLE IF NOT EXISTS) "([^"]+)"/g)].map((x) => x[1]);

  it("prefixos de timestamp únicos por pasta (sem duas migrations com o mesmo prefixo nesta janela)", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(names.filter((n) => n.startsWith("20261224000001_"))).toEqual(["20261224000001_captacao_convocacao_automatica"]);
    expect(names.filter((n) => n.startsWith("20261224000002_"))).toEqual(["20261224000002_hemovida_doador_espelho"]);
    expect(names).not.toContain("20261224000001_hemovida_doador_espelho");
  });

  it("nomes de tabela/índice/constraint não se repetem entre as duas", () => {
    const a = nomes("20261224000001_captacao_convocacao_automatica");
    const b = nomes("20261224000002_hemovida_doador_espelho");
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(a.filter((n) => b.includes(n))).toEqual([]);
  });
});

describe("20261226000001_hemovida_convocacao_agenda_restrict", () => {
  const M = "20261226000001_hemovida_convocacao_agenda_restrict";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

  it("migration NOVA depois da conversa, transacional, com lock_timeout, idempotente, sem tocar dados, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261225000002_hemovida_convocacao_conversa"));
    expect(names.filter((n) => n.startsWith("20261226000001_"))).toEqual([M]);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN|^\s*UPDATE /im);
    expect(code).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}";`);
  });

  it("agenda_id continua NULLABLE (legado NULL; a exigência é da aplicação) e sem CHECK", () => {
    expect(code.match(/ADD COLUMN IF NOT EXISTS "agenda_id" INTEGER;/g)).toHaveLength(2);
    expect(code).not.toMatch(/NOT NULL|CHECK/);
  });

  it("as duas FKs de agenda viram RESTRICT, com os nomes do schema.prisma (que também diz Restrict)", () => {
    expect(code).toMatch(/"hemovida_convocacao_agenda_id_fkey"\s+FOREIGN KEY \("agenda_id"\) REFERENCES "captacao_agendas"\("id"\) ON DELETE RESTRICT/);
    expect(code).toMatch(/"captacao_conv_auto_config_agenda_id_fkey"\s+FOREIGN KEY \("agenda_id"\) REFERENCES "captacao_agendas"\("id"\) ON DELETE RESTRICT/);
    expect(code).not.toMatch(/SET NULL/);
    expect(schema).toMatch(/agenda\s+CaptacaoAgenda\?\s+@relation\(fields: \[agendaId\], references: \[id\], onDelete: Restrict\)/);
    expect(schema).toMatch(/onDelete: Restrict, map: "captacao_conv_auto_config_agenda_id_fkey"/);
  });
});

describe("20261227000001_hemovida_convocacao_situacao_ampliada", () => {
  const M = "20261227000001_hemovida_convocacao_situacao_ampliada";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");

  it("migration NOVA depois da última, transacional, com lock_timeout, idempotente, sem tocar dados, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261226000001_hemovida_convocacao_agenda_restrict"));
    expect(names.filter((n) => n.startsWith("20261227000001_"))).toEqual([M]);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN|^\s*UPDATE /im);
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}";`);
  });

  it("CHECK == CONVOCACAO_SITUACOES (todas as situações de estoque passam a ser convocáveis)", () => {
    const list = (constraint: string) =>
      [...new RegExp(`"${constraint}"\\s+CHECK \\("\\w+" IN \\(([^)]*)\\)\\)`).exec(code)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(list("hemovida_convocacao_situacao_estoque_check")).toEqual([...CONVOCACAO_SITUACOES]);
  });
});

describe("20261229000001_hemovida_mensagem_template", () => {
  const M = "20261229000001_hemovida_mensagem_template";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");

  it("migration NOVA depois da última, transacional, com lock_timeout, idempotente, sem tocar dados, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261227000001_hemovida_convocacao_situacao_ampliada"));
    expect(names.filter((n) => n.startsWith("20261229000001_"))).toEqual([M]);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN|^\s*UPDATE /im);
    expect(code).toMatch(/CREATE TABLE IF NOT EXISTS "hemovida_mensagem_template"/);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS "hemovida_mensagem_template_empresa_operadora_id_key"/);
  });
});

describe("20261225000002_hemovida_convocacao_conversa", () => {
  const M = "20261225000002_hemovida_convocacao_conversa";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
  const list = (constraint: string) =>
    [...new RegExp(`"${constraint}"\\s+CHECK \\([\\s\\S]*?"\\w+" IN \\(([^)]*)\\)`).exec(code)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  it("migration NOVA depois da última, transacional, com lock_timeout, idempotente, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261224000002_hemovida_doador_espelho"));
    expect(names.filter((n) => n.startsWith("20261225000002_"))).toEqual([M]);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN|^\s*UPDATE /im);
    expect(code).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    // toda constraint adicionada por ALTER é recriável (DROP IF EXISTS antes do ADD)
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}";`);
  });

  it("CHECKs == constantes do domínio (estado, permanência, motivo, resultado, tipo e status do envio)", () => {
    expect(list("hemovida_conv_conversa_estado_check")).toEqual([...ESTADOS_CONVERSA]);
    expect(list("hemovida_conv_conversa_permanencia_check")).toEqual([...PERMANENCIAS]);
    expect(list("hemovida_bloqueio_contato_motivo_check")).toEqual([...MOTIVOS_BLOQUEIO]);
    expect(list("hemovida_whatsapp_inbox_resultado_check")).toEqual([...RESULTADOS_INBOX]);
    // o CHECK do tipo foi recriado depois (20270102000002, + REFORMULE_PERMANENCIA): aqui vale a lista da época
    expect(list("hemovida_convocacao_envio_tipo_check")).toEqual(TIPOS_ENVIO.filter((t) => t !== "REFORMULE_PERMANENCIA"));
    expect(list("hemovida_convocacao_envio_status_check")).toEqual([...ENVIO_STATUSES]);
    // permanência só quando RECUSADA (com IS NOT NULL: NULL IN (...) passaria no CHECK)
    expect(code).toMatch(/"estado" = 'RECUSADA' AND "permanencia" IS NOT NULL AND "permanencia" IN/);
    expect(code).toMatch(/OR \("estado" <> 'RECUSADA' AND "permanencia" IS NULL\)/);
  });

  it("bloqueio GLOBAL (sem empresa) com UNIQUE no telefone; inbox com hash único", () => {
    const bloqueio = /CREATE TABLE IF NOT EXISTS "hemovida_bloqueio_contato" \(([\s\S]*?)\n\);/.exec(code)![1];
    expect(bloqueio).not.toMatch(/empresa_operadora_id/);
    expect(bloqueio).toMatch(/PRIMARY KEY \("telefone_chave"\)/);
    expect(code).toMatch(/UNIQUE INDEX IF NOT EXISTS "hemovida_whatsapp_inbox_mensagem_hash_key"\s+ON "hemovida_whatsapp_inbox"\("mensagem_hash"\)/);
  });

  it("uma conversa aberta por telefone e UNIQUE (convocação, registro) só para tipo CONVOCACAO (o índice total antigo cai)", () => {
    expect(code).toMatch(
      /UNIQUE INDEX IF NOT EXISTS "hemovida_conv_conversa_aberta_telefone_key"\s+ON "hemovida_convocacao_conversa"\("telefone_chave"\)\s+WHERE \("estado" = 'AGUARDANDO_RESPOSTA' OR \("estado" = 'RECUSADA' AND "permanencia" = 'PENDENTE'\)\);/,
    );
    expect(code).toContain('DROP INDEX IF EXISTS "hemovida_convocacao_envio_convocacao_id_registro_key";');
    expect(code).toMatch(
      /UNIQUE INDEX IF NOT EXISTS "hemovida_conv_envio_convocacao_registro_key"\s+ON "hemovida_convocacao_envio"\("convocacao_id", "registro"\)\s+WHERE \("tipo" = 'CONVOCACAO'\);/,
    );
    expect(code.indexOf("DROP INDEX IF EXISTS")).toBeLessThan(code.indexOf('"hemovida_conv_envio_convocacao_registro_key"'));
    expect(schema).toMatch(/@@unique\(\[convocacaoId, registro\], map: "hemovida_conv_envio_convocacao_registro_key", where: raw\("tipo = 'CONVOCACAO'"\)\)/);
    expect(schema).not.toMatch(/@@unique\(\[convocacaoId, registro\]\)/);
  });

  it("FKs: conversa CASCADE com convocação/envio e RESTRICT com a empresa; envio -> conversa/inbox e agenda em SET NULL", () => {
    expect(code).toMatch(/FOREIGN KEY \("empresa_operadora_id"\) REFERENCES "empresas_operadoras"\("id"\) ON DELETE RESTRICT/);
    expect(code).toMatch(/FOREIGN KEY \("convocacao_id"\) REFERENCES "hemovida_convocacao"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/FOREIGN KEY \("envio_id"\) REFERENCES "hemovida_convocacao_envio"\("id"\) ON DELETE CASCADE/);
    expect(code).toMatch(/FOREIGN KEY \("conversa_id"\) REFERENCES "hemovida_convocacao_conversa"\("id"\) ON DELETE SET NULL/);
    expect(code).toMatch(/FOREIGN KEY \("origem_inbound_id"\) REFERENCES "hemovida_whatsapp_inbox"\("id"\) ON DELETE SET NULL/);
    expect(code.match(/FOREIGN KEY \("agenda_id"\) REFERENCES "captacao_agendas"\("id"\) ON DELETE SET NULL/g)).toHaveLength(2);
    // agenda_id nullable (o legado fica NULL; a exigência é da aplicação)
    expect(code.match(/ADD COLUMN IF NOT EXISTS "agenda_id" INTEGER;/g)).toHaveLength(2);
  });

  it("nomes de índice/constraint <= 63 caracteres e os explícitos iguais aos map: do schema.prisma", () => {
    const nomes = [...code.matchAll(/(?:INDEX IF NOT EXISTS|CONSTRAINT(?: IF EXISTS)?) "([^"]+)"/g)].map((x) => x[1]);
    expect(nomes.length).toBeGreaterThan(20);
    for (const n of nomes) expect(n.length, n).toBeLessThanOrEqual(63);
    for (const n of [
      "hemovida_conv_conversa_envio_id_key", "hemovida_conv_conversa_aberta_telefone_key", "hemovida_conv_conversa_link_token_hash_key",
      "hemovida_conv_conversa_convocacao_id_idx", "hemovida_conv_conversa_empresa_created_idx", "hemovida_conv_envio_convocacao_registro_key",
      "hemovida_conv_envio_conversa_id_idx", "hemovida_conv_envio_origem_inbound_id_idx", "captacao_conv_auto_config_agenda_id_idx",
      "hemovida_conv_envio_conversa_id_fkey", "hemovida_conv_envio_origem_inbound_id_fkey", "captacao_conv_auto_config_agenda_id_fkey",
      "hemovida_conv_conversa_empresa_operadora_id_fkey", "hemovida_conv_conversa_convocacao_id_fkey", "hemovida_conv_conversa_envio_id_fkey",
    ]) {
      expect(code).toContain(`"${n}"`);
      expect(schema).toContain(`map: "${n}"`);
    }
  });
});

describe("20261231000001_captacao_audit_telefone_doador", () => {
  const M = "20261231000001_captacao_audit_telefone_doador";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");

  it("migration NOVA depois da última, transacional, idempotente, só o lookup de auditoria, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20261230000001_captacao_convocacao_auto_parametros"));
    expect(names.filter((n) => n.startsWith("20261231000001_"))).toEqual([M]);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP |ALTER TABLE|CREATE TABLE|^\s*UPDATE /im);
    expect(code).toMatch(/ON CONFLICT \("code"\) DO NOTHING;/);
  });

  it("ações de auditoria novas no lookup == DONOR_PHONE_AUDIT_ACTIONS", () => {
    const actions = [...code.matchAll(/^\s+\('([A-Z_]+)'\),?$/gm)].map((x) => x[1]);
    expect(actions).toEqual([...DONOR_PHONE_AUDIT_ACTIONS]);
    expect([...ALL_AUDIT_ACTIONS]).toEqual(expect.arrayContaining(actions));
  });
});

describe("20270102000001_hemovida_mensagem_template_respostas", () => {
  const M = "20270102000001_hemovida_mensagem_template_respostas";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");
  const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
  const COLUNAS = {
    resposta_sim_sem_agenda_texto: ["respostaSimSemAgendaTexto", "hemovida_mensagem_template_resposta_sim_sem_agenda_len_check"],
    permanencia_mantida_texto: ["permanenciaMantidaTexto", "hemovida_mensagem_template_permanencia_mantida_len_check"],
    confirma_bloqueio_texto: ["confirmaBloqueioTexto", "hemovida_mensagem_template_confirma_bloqueio_len_check"],
  } as const;

  it("migration NOVA depois da última, transacional, com lock_timeout, idempotente, aditiva, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBeGreaterThan(names.indexOf("20270101000001_hemovida_mensagem_template_resposta_nao"));
    expect(names.filter((n) => n.startsWith("20270102000001_"))).toEqual([M]);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(sql).toMatch(/^-- Rollback/m);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN|^\s*UPDATE /im);
    expect(code).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    for (const m of code.matchAll(/ADD CONSTRAINT "([^"]+)"/g)) expect(code).toContain(`DROP CONSTRAINT IF EXISTS "${m[1]}";`);
  });

  it("três colunas TEXT nullable sem default, cada uma com CHECK de tamanho == MENSAGEM_TEMPLATE_MAX e mapeada no schema.prisma", async () => {
    const { MENSAGEM_TEMPLATE_MAX } = await import("../../modules/captacao/domain/hemovidaMensagemTemplate.ts");
    for (const [coluna, [campo, check]] of Object.entries(COLUNAS)) {
      expect(code).toContain(`ADD COLUMN IF NOT EXISTS "${coluna}" TEXT;`);
      expect(code).toMatch(new RegExp(`"${check}"\\s+CHECK \\(char_length\\("${coluna}"\\) <= ${MENSAGEM_TEMPLATE_MAX}\\);`));
      expect(check.length).toBeLessThanOrEqual(63);
      expect(schema).toMatch(new RegExp(`${campo}\\s+String\\?\\s+@map\\("${coluna}"\\)`));
    }
  });
});

describe("20270102000002_hemovida_convocacao_envio_reformule_permanencia", () => {
  const M = "20270102000002_hemovida_convocacao_envio_reformule_permanencia";
  const sql = read(M).replace(/\r\n/g, "\n");
  const code = sql.replace(/--.*$/gm, "");

  it("migration NOVA depois da 20270102000001, transacional, com lock_timeout, idempotente, só troca o CHECK, com rollback comentado", () => {
    const names = readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    expect(names.indexOf(M)).toBe(names.indexOf("20270102000001_hemovida_mensagem_template_respostas") + 1);
    expect(names.filter((n) => n.startsWith("20270102000002_"))).toEqual([M]);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
    expect(code).not.toMatch(/TRUNCATE|DELETE FROM|DROP TABLE|DROP COLUMN|ADD COLUMN|^\s*UPDATE /im);
    expect(code).toContain('DROP CONSTRAINT IF EXISTS "hemovida_convocacao_envio_tipo_check";');
    expect(code.indexOf("DROP CONSTRAINT IF EXISTS")).toBeLessThan(code.indexOf("ADD CONSTRAINT"));
  });

  it("CHECK do tipo == TIPOS_ENVIO completo, na mesma ordem", () => {
    const lista = [.../"hemovida_convocacao_envio_tipo_check"\s+CHECK \("tipo" IN \(([^)]*)\)\)/.exec(code)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(lista).toEqual([...TIPOS_ENVIO]);
    expect(lista).toContain("REFORMULE_PERMANENCIA");
  });

  it("rollback documenta o UPDATE das linhas REFORMULE_PERMANENCIA antes de recriar o CHECK antigo", () => {
    const rollback = sql.slice(sql.indexOf("-- Rollback"), sql.indexOf("BEGIN;"));
    expect(rollback).toMatch(/--\s+UPDATE "hemovida_convocacao_envio" SET "tipo" = 'REFORMULE' WHERE "tipo" = 'REFORMULE_PERMANENCIA';/);
    expect(rollback.indexOf("UPDATE")).toBeLessThan(rollback.indexOf("ADD CONSTRAINT"));
    expect(rollback).not.toContain("'REFORMULE_PERMANENCIA', 'CONFIRMA_BLOQUEIO'");
  });
});
