/**
 * Cadastro de doador reutilizável (opt-in) da Captação.
 *
 * - Chave: o PAR CPF + e-mail (lookupKey = HMAC com CAPTACAO_PEPPER; captacaoToken). cpf/telefone/nascimento
 *   ficam cifrados (AES-256-GCM, chave derivada de CAPTACAO_DONOR_KEY por HKDF; o AAD amarra o valor à linha e
 *   ao campo). Sem a chave (ausente/curta) o recurso fica DESLIGADO; apagar o cadastro NÃO precisa da chave.
 * - Só guarda o que o titular informou para agendar (nome, e-mail, CPF, telefone, nascimento). NUNCA respostas do
 *   questionário/saúde nem dados de responsável; nunca para menores nem sem CPF + e-mail.
 * - Quando grava (só com `saveProfile` = true): SÓ em agenda EMAIL_CONFIRM e SÓ na confirmação por link (e-mail
 *   verificado; cria ou atualiza). NOTIFY_ONLY/OFF nunca gravam. Exige adulto com data de nascimento.
 * - Exclusão por agendamento só atua se ele foi confirmado por e-mail verificado (senão um terceiro poderia apagar
 *   o cadastro alheio agendando com o par da vítima). Exclusão zera a intenção dos pendentes do par.
 * - Teto persistente por cadastro: soma de tentativas de código em 24 h acima de DONOR_DAILY_ATTEMPT_CAP bloqueia.
 * - Recuperação: código de 6 dígitos (crypto.randomInt) enviado ao e-mail CADASTRADO; a resposta do pedido é
 *   sempre a mesma (existindo ou não cadastro; mesmo trabalho: orçamento de e-mail, HMAC). Só o HMAC do código é
 *   guardado; validade 10 min, uso único, máx. 5 tentativas, comparação em tempo constante, finalidade (PREFILL
 *   | ERASE) amarrada. Qualquer falha na verificação é o mesmo INVALID_CODE.
 * - Sem prazo de retenção (decisão do controlador): apagado a pedido do titular (código ERASE ou exclusão do
 *   agendamento) ou do admin. `last_used_at` fica para uma política de inatividade futura.
 * - Auditoria sem PII (DONOR_PROFILE_*): só ação e metadados não pessoais.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { db } from "../../../platform/db/prisma.ts";
import type { Client } from "../infra/CaptacaoAgenda.ts";
import { CaptacaoAgendamentoModel } from "../infra/CaptacaoAgendamento.ts";
import { CaptacaoDoadorModel, type DonorRecord } from "../infra/CaptacaoDoador.ts";
import { CaptacaoEmailOutboxModel } from "../infra/CaptacaoEmailOutbox.ts";
import { LIMITS, ageOn } from "../domain/captacao.ts";
import { audit } from "./captacaoAudit.ts";
import { donorKeyProblem } from "./captacaoConfig.ts";
import { reserveEmailBudget } from "./captacaoEmailQueue.ts";
import { CaptacaoError } from "./captacaoErrors.ts";
import { CaptacaoPepperError, captacaoHasherFromEnv, requireCaptacaoHasher, type CaptacaoHasher } from "../infra/captacaoToken.ts";
import { renderDonorRecoveryCode } from "../infra/emailTemplates.ts";
import { notifyEmailQueued } from "../infra/emailWorker.ts";
import { isMailerEnabled } from "../../../platform/mail/mailer.ts";

export const DONOR_CODE_TTL_MINUTES = 10;
export const DONOR_CODE_MAX_ATTEMPTS = 5;
/** Teto persistente: tentativas de código somadas em 24 h por cadastro; acima disso nada é emitido nem validado. */
export const DONOR_DAILY_ATTEMPT_CAP = 15;
const DAY_MS = 24 * 60 * 60_000;
export type DonorPurpose = "PREFILL" | "ERASE";

const INVALID_CODE = () => new CaptacaoError(400, "INVALID_CODE", "Código inválido ou expirado");
const DONOR_DISABLED = () => new CaptacaoError(503, "SERVICE_UNAVAILABLE", "Agendamento indisponível no momento");

// ─── Cifra ──────────────────────────────────────────────────────────────────

const CIPHER_VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type DonorCipher = {
  encrypt(plain: string, aad: string): string;
  /** Lança se a chave estiver errada ou o valor/AAD tiverem sido adulterados. */
  decrypt(token: string, aad: string): string;
};

/** Cifra AES-256-GCM com chave derivada (HKDF-SHA256) de `secret` (>= 32 caracteres). Chave ausente/curta => 503. */
export function createDonorCipher(secret: string | undefined): DonorCipher {
  if (!secret || donorKeyProblem({ CAPTACAO_DONOR_KEY: secret } as NodeJS.ProcessEnv)) throw DONOR_DISABLED();
  const key = Buffer.from(hkdfSync("sha256", secret.trim(), "", "captacao-donor-v1", 32));
  return {
    encrypt(plain, aad) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(aad, "utf8"));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return `${CIPHER_VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
    },
    decrypt(token, aad) {
      const [version, payload] = token.split(".");
      const raw = Buffer.from(payload ?? "", "base64url");
      if (version !== CIPHER_VERSION || raw.length < IV_BYTES + TAG_BYTES) throw new Error("DONOR_CIPHER_FORMAT");
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
    },
  };
}

/** Cifra do env; sem chave válida => 503 (recurso desligado). */
export const donorCipherFromEnv = (env: NodeJS.ProcessEnv = process.env) => createDonorCipher(env.CAPTACAO_DONOR_KEY);

/** 503 se o recurso estiver desligado (rotas /doadores). */
export function assertDonorProfileEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (donorKeyProblem(env)) {
    console.error("[captacao] CAPTACAO_DONOR_KEY ausente ou curta: cadastro de doador desligado");
    throw DONOR_DISABLED();
  }
}

const aadOf = (lookupKey: string, field: string) => `${lookupKey}:${field}`;

// ─── Gravação a partir do agendamento ───────────────────────────────────────

export type DonorSource = {
  saveProfile: boolean;
  profileConsentSha256: string | null;
  donorName: string | null;
  donorEmail: string | null;
  donorCpf: string | null;
  donorPhone: string | null;
  /** Dia de nascimento: Date do banco ou "YYYY-MM-DD". */
  donorBirthDate: Date | string | null;
  /** Autorização do responsável preenchida => doador menor. */
  guardianConsentAt?: Date | null;
};

const dateKeyOf = (value: Date | string) => (typeof value === "string" ? value : value.toISOString().slice(0, 10));

/** Regra pura: o cadastro só existe para ADULTO com data de nascimento, CPF + e-mail + nome e a caixa marcada. */
export function profileEligible(src: DonorSource, now: Date): boolean {
  if (!src.saveProfile || !src.profileConsentSha256 || !src.donorCpf || !src.donorEmail || !src.donorName) return false;
  if (src.guardianConsentAt) return false;
  if (!src.donorBirthDate) return false;
  return ageOn(dateKeyOf(src.donorBirthDate), now.toISOString().slice(0, 10)) >= LIMITS.adultAge;
}

/**
 * Grava (cria ou atualiza) o cadastro a partir do agendamento, na transação do chamador. SÓ chamar na confirmação
 * por link (e-mail verificado): ninguém grava nem sobrescreve cadastro com e-mail não verificado.
 * Recurso desligado/inelegível => false.
 */
export async function saveProfileFromAppointment(tx: Client, src: DonorSource, now: Date): Promise<boolean> {
  if (!profileEligible(src, now) || donorKeyProblem()) return false;
  const hasher = captacaoHasherFromEnv();
  const cipher = donorCipherFromEnv();
  const lookupKey = hasher.donorLookupKey(src.donorCpf!, src.donorEmail!);
  const record: DonorRecord = {
    lookupKey,
    name: src.donorName!,
    email: src.donorEmail!,
    cpfEnc: cipher.encrypt(src.donorCpf!, aadOf(lookupKey, "cpf")),
    phoneEnc: src.donorPhone ? cipher.encrypt(src.donorPhone, aadOf(lookupKey, "phone")) : null,
    birthDateEnc: src.donorBirthDate ? cipher.encrypt(dateKeyOf(src.donorBirthDate), aadOf(lookupKey, "birthDate")) : null,
    profileConsentAt: now,
    profileConsentSha256: src.profileConsentSha256!,
  };
  const saved = await CaptacaoDoadorModel.upsert(tx, record);
  await audit("DONOR_PROFILE_SAVE", null, now, [{ details: { donorId: saved.id } }], tx);
  return true;
}

// ─── Exclusão ───────────────────────────────────────────────────────────────

function optionalHasher(): CaptacaoHasher | null {
  try {
    return captacaoHasherFromEnv();
  } catch (err) {
    if (err instanceof CaptacaoPepperError) return null;
    throw err;
  }
}

export type EraseActor = { by: "SELF" | "ADMIN"; userId: number | null };

/**
 * Apaga o cadastro do par CPF + e-mail (não precisa de CAPTACAO_DONOR_KEY) e zera a intenção de guardar dos
 * agendamentos PENDENTES do par (a confirmação posterior não recria o cadastro). Devolve se o cadastro existia.
 */
export async function eraseProfile(tx: Client, cpf: string, email: string, actor: EraseActor, now: Date): Promise<boolean> {
  await CaptacaoAgendamentoModel.clearPendingProfileIntent(tx, cpf, email);
  const hasher = optionalHasher();
  if (!hasher) return false;
  const deleted = await CaptacaoDoadorModel.deleteByLookupKey(tx, hasher.donorLookupKey(cpf, email));
  if (deleted > 0) await audit("DONOR_PROFILE_ERASE", actor.userId, now, [{ details: { by: actor.by } }], tx);
  return deleted > 0;
}

/**
 * Exclusão do cadastro ligado a um agendamento (titular ou admin). SÓ atua se o agendamento guardou a intenção
 * (save_profile, só existe em EMAIL_CONFIRM) E foi confirmado por link (e-mail verificado): quem agenda em
 * NOTIFY_ONLY/OFF, ou não confirma, com o par de outra pessoa NÃO consegue apagar o cadastro dela.
 */
export function eraseProfileOfAppointment(
  tx: Client,
  row: { donorCpf: string | null; donorEmail: string | null; saveProfile: boolean; confirmedAt: Date | null },
  actor: EraseActor,
  now: Date,
): Promise<boolean> {
  return row.saveProfile && row.confirmedAt && row.donorCpf && row.donorEmail ? eraseProfile(tx, row.donorCpf, row.donorEmail, actor, now) : Promise.resolve(false);
}

// ─── Código de recuperação ──────────────────────────────────────────────────

export type DonorIdentity = { cpf: string; email: string };

/** 6 dígitos, aleatório criptográfico (com zeros à esquerda). */
export const generateDonorCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Pedido de código: SEMPRE retorna sem erro (o controller responde o mesmo 202). Mesmo trabalho com ou sem
 * cadastro: busca pela chave, reserva o orçamento de e-mail do destinatário/rede pedido e calcula o HMAC do
 * código; só o que persiste/enfileira depende de existir cadastro e de caber no orçamento (teto estourado =>
 * nada enviado, sem mudar a resposta).
 */
export async function requestDonorCode(
  input: DonorIdentity & { purpose: DonorPurpose },
  ctx: { ipHash: string | null; now: Date },
): Promise<void> {
  assertDonorProfileEnabled();
  const hasher = requireCaptacaoHasher();
  const { now } = ctx;
  const code = generateDonorCode();
  const lookupKey = hasher.donorLookupKey(input.cpf, input.email);

  const emailId = await db().$transaction(async (tx) => {
    const donor = await CaptacaoDoadorModel.findByLookupKey(tx, lookupKey);
    const exceeded = await reserveEmailBudget(tx, input.email, { ipHash: ctx.ipHash, enforceIpBudget: true, bucket: "donorCode" }, now);
    const codeHash = hasher.donorCodeHash(donor?.id ?? 0, input.purpose, code);
    if (!donor || exceeded) return null;
    // Cadastro sob ataque de adivinhação: não emite código novo (a resposta continua a mesma 202).
    if ((await CaptacaoDoadorModel.sumAttemptsSince(tx, donor.id, new Date(now.getTime() - DAY_MS))) > DONOR_DAILY_ATTEMPT_CAP) return null;

    await CaptacaoDoadorModel.closeOpenCodes(tx, donor.id, input.purpose, now);
    await CaptacaoDoadorModel.createCode(tx, {
      donorId: donor.id,
      codeHash,
      purpose: input.purpose,
      expiresAt: new Date(now.getTime() + DONOR_CODE_TTL_MINUTES * 60_000),
      ipHash: ctx.ipHash,
    });
    const content = isMailerEnabled()
      ? renderDonorRecoveryCode({ code, purpose: input.purpose, ttlMinutes: DONOR_CODE_TTL_MINUTES })
      : null;
    const email = await CaptacaoEmailOutboxModel.enqueueToRecipient(tx, donor.email, "DONOR_RECOVERY_CODE", content);
    return email?.status === "PENDING" ? email.id : null;
  });
  notifyEmailQueued(emailId);
}

type DonorRow = NonNullable<Awaited<ReturnType<typeof CaptacaoDoadorModel.findByLookupKey>>>;

/**
 * Valida o código (tempo constante) e o CONSOME no sucesso. A tentativa é contada antes da comparação e fica
 * gravada mesmo quando erra (nenhum throw dentro da transação). Falha => null (o chamador lança INVALID_CODE).
 */
async function verifyAndConsume(
  tx: Client,
  hasher: CaptacaoHasher,
  input: DonorIdentity & { code: string; purpose: DonorPurpose },
  now: Date,
): Promise<DonorRow | null> {
  const donor = await CaptacaoDoadorModel.findByLookupKey(tx, hasher.donorLookupKey(input.cpf, input.email));
  const expected = hasher.donorCodeHash(donor?.id ?? 0, input.purpose, input.code);
  if (!donor) return null;
  if ((await CaptacaoDoadorModel.sumAttemptsSince(tx, donor.id, new Date(now.getTime() - DAY_MS))) > DONOR_DAILY_ATTEMPT_CAP) return null;
  const open = await CaptacaoDoadorModel.findOpenCode(tx, donor.id, input.purpose, now, DONOR_CODE_MAX_ATTEMPTS);
  if (!open) return null;
  if (!(await CaptacaoDoadorModel.consumeAttempt(tx, open.id, DONOR_CODE_MAX_ATTEMPTS))) return null;
  if (!sameHash(open.codeHash, expected)) return null;
  if (!(await CaptacaoDoadorModel.markUsed(tx, open.id, now))) return null;
  return donor;
}

export type PrefillData = { name: string; phone: string | null; birthDate: string | null };

/** Código PREFILL válido => dados do cadastro (CPF e e-mail o usuário já informou). */
export async function verifyDonorCode(input: DonorIdentity & { code: string }, now: Date): Promise<PrefillData> {
  assertDonorProfileEnabled();
  const hasher = requireCaptacaoHasher();
  const cipher = donorCipherFromEnv();
  const result = await db().$transaction(async (tx) => {
    const donor = await verifyAndConsume(tx, hasher, { ...input, purpose: "PREFILL" }, now);
    if (!donor) return null;
    await CaptacaoDoadorModel.touch(tx, donor.id, now);
    await audit("DONOR_PROFILE_PREFILL", null, now, [{ details: { donorId: donor.id } }], tx);
    return {
      name: donor.name,
      phone: donor.phoneEnc ? cipher.decrypt(donor.phoneEnc, aadOf(donor.lookupKey, "phone")) : null,
      birthDate: donor.birthDateEnc ? cipher.decrypt(donor.birthDateEnc, aadOf(donor.lookupKey, "birthDate")) : null,
    };
  });
  if (!result) throw INVALID_CODE();
  return result;
}

/** Código ERASE válido => apaga o cadastro (os códigos saem por cascata). */
export async function eraseDonorWithCode(input: DonorIdentity & { code: string }, now: Date): Promise<void> {
  assertDonorProfileEnabled();
  const hasher = requireCaptacaoHasher();
  const ok = await db().$transaction(async (tx) => {
    const donor = await verifyAndConsume(tx, hasher, { ...input, purpose: "ERASE" }, now);
    return donor ? eraseProfile(tx, input.cpf, input.email, { by: "SELF", userId: null }, now) : false;
  });
  if (!ok) throw INVALID_CODE();
}

// ─── Admin ──────────────────────────────────────────────────────────────────

/** Metadados do cadastro (sem dado pessoal) do par, ou null. */
export async function findProfileMeta(identity: DonorIdentity) {
  const hasher = requireCaptacaoHasher();
  const meta = await CaptacaoDoadorModel.findMetaByLookupKey(db(), hasher.donorLookupKey(identity.cpf, identity.email));
  return meta ? { id: meta.id, profileConsentAt: meta.profileConsentAt, lastUsedAt: meta.lastUsedAt, createdAt: meta.createdAt } : null;
}
