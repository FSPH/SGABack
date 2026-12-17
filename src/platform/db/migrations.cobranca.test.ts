import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXPECTED_COBRANCA_PARTIAL_INDEXES } from "./expectedDbObjects.ts";
import { CAPTACAO_PERMISSION_DEFS } from "../../modules/captacao/domain/permissions.ts";
import { CHAMADA_PERMISSION_DEFS } from "../../modules/chamada/domain/permissions.ts";
import { ESTADOS_ACESSO } from "../../modules/cobranca/domain/estadoAcesso.ts";
import { REGUA_PADRAO } from "../../modules/cobranca/domain/regua.ts";

/** Revisão estática das migrations da cobrança (a execução real contra Postgres roda no job `migrations` do CI, em banco descartável). */
const DIR = join(process.cwd(), "prisma", "migrations");
const NAMES = ["20261218000001_cobranca_catalogo", "20261218000002_cobranca_conta_assinatura", "20261218000003_cobranca_eventos_regua_auditoria"];
const read = (name: string) => readFileSync(join(DIR, name, "migration.sql"), "utf8").replace(/\r\n/g, "\n");
const all = NAMES.map(read).join("\n");
const code = (sql: string) => sql.replace(/--.*$/gm, "");

describe("migrations da cobrança: segurança de deploy", () => {
  it.each(NAMES)("%s: transacional, com lock_timeout, rollback comentado", (name) => {
    const sql = read(name);
    expect(sql).toMatch(/^BEGIN;\nSET LOCAL lock_timeout = '15s';/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(sql).toMatch(/^-- Rollback/m);
  });

  it.each(NAMES)("%s: aditiva e idempotente (só CREATE ... IF NOT EXISTS e INSERT com guarda; nada existente é alterado)", (name) => {
    const sql = code(read(name));
    expect(sql).not.toMatch(/\b(DROP|ALTER|TRUNCATE)\b|\bDELETE FROM\b|(?<!ON )\bUPDATE\b/i); // (o ON DELETE/ON UPDATE das FKs não conta)
    expect(sql).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    expect(sql).not.toMatch(/CONCURRENTLY/);
    for (const insert of sql.match(/INSERT INTO[\s\S]*?;/g) ?? []) expect(insert, insert.slice(0, 60)).toMatch(/ON CONFLICT|WHERE NOT EXISTS/);
  });

  it("financeiro nunca em cascata: toda FK é ON DELETE RESTRICT", () => {
    const fks = code(all).match(/FOREIGN KEY[^\n]*/g) ?? [];
    expect(fks.length).toBeGreaterThan(10);
    for (const fk of fks) expect(fk).toContain("ON DELETE RESTRICT");
    expect(code(all)).not.toMatch(/ON DELETE (CASCADE|SET NULL)/);
  });

  it("cria exatamente as tabelas billing_* do schema.prisma", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
    const noSchema = [...schema.matchAll(/@@map\("(billing_[a-z_]+)"\)/g)].map((m) => m[1]).sort();
    const noSql = [...all.matchAll(/CREATE TABLE IF NOT EXISTS "(billing_[a-z_]+)"/g)].map((m) => m[1]).sort();
    expect(noSql).toEqual(noSchema);
    expect(noSql).toHaveLength(10);
  });

  it("nomes de objeto cabem nos 63 bytes do Postgres", () => {
    for (const m of all.matchAll(/(?:CONSTRAINT|INDEX IF NOT EXISTS) "([^"]+)"/g)) expect(m[1].length, m[1]).toBeLessThanOrEqual(63);
  });
});

describe("20261218000001_cobranca_catalogo", () => {
  const sql = read(NAMES[0]);

  it("preço: centavos > 0, brl, month; uma versão corrente por módulo (índice parcial); code do Núcleo barrado", () => {
    expect(sql).toMatch(/"billing_module_prices_amount_check" CHECK \("amount_cents" > 0\)/);
    expect(sql).toMatch(/"billing_module_prices_currency_check" CHECK \("currency" = 'brl'\)/);
    expect(sql).toMatch(/"billing_module_prices_interval_check" CHECK \("interval" = 'month'\)/);
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS "billing_module_prices_current_key" ON "billing_module_prices"\("module_id"\) WHERE "is_current"/);
    expect(sql).toMatch(/"code" NOT IN \('identidade', 'cobranca', 'nucleo'\)/);
    expect(sql).not.toMatch(/INSERT INTO "billing_module_prices"/); // preço é decisão do super-admin
  });

  it("os índices parciais esperados pelo diagnóstico existem nas migrations", () => {
    for (const nome of EXPECTED_COBRANCA_PARTIAL_INDEXES) expect(all, nome).toContain(`"${nome}"`);
  });

  /** Chaves do ARRAY[...] semeado para o módulo `code`. */
  const semeadas = (codigo: string): string[] => {
    const m = new RegExp(String.raw`\('${codigo}',[\s\S]*?ARRAY\[([^\]]*)\]::TEXT\[\]`).exec(sql);
    expect(m, codigo).not.toBeNull();
    return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  };
  const chamada = CHAMADA_PERMISSION_DEFS.map((d) => d.key);
  const captacao = CAPTACAO_PERMISSION_DEFS.map((d) => d.key);

  /**
   * Permissões criadas DEPOIS da semente entram por migration própria (o arquivo da semente nunca é reescrito):
   * `UPDATE "billing_modules" SET "permission_modules" = array_append("permission_modules", '<chave>') WHERE "code" = '<modulo>' AND NOT (...)`.
   */
  const acrescentadas = (codigo: string): string[] => {
    const later = readdirSync(DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name > NAMES[0])
      .map((d) => code(read(d.name)))
      .join("\n");
    const re = /array_append\("permission_modules", '([^']+)'\)\s*WHERE "code" = '(\w+)' AND NOT \('\1' = ANY\("permission_modules"\)\)/g;
    return [...later.matchAll(re)].filter((m) => m[2] === codigo).map((m) => m[1]);
  };

  it("a semente (+ chaves acrescentadas depois, com guarda) reflete o registro REAL de permissões: chamada (sem analytics.*), captacao e analytics; sem sobreposição", () => {
    expect([...semeadas("chamada")].sort()).toEqual(chamada.filter((k) => !k.startsWith("analytics.")).sort());
    expect([...semeadas("captacao"), ...acrescentadas("captacao")].sort()).toEqual([...captacao].sort());
    expect(acrescentadas("captacao")).toContain("captacao.chamadas.disparar");
    expect([...semeadas("analytics")].sort()).toEqual(chamada.filter((k) => k.startsWith("analytics.")).sort());
    const todas = [...semeadas("chamada"), ...semeadas("captacao"), ...acrescentadas("captacao"), ...semeadas("analytics")];
    expect(new Set(todas).size).toBe(todas.length);
    expect(new Set(todas)).toEqual(new Set([...chamada, ...captacao])); // nada de negócio fica de fora; Núcleo e platformOnly nunca entram
  });
});

describe("20261218000002_cobranca_conta_assinatura", () => {
  const sql = read(NAMES[1]);

  it("access_state == ESTADOS_ACESSO; exempt <=> ISENTA; isenção exige motivo; empresa 1:1 e stripe_customer_id únicos", () => {
    const check = /"billing_contas_access_state_check" CHECK \("access_state" IN \(([^)]*)\)\)/.exec(sql)!;
    expect([...check[1].matchAll(/'([A-Z]+)'/g)].map((m) => m[1])).toEqual([...ESTADOS_ACESSO]);
    expect(sql).toMatch(/CHECK \(\("access_state" = 'ISENTA'\) = "exempt"\)/);
    expect(sql).toMatch(/"billing_contas_exempt_reason_check" CHECK \(NOT "exempt" OR/);
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS "billing_contas_empresa_id_key"/);
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS "billing_contas_stripe_customer_id_key"/);
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS "billing_invoices_stripe_invoice_id_key"/);
  });

  it("backfill: TODA empresa existente vira isenta ISENTA ('padrao' para a Padrão, 'legado' para as demais), reexecutável", () => {
    const backfill = sql.slice(sql.indexOf('INSERT INTO "billing_contas"'));
    expect(backfill).toMatch(/FROM "empresas_operadoras" e/);
    expect(backfill).not.toMatch(/WHERE/); // sem filtro: todas
    expect(backfill).toMatch(/true, CASE WHEN e\."slug" = 'padrao' THEN 'padrao' ELSE 'legado' END, 'ISENTA'/);
    expect(backfill).toMatch(/ON CONFLICT \("empresa_id"\) DO NOTHING/);
  });

  it("item da assinatura guarda a versão de preço contratada (FK para billing_module_prices)", () => {
    expect(sql).toMatch(/"billing_subscription_items_price_id_fkey" FOREIGN KEY \("price_id"\) REFERENCES "billing_module_prices"/);
    expect(sql).toMatch(/"billing_subscription_items_quantity_check" CHECK \("quantity" > 0\)/);
  });
});

describe("20261218000003_cobranca_eventos_regua_auditoria", () => {
  const sql = read(NAMES[2]);

  it("webhook idempotente: stripe_event_id UNIQUE", () => {
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS "billing_stripe_events_stripe_event_id_key" ON "billing_stripe_events"\("stripe_event_id"\)/);
  });

  it("histórico: estados == ESTADOS_ACESSO", () => {
    const check = /"billing_state_history_states_check" CHECK \(\s*"to_state" IN \(([^)]*)\)/.exec(sql)!;
    expect([...check[1].matchAll(/'([A-Z]+)'/g)].map((m) => m[1])).toEqual([...ESTADOS_ACESSO]);
  });

  it("régua: ordem estrita, global completa e única (índice parcial), override único por empresa", () => {
    expect(sql).toMatch(/"billing_regua_order_check" CHECK \("dias_aviso" < "dias_restrita" AND "dias_restrita" < "dias_suspensa" AND "dias_suspensa" < "dias_cortada"\)/);
    expect(sql).toMatch(/"billing_regua_global_complete_check" CHECK \(\s*"empresa_id" IS NOT NULL\s*OR \(/);
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS "billing_regua_global_key" ON "billing_regua"\(\(true\)\) WHERE "empresa_id" IS NULL/);
    expect(sql).toMatch(/UNIQUE INDEX IF NOT EXISTS "billing_regua_empresa_id_key"/);
  });

  it("a linha global semeada == REGUA_PADRAO do domínio (trial 14; 0, 10, 30, 60; stale 48), reexecutável", () => {
    const m = /SELECT NULL, (\d+), (\d+), (\d+), (\d+), (\d+), (\d+)\s+WHERE NOT EXISTS/.exec(sql)!;
    const [trial, aviso, restrita, suspensa, cortada, stale] = m.slice(1).map(Number);
    expect({ trialDays: trial, diasAviso: aviso, diasRestrita: restrita, diasSuspensa: suspensa, diasCortada: cortada, staleHours: stale }).toEqual(REGUA_PADRAO);
  });

  it("os limites do CHECK da régua == limites do domínio", () => {
    expect(sql).toContain('"trial_days" BETWEEN 0 AND 365 AND "stale_hours" BETWEEN 1 AND 720');
    for (const c of ["dias_aviso", "dias_restrita", "dias_suspensa", "dias_cortada"]) expect(sql).toContain(`"${c}" BETWEEN 0 AND 730`);
  });
});
