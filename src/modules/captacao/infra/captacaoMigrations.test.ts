import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { ACTION_TYPE_AUDIT_ACTIONS, AUDIT_ACTIONS as ALL_AUDIT_ACTIONS, CUSTOM_GOALS_AUDIT_ACTIONS, CAMPAIGN_INVITE_AUDIT_ACTIONS, CAMPAIGN_INVITE_CREATE_AUDIT_ACTIONS, BOOKING_PAGE_AUDIT_ACTIONS, NOTIFICACAO_AUDIT_ACTIONS, WHATSAPP_NOTIFICACAO_AUDIT_ACTIONS, STOCK_PARAMS_AUDIT_ACTIONS, CONVOCACAO_AUTO_AUDIT_ACTIONS, MENSAGEM_TEMPLATE_AUDIT_ACTIONS, DONOR_PHONE_AUDIT_ACTIONS } from "../application/captacaoAudit.ts";
import { EMAIL_BODY_MAX, EMAIL_REQUEST_BODY_MAX, EMAIL_SUBJECT_MAX, LIMITS } from "../domain/captacao.ts";
import {
  BLOOD_TYPES,
  CAMPAIGN_ACTION_TYPES,
  CAMPAIGN_AUDIENCE_KINDS,
  CAMPAIGN_LOCATION_TYPES,
  CAMPAIGN_STATUSES,
} from "../domain/captacaoCampanha.ts";

/**
 * Revisão estática das migrations SQL da Captação (não há Postgres nos testes): numeração, idempotência e as
 * garantias do banco que o código assume (backfill do intervalo, imutabilidade das versões globais, CHECK da
 * auditoria alinhado a AUDIT_ACTIONS, migration B só com DROP ... IF EXISTS).
 */
/** Ações vigentes nestas migrations (arquivo): as de tipo de ação só entram em 20261206000001 (ver platform/db/migrations.test.ts). */
const AUDIT_ACTIONS = ALL_AUDIT_ACTIONS.filter((a) => !([...ACTION_TYPE_AUDIT_ACTIONS, ...CUSTOM_GOALS_AUDIT_ACTIONS, ...CAMPAIGN_INVITE_AUDIT_ACTIONS, ...CAMPAIGN_INVITE_CREATE_AUDIT_ACTIONS, ...BOOKING_PAGE_AUDIT_ACTIONS, ...NOTIFICACAO_AUDIT_ACTIONS, ...WHATSAPP_NOTIFICACAO_AUDIT_ACTIONS, ...STOCK_PARAMS_AUDIT_ACTIONS, ...CONVOCACAO_AUTO_AUDIT_ACTIONS, ...MENSAGEM_TEMPLATE_AUDIT_ACTIONS, ...DONOR_PHONE_AUDIT_ACTIONS] as readonly string[]).includes(a));
const DIR = join(process.cwd(), "prisma", "migrations_archive");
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
const H_CAMPANHAS = "20261109000001_captacao_campanhas";
const I_PARCEIROS = "20261110000001_captacao_parceiros";
const K_VINCULAR_AGENDA = "20261112000001_captacao_campanha_vincular_agenda";
const J_DADOS_DOADOR = "20261111000001_captacao_campanha_dados_doador";
const DONOR_ACTIONS = ["DONOR_PROFILE_SAVE", "DONOR_PROFILE_PREFILL", "DONOR_PROFILE_ERASE"];
const CAMPAIGN_ACTIONS = ["CREATE_CAMPAIGN", "UPDATE_CAMPAIGN", "DELETE_CAMPAIGN", "SET_CAMPAIGN_STATUS", "GENERATE_CAMPAIGN_AGENDA"];
const PARTNER_ACTIONS = ["CREATE_PARTNER", "UPDATE_PARTNER", "SET_PARTNER_ACTIVE", "DELETE_PARTNER"];
const LINK_ACTIONS = ["LINK_CAMPAIGN_AGENDA", "UNLINK_CAMPAIGN_AGENDA"];
/** Ações que só entram depois da migration do doador (campanhas e parceiros). */
const AFTER_DONOR = [...CAMPAIGN_ACTIONS, ...PARTNER_ACTIONS, ...LINK_ACTIONS];
/** Colunas de captacao_campanhas dropadas pela migration de parceiros (viraram dado do parceiro). */
const DROPPED_CAMPAIGN_COLUMNS = ["coordinator_name", "coordinator_email", "coordinator_phone", "partner_name", "partner_logo_url"];

const actionsIn = (body: string) =>
  [...(/CHECK \("action" IN \(([^)]*)\)\)/.exec(body)![1]).matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);

describe("migration campanha_vincular_agenda (auditoria)", () => {
  it("só recria a CHECK da auditoria (DROP IF EXISTS antes do ADD), == AUDIT_ACTIONS completo, sem DDL de tabela/coluna", () => {
    const body = noComments(sql(K_VINCULAR_AGENDA));
    expect(body.indexOf("DROP CONSTRAINT IF EXISTS")).toBeLessThan(body.indexOf("ADD CONSTRAINT"));
    expect(body).not.toMatch(/CREATE\s|ADD\s+COLUMN|DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|UPDATE\s/i);
    expect([...actionsIn(body)].sort()).toEqual([...AUDIT_ACTIONS].sort());
    for (const a of LINK_ACTIONS) expect(AUDIT_ACTIONS).toContain(a);
  });
});

describe("migration campanha_dados_doador (required_fields)", () => {
  it("aditiva e idempotente: coluna JSONB nula sem default/backfill e CHECK de objeto recriada com DROP IF EXISTS", () => {
    const body = noComments(sql(J_DADOS_DOADOR));
    expect(body).toContain('ADD COLUMN IF NOT EXISTS "required_fields" JSONB;');
    expect(body).not.toMatch(/DEFAULT|UPDATE\s|NOT NULL/i);
    expect(body.indexOf("DROP CONSTRAINT IF EXISTS")).toBeLessThan(body.indexOf("ADD CONSTRAINT"));
    expect(body).toMatch(/"required_fields" IS NULL OR jsonb_typeof\("required_fields"\) = 'object'/);
  });
});

describe("migrations 20261030*", () => {
  it("números livres, sequenciais e logo depois da última migration anterior", () => {
    const names = readdirSync(DIR).filter((n) => /^\d{14}_/.test(n)).sort();
    const mine = names.filter((n) => n.startsWith("20261030"));
    expect(mine).toEqual([A_INTERVALO, A_GLOBAL, A_AUDIT, B_DROP, C_HARDENING]);
    expect(names.indexOf(mine[0])).toBe(names.indexOf("20261029000005_captacao_pentest_hardening") + 1);
    expect(names.slice(names.indexOf(C_HARDENING))).toEqual([C_HARDENING, D_POLITICA, E_CHECKIN, F_TEXTOS, G_DOADOR, H_CAMPANHAS, I_PARCEIROS, J_DADOS_DOADOR, K_VINCULAR_AGENDA]);
    expect(names.at(-1)).toBe(K_VINCULAR_AGENDA);
  });

  it("aditivas: nenhuma migration nova dropa tabela ou coluna nem apaga dados", () => {
    for (const name of [A_INTERVALO, A_GLOBAL, A_AUDIT, B_DROP, C_HARDENING, D_POLITICA, E_CHECKIN, F_TEXTOS, G_DOADOR, H_CAMPANHAS, J_DADOS_DOADOR, K_VINCULAR_AGENDA]) {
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
    expect([...actionsIn(body)].sort()).toEqual(AUDIT_ACTIONS.filter((a) => a !== "UPDATE_DELIVERY_POLICY" && !DONOR_ACTIONS.includes(a) && !AFTER_DONOR.includes(a)).sort());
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
    expect([...actionsIn(body)].sort()).toEqual(AUDIT_ACTIONS.filter((a) => !DONOR_ACTIONS.includes(a) && !AFTER_DONOR.includes(a)).sort());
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
    const src = readFileSync(join(process.cwd(), "src", "modules", "captacao", "application", "captacaoConsentGlobal.ts"), "utf8");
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
    for (const name of [A_INTERVALO, A_GLOBAL, A_AUDIT, C_HARDENING, D_POLITICA, E_CHECKIN, F_TEXTOS, G_DOADOR, H_CAMPANHAS, I_PARCEIROS]) {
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
    expect(readFileSync(join(process.cwd(), "src", "modules", "chamada", "domain", "types.ts"), "utf8")).toContain('SCHEDULED_PRIORITY_CODE = "scheduled"');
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

  it("CHECK da auditoria tem as ações até DONOR_PROFILE_* (as de campanha entram na migration seguinte)", () => {
    expect([...actionsIn(raw())].sort()).toEqual(AUDIT_ACTIONS.filter((a) => !AFTER_DONOR.includes(a)).sort());
    for (const a of DONOR_ACTIONS) expect(AUDIT_ACTIONS).toContain(a);
  });
});

describe("migration 20261109000001 (campanhas)", () => {
  const raw = () => sql(H_CAMPANHAS);
  const code = () => noComments(raw());
  const checkOf = (name: string) =>
    new RegExp(`ADD CONSTRAINT "captacao_campanhas_${name}"\\s+CHECK \\(([\\s\\S]*?)\\);`).exec(code())?.[1] ?? "";
  const listIn = (body: string) => [...body.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);

  it("cabeçalho manda aplicar ANTES do código e traz a reversão; aditiva, sem DROP TABLE/COLUMN nem DML", () => {
    expect(raw()).toMatch(/APLICAR ANTES do código/);
    expect(raw()).toMatch(/Reversão/);
    expect(code()).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(code()).not.toMatch(/\b(UPDATE\s+"|DELETE\s+FROM|INSERT\s+INTO)/i);
  });

  it("cada CHECK é recriável (DROP ... IF EXISTS antes do ADD) e a FK é em bloco idempotente", () => {
    const adds = code().match(/ADD CONSTRAINT "captacao_[a-z_]+"/g)!;
    const drops = code().match(/DROP CONSTRAINT IF EXISTS "captacao_[a-z_]+"/g)!;
    // todas as CHECKs (tabela + auditoria) têm DROP; a FK roda em bloco DO, sem DROP
    expect(adds.length - 1).toBe(drops.length);
    expect(code()).toMatch(/EXCEPTION WHEN duplicate_object THEN NULL/);
  });

  it("1:N: campanha_id nullable e NÃO único; FK ON DELETE RESTRICT (campanha com agenda não é excluída)", () => {
    expect(code()).toContain('ALTER TABLE "captacao_agendas" ADD COLUMN IF NOT EXISTS "campanha_id" INTEGER;');
    expect(code()).not.toMatch(/UNIQUE[^;]*"campanha_id"/i);
    expect(code()).toMatch(/FOREIGN KEY \("campanha_id"\) REFERENCES "captacao_campanhas"\("id"\) ON DELETE RESTRICT/);
    expect(code()).toContain('CREATE INDEX IF NOT EXISTS "captacao_agendas_campanha_id_idx"');
  });

  it("slug e código únicos; unit_id/service_id sem FK (como na agenda)", () => {
    expect(code()).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanhas_slug_key"');
    expect(code()).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "captacao_campanhas_campaign_code_key"');
    expect(code()).not.toMatch(/REFERENCES "(units|services)"/i);
  });

  it("domínios fechados == constantes do contrato compartilhado", () => {
    expect(listIn(checkOf("status_check"))).toEqual([...CAMPAIGN_STATUSES]);
    expect(listIn(checkOf("action_type_check"))).toEqual([...CAMPAIGN_ACTION_TYPES]);
    expect(listIn(checkOf("location_type_check"))).toEqual([...CAMPAIGN_LOCATION_TYPES]);
    expect(listIn(checkOf("audience_kind_check"))).toEqual([...CAMPAIGN_AUDIENCE_KINDS]);
    expect([...checkOf("blood_types_check").matchAll(/'([ABO]+[+-])'/g)].map((m) => m[1])).toEqual([...BLOOD_TYPES]);
  });

  it("invariantes no banco: fim >= início, metas > 0 (pct 0..100), idades com min <= max, orçamento >= 0", () => {
    expect(checkOf("period_check")).toContain('"ends_on" >= "starts_on"');
    expect(checkOf("booking_window_check")).toContain('"booking_closes_at" > "booking_opens_at"');
    const goals = checkOf("goals_check");
    expect(goals).toContain('"goal_donors" > 0');
    expect(goals).toContain(`"goal_donors" <= ${LIMITS.campaign.goalMax}`);
    expect(goals).toContain('"goal_first_time_pct" >= 0 AND "goal_first_time_pct" <= 100');
    expect(checkOf("age_check")).toContain('"min_age" <= "max_age"');
    expect(checkOf("age_check")).toContain(`<= ${LIMITS.age.max}`);
    expect(checkOf("budget_check")).toContain('"budget_planned" >= 0');
    expect(checkOf("budget_check")).toContain('"budget_actual" >= 0');
    expect(checkOf("goal_by_blood_type_check")).toContain("jsonb_typeof");
  });

  it("tamanhos do banco == LIMITS.campaign (mesma fonte do zod)", () => {
    const len = checkOf("len_check");
    const C = LIMITS.campaign;
    const between = (col: string) =>
      new RegExp(`char_length\\("${col}"\\) BETWEEN (\\d+) AND (\\d+)`).exec(len)!.slice(1).map(Number);
    const max = (col: string) => Number(new RegExp(`char_length\\("${col}"\\) <= (\\d+)`).exec(len)![1]);
    expect(between("name")).toEqual([C.name.min, C.name.max]);
    expect(between("slug")).toEqual([C.slug.min, C.slug.max]);
    expect(between("campaign_code")).toEqual([C.code.min, C.code.max]);
    expect(max("description")).toBe(C.description);
    expect(max("public_text")).toBe(C.publicText);
    expect(max("location_notes")).toBe(C.locationNotes);
    expect(max("pre_donation_guidance")).toBe(C.preDonationGuidance);
    expect(max("internal_notes")).toBe(C.internalNotes);
    expect(max("address_line")).toBe(C.addressLine);
    expect(max("address_number")).toBe(C.addressNumber);
    expect(max("address_complement")).toBe(C.addressComplement);
    expect(max("district")).toBe(C.district);
    expect(max("city")).toBe(C.city);
    expect(max("utm_source")).toBe(C.utm);
    expect(len).toContain(`cardinality("material_urls") <= ${C.materialUrlsMax}`);
    expect(len).toContain("LIKE 'https://%'");
  });

  it("material_urls: CHECK por elemento (https://, <= LIMITS.campaign.url) via função IMMUTABLE idempotente", () => {
    expect(checkOf("material_urls_check")).toContain('captacao_urls_all_https("material_urls")');
    expect(code()).toContain("CREATE OR REPLACE FUNCTION captacao_urls_all_https");
    expect(code()).toMatch(/LANGUAGE sql IMMUTABLE/);
    expect(code()).toContain("NOT LIKE 'https://%'");
    expect(code()).toContain(`char_length(u) > ${LIMITS.campaign.url}`);
  });

  it("CHECK da auditoria == AUDIT_ACTIONS sem as de parceiro (que entram na migration seguinte)", () => {
    expect([...actionsIn(raw())].sort()).toEqual(AUDIT_ACTIONS.filter((a) => !PARTNER_ACTIONS.includes(a) && !LINK_ACTIONS.includes(a)).sort());
    for (const a of CAMPAIGN_ACTIONS) expect(AUDIT_ACTIONS).toContain(a);
  });

  it("schema.prisma casa com a migration: toda coluna da tabela existe no model, FK RESTRICT e únicos", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
    const model = /model CaptacaoCampanha \{([\s\S]*?)\n\}/.exec(schema)![1];
    expect(model).toContain('@@map("captacao_campanhas")');
    const table = /CREATE TABLE IF NOT EXISTS "captacao_campanhas" \(([\s\S]*?)\n\);/.exec(code())![1];
    const columns = [...table.matchAll(/^\s+"([a-z_]+)" [A-Z]/gm)].map((m) => m[1]).filter((col) => !DROPPED_CAMPAIGN_COLUMNS.includes(col));
    expect(columns.length).toBeGreaterThan(40);
    for (const col of columns) {
      // coluna do SQL aparece no @map do Prisma ou tem o mesmo nome no model (id, name, slug, district, city...)
      expect(model.includes(`@map("${col}")`) || new RegExp(`^\\s+${col}\\s`, "m").test(model), col).toBe(true);
    }
    expect(schema).toMatch(/campanha\s+CaptacaoCampanha\?\s+@relation\(fields: \[campanhaId\], references: \[id\], onDelete: Restrict\)/);
    expect(schema).toMatch(/campanhaId\s+Int\?\s+@map\("campanha_id"\)/);
    expect(code()).not.toMatch(/latitude|longitude|geo_check/);
    expect(model).not.toMatch(/latitude|longitude/);
    // multi-tenant (20261214000003): slug e código são únicos POR EMPRESA
    expect(model).toMatch(/@@unique\(\[empresaOperadoraId, slug\]\)/);
    expect(model).toMatch(/@@unique\(\[empresaOperadoraId, campaignCode\]\)/);
  });
});

describe("migration 20261110000001 (parceiros)", () => {
  const raw = () => sql(I_PARCEIROS);
  const code = () => noComments(raw());
  const checkOf = (table: string, name: string) =>
    new RegExp(`"${table}" ADD CONSTRAINT "${table}_${name}"\\s+CHECK \\(([\\s\\S]*?)\\);`).exec(code())?.[1] ?? "";
  const schema = () => readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
  const between = (len: string, col: string) =>
    new RegExp(`char_length\\("${col}"\\) BETWEEN (\\d+) AND (\\d+)`).exec(len)!.slice(1).map(Number);
  const max = (len: string, col: string) => Number(new RegExp(`char_length\\("${col}"\\) <= (\\d+)`).exec(len)![1]);

  it("cabeçalho documenta a reversão e o deploy junto do código; só dropa as 5 colunas dobradas no parceiro (nunca tabela nem DML)", () => {
    expect(raw()).toMatch(/Reversão/);
    expect(raw()).toMatch(/APLICAR JUNTO/);
    expect(raw()).toMatch(/SEM backfill/);
    const drops = [...code().matchAll(/DROP COLUMN IF EXISTS "([a-z_]+)"/g)].map((m) => m[1]);
    expect(drops).toEqual(DROPPED_CAMPAIGN_COLUMNS);
    expect(code()).not.toMatch(/DROP\s+TABLE/i);
    expect(code()).not.toMatch(/DROP\s+COLUMN (?!IF EXISTS)/i);
    expect(code()).not.toMatch(/\b(UPDATE\s+"|DELETE\s+FROM|INSERT\s+INTO)/i);
  });

  it("idempotente: toda CHECK tem DROP IF EXISTS antes, a FK é em bloco DO e não há CHECK de partner_id obrigatório", () => {
    const adds = code().match(/ADD CONSTRAINT "captacao_[a-z_]+"/g)!;
    const drops = code().match(/DROP CONSTRAINT IF EXISTS "captacao_[a-z_]+"/g)!;
    expect(adds.length - 1).toBe(drops.length); // a FK é a única sem DROP (bloco DO ... duplicate_object)
    expect(code()).toMatch(/EXCEPTION WHEN duplicate_object THEN NULL/);
    expect(code()).not.toMatch(/"partner_id" IS (NOT )?NULL/);
    expect(code()).not.toMatch(/ALTER COLUMN "partner_id" SET NOT NULL/);
  });

  it("partner_id: nullable, indexado, FK ON DELETE RESTRICT; len_check da campanha recriada DEPOIS do drop das colunas", () => {
    expect(code()).toContain('ALTER TABLE "captacao_campanhas" ADD COLUMN IF NOT EXISTS "partner_id" INTEGER;');
    expect(code()).toContain('CREATE INDEX IF NOT EXISTS "captacao_campanhas_partner_id_idx"');
    expect(code()).toMatch(/FOREIGN KEY \("partner_id"\) REFERENCES "captacao_parceiros"\("id"\) ON DELETE RESTRICT/);
    const dropLen = code().indexOf('DROP CONSTRAINT IF EXISTS "captacao_campanhas_len_check"');
    const firstDrop = code().indexOf('DROP COLUMN IF EXISTS "coordinator_name"');
    const addLen = code().indexOf('ADD CONSTRAINT "captacao_campanhas_len_check"');
    expect(dropLen).toBeGreaterThan(-1);
    expect(dropLen).toBeLessThan(firstDrop);
    expect(firstDrop).toBeLessThan(addLen);
  });

  it("len_check da campanha recriada == LIMITS.campaign e sem as colunas dropadas", () => {
    const len = checkOf("captacao_campanhas", "len_check");
    const C = LIMITS.campaign;
    for (const col of DROPPED_CAMPAIGN_COLUMNS) expect(len, col).not.toContain(col);
    expect(between(len, "name")).toEqual([C.name.min, C.name.max]);
    expect(between(len, "slug")).toEqual([C.slug.min, C.slug.max]);
    expect(between(len, "campaign_code")).toEqual([C.code.min, C.code.max]);
    expect(max(len, "description")).toBe(C.description);
    expect(max(len, "public_text")).toBe(C.publicText);
    expect(max(len, "location_notes")).toBe(C.locationNotes);
    expect(max(len, "pre_donation_guidance")).toBe(C.preDonationGuidance);
    expect(max(len, "internal_notes")).toBe(C.internalNotes);
    expect(max(len, "address_line")).toBe(C.addressLine);
    expect(max(len, "address_number")).toBe(C.addressNumber);
    expect(max(len, "address_complement")).toBe(C.addressComplement);
    expect(max(len, "district")).toBe(C.district);
    expect(max(len, "city")).toBe(C.city);
    expect(max(len, "utm_source")).toBe(C.utm);
    expect(len).toContain(`cardinality("material_urls") <= ${C.materialUrlsMax}`);
  });

  it("len_check do parceiro == LIMITS.partner (nome, chave, CNPJ 14 dígitos, logo https, coordenador, endereço == campanha)", () => {
    const len = checkOf("captacao_parceiros", "len_check");
    const P = LIMITS.partner;
    expect(between(len, "name")).toEqual([P.name.min, P.name.max]);
    expect(between(len, "name_key")[1]).toBe(P.nameKeyMax);
    expect(between(len, "coordinator_name")).toEqual([P.coordinatorName.min, P.coordinatorName.max]);
    expect(len).toContain(`"cnpj" ~ '^[0-9]{${P.cnpjDigits}}$'`);
    expect(max(len, "logo_url")).toBe(P.url);
    expect(len).toContain("LIKE 'https://%'");
    expect(max(len, "coordinator_email")).toBe(P.email);
    expect(max(len, "coordinator_phone")).toBe(P.phone);
    for (const f of ["addressLine", "addressNumber", "addressComplement", "district", "city"] as const) {
      const col = f.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
      expect(max(len, col), f).toBe(P[f]);
      expect(P[f], f).toBe(LIMITS.campaign[f]);
    }
    expect(len).toContain('char_length("state") = 2');
    expect(len).toContain('char_length("zip") = 8');
  });

  it("name_key e cnpj UNIQUE; CHECK da auditoria == AUDIT_ACTIONS completo (inclui as 4 ações de parceiro)", () => {
    expect(code()).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "captacao_parceiros_name_key_key" ON "captacao_parceiros"("name_key")');
    expect(code()).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "captacao_parceiros_cnpj_key" ON "captacao_parceiros"("cnpj")');
    expect([...actionsIn(raw())].sort()).toEqual(AUDIT_ACTIONS.filter((a) => !LINK_ACTIONS.includes(a)).sort());
    for (const a of PARTNER_ACTIONS) expect(AUDIT_ACTIONS).toContain(a);
  });

  it("schema.prisma casa: colunas do parceiro no model, FK RESTRICT, únicos e campanha sem as colunas dropadas", () => {
    const model = /model CaptacaoParceiro \{([\s\S]*?)\n\}/.exec(schema())![1];
    expect(model).toContain('@@map("captacao_parceiros")');
    const table = /CREATE TABLE IF NOT EXISTS "captacao_parceiros" \(([\s\S]*?)\n\);/.exec(code())![1];
    const columns = [...table.matchAll(/^\s+"([a-z_]+)" [A-Z]/gm)].map((m) => m[1]);
    expect(columns.length).toBe(19);
    for (const col of columns) {
      expect(model.includes(`@map("${col}")`) || new RegExp(`^\\s+${col}\\s`, "m").test(model), col).toBe(true);
    }
    // multi-tenant (20261214000003): nome normalizado e CNPJ são únicos POR EMPRESA
    expect(model).toMatch(/@@unique\(\[empresaOperadoraId, nameKey\]\)/);
    expect(model).toMatch(/@@unique\(\[empresaOperadoraId, cnpj\]\)/);
    const campaign = /model CaptacaoCampanha \{([\s\S]*?)\n\}/.exec(schema())![1];
    expect(campaign).toMatch(/partner\s+CaptacaoParceiro\?\s+@relation\(fields: \[partnerId\], references: \[id\], onDelete: Restrict\)/);
    expect(campaign).toMatch(/partnerId\s+Int\?\s+@map\("partner_id"\)/);
    expect(campaign).toContain("@@index([partnerId])");
    for (const col of DROPPED_CAMPAIGN_COLUMNS) expect(campaign, col).not.toContain(`"${col}"`);
  });
});
