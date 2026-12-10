/**
 * Segredos/identificadores do agendamento público.
 * - Token de acesso do doador: 32 bytes aleatórios em base64url; no banco só vai o sha256 (tokenHash).
 * - personKey: HMAC-SHA256 com CAPTACAO_PEPPER sobre CPF (se houver), senão e-mail canônico (canonicalEmail:
 *   sem +tag, sem pontos no Gmail), senão telefone (só dígitos). Serve para "uma vez por pessoa/dia" sem indexar o dado pessoal em claro.
 * - recipientHash: HMAC do e-mail canônico, usado só no teto de e-mails por destinatário (captacao_email_quota);
 *   sobrevive à anonimização do agendamento, então apagar/anonimizar não zera o teto.
 * - donorLookupKey / donorCodeHash: chave do cadastro de doador (par CPF + e-mail) e HMAC do código de recuperação.
 * - Convite de campanha fechada: token DERIVADO (inviteToken), nunca armazenado. A validação PÚBLICA recalcula o token esperado
 *   com o pepper atual e compara em tempo constante (inviteTokenValid): o hash no banco NÃO é a fonte de verdade da validação
 *   (trocar o pepper invalida os convites emitidos). O banco guarda o sha256 (hashToken), usado só no lookup do link curto, e o
 *   código curto de 8 caracteres (generateShortCode).
 * - ipHash: HMAC da rede do cliente (IPv4 /32, IPv6 /64; platform/http/ipNetwork.ts). sha256 puro de IPv4 seria
 *   revertível por força bruta.
 */
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { canonicalEmail, onlyDigits } from "../domain/captacao.ts";
import { inviteRotationMs } from "../domain/captacaoConvite.ts";
import { networkKey } from "../../../platform/http/ipNetwork.ts";
import { CaptacaoError } from "../application/captacaoErrors.ts";

export const TOKEN_BYTES = 32;
/** 32 bytes em base64url sem padding = 43 caracteres. */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MIN_PEPPER_LENGTH = 32;

export class CaptacaoPepperError extends Error {
  constructor() {
    super(`CAPTACAO_PEPPER ausente ou curto (mínimo ${MIN_PEPPER_LENGTH} caracteres)`);
    this.name = "CaptacaoPepperError";
  }
}

export function generateToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** Formato válido de token: evita consulta ao banco com lixo (o chamador responde 404 genérico). */
export function isWellFormedToken(token: unknown): token is string {
  return typeof token === "string" && TOKEN_RE.test(token);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Comparação em tempo constante de dois hashes hex (tamanhos diferentes => false sem vazar nada além do tamanho). */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Hash de comparação quando não há nada guardado: o caminho "inexistente" faz o mesmo trabalho do "existente". */
const NO_INVITE_HASH = "0".repeat(64);

/**
 * Link curto: o token derivado com o pepper ATUAL bate com o hash guardado? Comparação em tempo constante. Hash guardado com outro
 * pepper (ou ausente) => false, então o link curto devolve 404 até o gestor abrir o convite de novo (que regrava o hash).
 */
export function inviteTokenMatches(presented: unknown, storedHash: string | null | undefined): boolean {
  const wellFormed = isWellFormedToken(presented);
  const computed = hashToken(wellFormed ? presented : "");
  const matches = sameHash(computed, storedHash ?? NO_INVITE_HASH);
  return wellFormed && Boolean(storedHash) && matches;
}

/** Campanha vista pela validação do convite (só o que entra na derivação e a marca de "convite criado"). */
export type InviteCampaignRef = { id: number; inviteRotatedAt: Date | null; inviteTokenHash: string | null };

/**
 * O token apresentado é o convite vigente? RECALCULA o esperado (HMAC com o pepper atual sobre campanha + instante da última troca)
 * e compara com o apresentado em tempo constante (sha256 dos dois: tamanho fixo). Formato inválido, token ausente, campanha
 * inexistente ou sem convite criado => false, depois do MESMO cálculo (sem atalho que revele qual dos casos foi). Pepper trocado =>
 * o token antigo deixa de bater.
 */
export function inviteTokenValid(hasher: CaptacaoHasher, presented: unknown, campaign: InviteCampaignRef | null | undefined): boolean {
  const wellFormed = isWellFormedToken(presented);
  const expected = hasher.inviteToken(campaign?.id ?? 0, inviteRotationMs(campaign));
  const matches = sameHash(hashToken(wellFormed ? presented : ""), hashToken(expected));
  return wellFormed && Boolean(campaign?.inviteTokenHash) && matches;
}

/** Alfabeto do código curto: 32 símbolos, sem I, O, 0 e 1 (ambíguos ao digitar/ler). */
export const SHORT_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const SHORT_CODE_LENGTH = 8;
const SHORT_CODE_RE = new RegExp(`^[${SHORT_CODE_ALPHABET}]{${SHORT_CODE_LENGTH}}$`);

/** 8 símbolos de 5 bits = 40 bits, por CSPRNG (randomInt é uniforme, sem viés de módulo). */
export function generateShortCode(): string {
  let code = "";
  for (let i = 0; i < SHORT_CODE_LENGTH; i++) code += SHORT_CODE_ALPHABET[randomInt(SHORT_CODE_ALPHABET.length)];
  return code;
}

/** Formato válido de código curto (o chamador responde 404 genérico sem consultar o banco). */
export function isWellFormedShortCode(code: unknown): code is string {
  return typeof code === "string" && SHORT_CODE_RE.test(code);
}

/** Identidade do titular: CPF, e-mail ou telefone (o e-mail é opcional conforme a política da agenda). */
export type PersonIdentity = { cpf?: string | null; email?: string | null; phone?: string | null };

export class CaptacaoIdentityError extends Error {
  constructor() {
    super("Identidade ausente: informe CPF, e-mail ou telefone");
    this.name = "CaptacaoIdentityError";
  }
}

export type CaptacaoHasher = {
  personKey(identity: PersonIdentity): string;
  recipientHash(email: string): string;
  ipHash(ip: string | null | undefined): string | null;
  /** Chave do cadastro de doador: o PAR CPF + e-mail canônico (nunca um só dos dois). */
  donorLookupKey(cpf: string, email: string): string;
  /** Balde de orçamento de e-mail SEPARADO dos e-mails de agendamento (destinatário e rede do código de doador). */
  donorQuotaHashes(email: string, ipHash: string | null): { recipientHash: string; ipHash: string | null };
  /** HMAC do código de recuperação (6 dígitos), preso ao cadastro e à finalidade. */
  donorCodeHash(donorId: number, purpose: string, code: string): string;
  /**
   * Token do convite da campanha fechada: HMAC-SHA256(pepper, "invite:<campanha>:<rotatedAt em ms>") em base64url
   * (256 bits, 43 caracteres: passa em isWellFormedToken). Determinístico e NÃO armazenado: o admin o recomputa para
   * mostrar o link de novo; trocar `rotatedAtMs` invalida o anterior. Sem o pepper o token não se forja.
   */
  inviteToken(campaignId: number, rotatedAtMs: number): string;
};

/** Hasher com pepper injetado (DIP: testes e chamadores não dependem de process.env). */
export function createCaptacaoHasher(pepper: string | undefined): CaptacaoHasher {
  if (!pepper || pepper.length < MIN_PEPPER_LENGTH) throw new CaptacaoPepperError();
  const hmac = (value: string) => createHmac("sha256", pepper).update(value, "utf8").digest("hex");

  return {
    personKey({ cpf, email, phone }) {
      const cpfDigits = cpf ? onlyDigits(cpf) : "";
      const mail = email?.trim() ? canonicalEmail(email) : "";
      const phoneDigits = phone ? onlyDigits(phone) : "";
      // Prefixo separa os espaços de identidade (um CPF nunca colide com um e-mail nem com um telefone).
      if (cpfDigits) return hmac(`cpf:${cpfDigits}`);
      if (mail) return hmac(`email:${mail}`);
      if (phoneDigits) return hmac(`phone:${phoneDigits}`);
      throw new CaptacaoIdentityError();
    },
    recipientHash(email) {
      return hmac(`rcpt:${canonicalEmail(email)}`);
    },
    ipHash(ip) {
      const value = networkKey(ip);
      return value ? hmac(`ip:${value}`) : null;
    },
    donorLookupKey(cpf, email) {
      return hmac(`donor:${onlyDigits(cpf)}:${canonicalEmail(email)}`);
    },
    donorQuotaHashes(email, ip) {
      return { recipientHash: hmac(`donorrcpt:${canonicalEmail(email)}`), ipHash: ip ? hmac(`donorip:${ip}`) : null };
    },
    donorCodeHash(donorId, purpose, code) {
      return hmac(`donorcode:${donorId}:${purpose}:${code}`);
    },
    inviteToken(campaignId, rotatedAtMs) {
      return createHmac("sha256", pepper).update(`invite:${campaignId}:${rotatedAtMs}`, "utf8").digest("base64url");
    },
  };
}

let cached: { pepper: string; hasher: CaptacaoHasher } | null = null;

/** Hasher a partir de CAPTACAO_PEPPER. Sem fallback: falha explícita se o segredo não estiver configurado. */
export function captacaoHasherFromEnv(env: NodeJS.ProcessEnv = process.env): CaptacaoHasher {
  const pepper = env.CAPTACAO_PEPPER;
  if (cached && cached.pepper === pepper) return cached.hasher;
  const hasher = createCaptacaoHasher(pepper);
  cached = { pepper: pepper!, hasher };
  return hasher;
}

/** Hasher do env para os fluxos HTTP: segredo ausente/curto => 503 (sem fallback inseguro), log sem valor. */
export function requireCaptacaoHasher(env: NodeJS.ProcessEnv = process.env): CaptacaoHasher {
  try {
    return captacaoHasherFromEnv(env);
  } catch (err) {
    if (err instanceof CaptacaoPepperError) {
      console.error("[captacao] CAPTACAO_PEPPER ausente ou curto: operação indisponível");
      throw new CaptacaoError(503, "SERVICE_UNAVAILABLE", "Agendamento indisponível no momento");
    }
    throw err;
  }
}
