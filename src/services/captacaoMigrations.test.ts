import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { AUDIT_ACTIONS } from "./captacaoAudit.ts";
import { EMAIL_BODY_MAX, EMAIL_REQUEST_BODY_MAX, EMAIL_SUBJECT_MAX } from "../shared/captacao.ts";

/**
 * Revisão estática das migrations SQL da Captação (não há Postgres nos testes): numeração, idempotência e as
 * garantias do banco que o código assume (backfill do intervalo, imutabilidade das versões globais, CHECK da
 * auditoria alinhado a AUDIT_ACTIONS, migration B só com DROP ... IF EXISTS).
 */
const DIR = join(process.cwd(), "prisma", "migrations");
const sql = (name: string) => readFileSync(join(DIR, name, "migration.sql"), "utf8");
const noComments = (text: string) => text.replace(/--.*$/gm, "");
const A_INTERVALO = "20261030000001_captacao_intervalo_so_na_regra";
const A_GLOBAL = "20261030000002_captacao_consentimento_global";
const A_AUDIT = "20261030000003_captacao_audit_consentimento_global";
const B_DROP = "20261030000004_captacao_drop_agenda_consent_checks";
const C_HARDENING = "20261030000005_captacao_consent_global_hardening";
const D_POLITICA = "20261105000001_captacao_politica_email";
const E_CHECKIN = "20261106000001_captacao_checkin_senha";
const F_TEXTOS = "20261107000001_captacao_textos_email";
const G_DOADOR = "20261108000001_captacao_doador";
const DONOR_ACTIONS = ["DONOR_PROFILE_SAVE", "DONOR_PROFILE_PREFILL", "DONOR_PROFILE_ERASE"];

const actionsIn = (body: string) =>
  [...(/CHECK \("action" IN \(([^)]*)\)\)/.exec(body)![1]).matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);

describe("migrations 20261030*", () => {
  it("números livres, sequenciais e logo depois da última migration anterior", () => {
    const names = readdirSync(DIR).filter((n) => /^\d{14}_/.test(n)).sort();
    const mine = names.filter((n) => n.startsWith("20261030"));
    expect(mine).toEqual([A_INTERVALO, A_GLOBAL, A_AUDIT, B_DROP, C_HARDENING]);
    expect(names.indexOf(mine[0])).toBe(names.indexOf("20261029000005_captacao_pentest_hardening") + 1);
    expect(names.slice(names.indexOf(C_HARDENING))).toEqual([C_HARDENING, D_POLITICA, E_CHECKIN, F_TEXTOS, G_DOADOR]);
    expect(names.at(-1)).toBe(G_DOADOR);
  });

  it("aditivas: nenhuma migration nova dropa tabela ou coluna nem apaga dados", () => {
    for (const name of [A_INTERVALO, A_GLOBAL, A_AUDIT, B_DROP, C_HARDENING, D_POLITICA, E_CHECKIN, F_TEXTOS, G_DOADOR]) {
      const body = noComments(sql(name));
      expect(body, name).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
      expect(body, name).not.toMatch(/DELETE\s+FROM/i);
      // TRUNCATE só como evento de trigger de proteção (BEFORE TRUNCATE), nunca como comando
      expect(body, name).not.toMatch(/^\s*TRUNCATE\b/im);
    }
  });

  it("intervalo: backfill só onde NULL a partir da agenda, depois NOT NULL na regra; agenda ganha DEFAULT 15 (coluna não dropada)", () => {
    const body = sql(A_INTERVALO);
    expect(body).toMatch(
      /UPDATE "captacao_agenda_regras" r\s+SET "slot_interval_minutes" = a\."slot_interval_minutes"\s+FROM "captacao_agendas" a\s+WHERE r\."agenda_id" = a\."id" AND r\."slot_interval_minutes" IS NULL/,
    );
    expect(body.indexOf("UPDATE")).toBeLessThan(body.indexOf('ALTER TABLE "captacao_agenda_regras" ALTER COLUMN "slot_interval_minutes" SET NOT NULL'));
    expect(body).toContain('ALTER TABLE "captacao_agendas" ALTER COLUMN "slot_interval_minutes" SET DEFAULT 15');
    // O CHECK 5..720 da regra não é tocado (continua o override_check da migration original)
    expect(noComments(body)).not.toContain("override_check");
  });

  it("global: versões imutáveis (UPDATE e DELETE), UNIQUE(kind, version), CHECK de sha/kind/G-n, head de linha única e FK RESTRICT", () => {
    const body = sql(A_GLOBAL);
    expect(body).toMatch(/BEFORE UPDATE OR DELETE ON "captacao_global_consent_versions"/);
    expect(body).toContain('UNIQUE INDEX IF NOT EXISTS "captacao_global_consent_versions_kind_version_key"');
    expect(body).toContain("\"notice_sha256\" ~ '^[a-f0-9]{64}$'");
    expect(body).toContain("CHECK (\"kind\" IN ('PRIVACY', 'HEALTH', 'GUARDIAN'))");
    expect(body).toContain("\"version\" ~ '^G-[0-9]+$'");
    expect(body).toContain('CHECK ("id" = 1)');
    expect(body).toContain('INSERT INTO "captacao_global_consent_head" ("id") VALUES (1) ON CONFLICT DO NOTHING');
    expect(body).toMatch(/"consent_source" TEXT NOT NULL DEFAULT 'AGENDA'/);
    expect(body).toMatch(/FOREIGN KEY \("consent_global_version_id"\)[\s\S]*ON DELETE RESTRICT/);
    // Colunas legadas e a tabela por agenda não são tocadas; sem seed do texto global
    expect(noComments(body)).not.toMatch(/captacao_consent_versions|privacy_notice|health_consent_text|guardian_consent_text/);
    expect(body).not.toMatch(/INSERT INTO "captacao_global_consent_versions"/);
  });


  it("auditoria: a CHECK da migration ...0003 tem as ações até UPDATE_GLOBAL_CONSENT e adiciona details JSONB", () => {
    const body = sql(A_AUDIT);
    expect([...actionsIn(body)].sort()).toEqual(AUDIT_ACTIONS.filter((a) => a !== "UPDATE_DELIVERY_POLICY" && !DONOR_ACTIONS.includes(a)).sort());
    expect(actionsIn(body)).toContain("UPDATE_GLOBAL_CONSENT");
    expect(body).toContain('ADD COLUMN IF NOT EXISTS "details" JSONB');
  });

  it("política de e-mail: colunas NOT NULL com DEFAULT (agendas existentes = comportamento atual), 3 CHECKs e CHECK de auditoria == AUDIT_ACTIONS", () => {
    const body = sql(D_POLITICA);
    const code = noComments(body);
    expect(code).toContain("ADD COLUMN IF NOT EXISTS \"donor_email_mode\" TEXT NOT NULL DEFAULT 'REQUIRED'");
    expect(code).toContain("ADD COLUMN IF NOT EXISTS \"confirmation_mode\" TEXT NOT NULL DEFAULT 'EMAIL_CONFIRM'");
    expect(code).toContain("CHECK (\"donor_email_mode\" IN ('REQUIRED', 'OPTIONAL', 'OFF'))");
    expect(code).toContain("CHECK (\"confirmation_mode\" IN ('EMAIL_CONFIRM', 'NOTIFY_ONLY'))");
    // EMAIL_CONFIRM exige e-mail REQUIRED (isso também barra OFF + EMAIL_CONFIRM)
    expect(code).toContain("CHECK (\"confirmation_mode\" <> 'EMAIL_CONFIRM' OR \"donor_email_mode\" = 'REQUIRED')");
    // Cada CHECK é recriável (DROP ... IF EXISTS antes do ADD)
    expect(code.match(/ADD CONSTRAINT/g)!.length).toBe(4);
    expect(code.match(/DROP CONSTRAINT IF EXISTS/g)!.length).toBe(4);
    expect([...actionsIn(body)].sort()).toEqual(AUDIT_ACTIONS.filter((a) => !DONOR_ACTIONS.includes(a)).sort());
    expect(AUDIT_ACTIONS).toContain("UPDATE_DELIVERY_POLICY");
    // Aditiva e idempotente: não toca em dados nem remove coluna
    expect(code).not.toMatch(/\b(UPDATE|DELETE|INSERT)\b\s+(FROM|INTO|"|\w)/);
    expect(code).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
  });

  it("migration B: só DROP CONSTRAINT IF EXISTS dos 3 CHECKs por agenda, com reversão comentada", () => {
    const raw = sql(B_DROP);
    const statements = noComments(raw)
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toEqual([
      'ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_active_privacy_notice_check"',
      'ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_active_health_consent_check"',
      'ALTER TABLE "captacao_agendas" DROP CONSTRAINT IF EXISTS "captacao_agendas_active_guardian_consent_check"',
    ]);
    expect(raw).toMatch(/--\s+ALTER TABLE "captacao_agendas" ADD CONSTRAINT "captacao_agendas_active_privacy_notice_check"/);
    expect(raw).toMatch(/APLICAR SOMENTE DEPOIS/);
  });

  it("hardening: TRUNCATE barrado em versions e head; INSERT só da próxima versão; head só avança; sem DELETE", () => {
    const body = sql(C_HARDENING);
    const code = noComments(body);
    expect(code).toMatch(/BEFORE TRUNCATE ON "captacao_global_consent_versions"\s+FOR EACH STATEMENT/);
    expect(code).toMatch(/BEFORE TRUNCATE ON "captacao_global_consent_head"\s+FOR EACH STATEMENT/);
    expect(code).toMatch(/BEFORE DELETE ON "captacao_global_consent_head"/);
    expect(code).toMatch(/BEFORE UPDATE ON "captacao_global_consent_head"/);
    expect(code).toMatch(/BEFORE INSERT ON "captacao_global_consent_versions"/);
    // INSERT: versão canônica G-<n>, sem repetir kind+version e == vigente + 1 (head ainda em G-n no PUT)
    expect(code).toContain("!~ '^G-[1-9][0-9]*$'");
    expect(code).toMatch(/v\."kind" = NEW\."kind" AND v\."version" = NEW\."version"/);
    expect(code).toMatch(/substring\(NEW\."version" FROM 3\)::NUMERIC <> head_n \+ 1/);
    // UPDATE do head: existe em versions e estritamente maior que a atual (numérico, não lexicográfico)
    expect(code).toMatch(/NOT EXISTS \(SELECT 1 FROM "captacao_global_consent_versions" v WHERE v\."version" = NEW\."current_version"\)/);
    expect(code).toMatch(/substring\(NEW\."current_version" FROM 3\)::NUMERIC <= substring\(OLD\."current_version" FROM 3\)::NUMERIC/);
    // Não afrouxa nada nem apaga dado; funções e triggers recriáveis
    expect(code).not.toMatch(/DROP\s+(FUNCTION|TABLE|COLUMN)/i);
    expect(code.match(/CREATE TRIGGER/g)!.length).toBe(code.match(/DROP TRIGGER IF EXISTS/g)!.length);
    expect(code.match(/CREATE FUNCTION/g)).toBeNull();
  });

  it("hardening: ordem do PUT (INSERT das linhas antes do UPDATE do ponteiro) compatível com os triggers", () => {
    const src = readFileSync(join(process.cwd(), "src", "services", "captacaoConsentGlobal.ts"), "utf8");
    expect(src.indexOf("CaptacaoGlobalConsentModel.createVersion(")).toBeGreaterThan(0);
    expect(src.indexOf("CaptacaoGlobalConsentModel.createVersion(")).toBeLessThan(src.indexOf("CaptacaoGlobalConsentModel.moveHead("));
  });

  it("hardening: CHECK consent_source (AGENDA sem versão global; GLOBAL com versão e sha256), NOT VALID, recriável", () => {
    const body = noComments(sql(C_HARDENING));
    expect(body).toContain('DROP CONSTRAINT IF EXISTS "captacao_agendamentos_consent_source_check"');
    expect(body).toMatch(/\("consent_source" = 'AGENDA' AND "consent_global_version_id" IS NULL\)/);
    expect(body).toMatch(
      /\("consent_source" = 'GLOBAL' AND "consent_global_version_id" IS NOT NULL AND "consent_notice_sha256" IS NOT NULL\)\)\s+NOT VALID/,
    );
    expect(body.indexOf("DROP CONSTRAINT IF EXISTS")).toBeLessThan(body.indexOf("ADD CONSTRAINT"));
  });

  it("idempotência: nenhum CREATE/ADD COLUMN sem guarda", () => {
    for (const name of [A_INTERVALO, A_GLOBAL, A_AUDIT, C_HARDENING, D_POLITICA, E_CHECKIN, F_TEXTOS, G_DOADOR]) {
      const body = noComments(sql(name));
      expect(body, name).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
      expect(body, name).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
      expect(body, name).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    }
  });

  it("check-in: tipo 'scheduled' idempotente e ticket_id aditivo com índice único parcial, sem FK rígida", () => {
    const body = noComments(sql(E_CHECKIN));
    expect(body).toMatch(/INSERT INTO "priority_types"[\s\S]*'Agendado'[\s\S]*'scheduled'[\s\S]*ON CONFLICT \("code"\) DO NOTHING/);
    expect(body).toContain('ALTER TABLE "captacao_agendamentos" ADD COLUMN IF NOT EXISTS "ticket_id" INTEGER;');
    expect(body).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "captacao_agendamentos_ticket_id_key"\s+ON "captacao_agendamentos" \("ticket_id"\) WHERE "ticket_id" IS NOT NULL/);
    expect(body).not.toMatch(/FOREIGN KEY|REFERENCES/i);
    expect(body).not.toMatch(/UPDATE\s|DELETE\s/i);
    // o code do tipo do sistema é o mesmo da constante compartilhada
    expect(readFileSync(join(process.cwd(), "src", "shared", "types.ts"), "utf8")).toContain('SCHEDULED_PRIORITY_CODE = "scheduled"');
  });
});

describe("migration 20261107000001 (textos de e-mail por agenda)", () => {
  it("4 colunas TEXT NULL aditivas + CHECKs de tamanho (assunto 150, corpo 5000) recriáveis", () => {
    const body = noComments(sql(F_TEXTOS));
    for (const col of ["confirm_request_subject", "confirm_request_body", "confirmed_subject", "confirmed_body"]) {
      expect(body).toContain(`ADD COLUMN IF NOT EXISTS "${col}" TEXT;`);
      expect(body).toMatch(new RegExp(`DROP CONSTRAINT IF EXISTS "captacao_agendas_${col}_len_check"`));
    }
    expect(body).toMatch(/char_length\("confirm_request_subject"\) <= 150/);
    expect(body).toMatch(/char_length\("confirmed_subject"\) <= 150/);
    expect(body).toMatch(/char_length\("confirm_request_body"\) <= 1000/);
    expect(body).toMatch(/char_length\("confirmed_body"\) <= 5000/);
    expect(body).not.toMatch(/NOT NULL/i);
  });

  it("os limites dos CHECKs são os mesmos do schema zod (EMAIL_SUBJECT_MAX/EMAIL_BODY_MAX)", () => {
    const body = noComments(sql(F_TEXTOS));
    const limits = (col: string) => Number(new RegExp(`char_length\\("${col}"\\) <= (\\d+)`).exec(body)?.[1]);
    expect(limits("confirm_request_subject")).toBe(EMAIL_SUBJECT_MAX);
    expect(limits("confirmed_subject")).toBe(EMAIL_SUBJECT_MAX);
    expect(limits("confirm_request_body")).toBe(EMAIL_REQUEST_BODY_MAX);
    expect(limits("confirmed_body")).toBe(EMAIL_BODY_MAX);
  });
});

describe("migration 20261108000001 (cadastro de doador)", () => {
  const raw = () => sql(G_DOADOR);
  const code = () => noComments(raw());

  it("cabeçalho manda aplicar ANTES do código; aditiva e idempotente (sem DROP TABLE/COLUMN nem DML)", () => {
    expect(raw()).toMatch(/APLICAR ANTES do código/);
    expect(code()).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(code()).not.toMatch(/\b(UPDATE\s+"|DELETE\s+FROM|INSERT\s+INTO)/i);
    expect(code()).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(code()).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    expect(code()).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
  });

  it("captacao_doadores: lookup_key UNIQUE, dados sensíveis só cifrados (cpf_enc/phone_enc/birth_date_enc), sem saúde", () => {
    const body = code();
    expect(body).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "captacao_doadores_lookup_key_key" ON "captacao_doadores"("lookup_key")');
    for (const col of ["cpf_enc", "phone_enc", "birth_date_enc", "profile_consent_at", "profile_consent_sha256", "last_used_at"]) {
      expect(body).toContain(`"${col}"`);
    }
    expect(body).not.toMatch(/"cpf"|"phone"|"birth_date"|resposta|health|guardian/i);
  });

  it("códigos: hash, finalidade PREFILL|ERASE, attempts >= 0, FK com cascata para o cadastro", () => {
    const body = code();
    expect(body).toContain('"code_hash" TEXT NOT NULL');
    expect(body).toContain("\"purpose\" IN ('PREFILL', 'ERASE') AND \"attempts\" >= 0");
    expect(body).toMatch(/FOREIGN KEY \("donor_id"\) REFERENCES "captacao_doadores"\("id"\) ON DELETE CASCADE/);
  });

  it("agendamentos ganham save_profile (DEFAULT false) e profile_consent_sha256; outbox aceita DONOR_RECOVERY_CODE sem perder os kinds", () => {
    const body = code();
    expect(body).toContain('ADD COLUMN IF NOT EXISTS "save_profile" BOOLEAN NOT NULL DEFAULT false');
    expect(body).toContain('ADD COLUMN IF NOT EXISTS "profile_consent_sha256" TEXT');
    for (const kind of ["CONFIRMATION_REQUEST", "CONFIRMATION", "CANCELLATION", "DUPLICATE_ATTEMPT", "DONOR_RECOVERY_CODE"]) {
      expect(body).toContain(`'${kind}'`);
    }
    expect(body).toContain("'PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED'");
  });

  it("CHECK da auditoria == AUDIT_ACTIONS (inclui DONOR_PROFILE_*)", () => {
    expect([...actionsIn(raw())].sort()).toEqual([...AUDIT_ACTIONS].sort());
    for (const a of DONOR_ACTIONS) expect(AUDIT_ACTIONS).toContain(a);
  });
});
