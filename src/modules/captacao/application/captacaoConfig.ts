/**
 * Parâmetros numéricos da Captação lidos do env (validados; ausente/inválido => padrão, com aviso único
 * por variável inválida). Fonte única dos padrões documentados no .env.example.
 */
import { NIVEIS_ALERTA } from "../domain/estoqueAlerta.ts";
import type { NivelAlerta } from "../domain/estoqueAlerta.ts";

type IntSpec = { name: string; fallback: number; min: number; max: number };

export const CAPTACAO_ENV = {
  /** Dias após o horário até anonimizar o agendamento. */
  retentionDays: { name: "CAPTACAO_RETENTION_DAYS", fallback: 90, min: 1, max: 3650 },
  /** Dias após o horário até apagar as respostas do questionário (dado de saúde: prazo curto). */
  answersRetentionDays: { name: "CAPTACAO_ANSWERS_RETENTION_DAYS", fallback: 7, min: 0, max: 3650 },
  /** Dias até zerar tickets.customer_name das senhas de agendados (o vínculo ticket_id permanece). */
  ticketNameRetentionDays: { name: "CAPTACAO_TICKET_NAME_RETENTION_DAYS", fallback: 1, min: 0, max: 3650 },
  /** Dias de guarda da trilha de auditoria. */
  auditRetentionDays: { name: "CAPTACAO_AUDIT_RETENTION_DAYS", fallback: 365, min: 1, max: 3650 },
  /** Minutos que um agendamento PENDENTE_CONFIRMACAO segura a vaga esperando o clique no e-mail. */
  confirmTtlMinutes: { name: "CAPTACAO_CONFIRM_TTL_MINUTES", fallback: 30, min: 5, max: 24 * 60 },
  /** Agendamentos ativos (AGENDADO + pendentes não vencidos) por ipHash por agenda/dia (0 = sem teto). */
  maxPerIpDay: { name: "CAPTACAO_MAX_PER_IP_DAY", fallback: 5, min: 0, max: 10_000 },
  /** E-mails enfileirados por destinatário em 24 h (0 = sem teto). */
  emailMaxPerRecipientDay: { name: "CAPTACAO_EMAIL_MAX_PER_RECIPIENT_DAY", fallback: 5, min: 0, max: 10_000 },
  /** Códigos de recuperação do cadastro de doador por destinatário em 24 h: balde próprio, não gasta o teto acima (0 = sem teto). */
  donorCodeMaxPerRecipientDay: { name: "CAPTACAO_DONOR_CODE_MAX_PER_RECIPIENT_DAY", fallback: 5, min: 0, max: 10_000 },
  /** E-mails enviados (ou em envio) por hora, no total: circuit breaker do worker (0 = sem teto). */
  emailMaxPerHour: { name: "CAPTACAO_EMAIL_MAX_PER_HOUR", fallback: 300, min: 0, max: 1_000_000 },
  /** E-mails disparados pelo POST público por rede de origem (ipHash, IPv6 /64) por hora (0 = sem teto). */
  emailMaxPerIpHour: { name: "CAPTACAO_EMAIL_MAX_PER_IP_HOUR", fallback: 20, min: 0, max: 100_000 },
  /** Intervalo (ms) entre verificações do alerta de estoque sanguíneo crítico (mínimo 1 min, máximo 1 dia). */
  estoqueAlertaIntervalMs: { name: "ESTOQUE_ALERTA_INTERVAL_MS", fallback: 300_000, min: 60_000, max: 86_400_000 },
  /** Horas até reenviar o alerta de um tipo que continua crítico (0 = sem lembrete). */
  estoqueAlertaRepetirHoras: { name: "ESTOQUE_ALERTA_REPETIR_HORAS", fallback: 6, min: 0, max: 720 },
  /** Empresa (empresas_operadoras.id) cujas faixas de estoque o alerta usa: o job é da empresa gestora (0 = alerta desligado). */
  estoqueAlertaEmpresaId: { name: "ESTOQUE_ALERTA_EMPRESA_ID", fallback: 0, min: 0, max: 2_147_483_647 },
  /** Mensagens WhatsApp da convocação enviadas (+ em envio) por hora, por empresa: circuit breaker do worker (0 = sem teto). */
  convocacaoMaxPerHour: { name: "HEMOVIDA_CONVOCACAO_MAX_PER_HOUR", fallback: 60, min: 0, max: 100_000 },
  /**
   * Respostas automáticas (webhook) enviadas (+ em envio) por hora, por empresa: proteção anti-loop do worker, separada do teto da
   * convocação (0 = sem teto). Estourado, só a fila de respostas pausa.
   */
  respostaMaxPerHour: { name: "HEMOVIDA_RESPOSTA_MAX_PER_HOUR", fallback: 300, min: 0, max: 100_000 },
  /** Pausa (ms) entre duas mensagens da convocação (evita rajada na instância Evolution). */
  convocacaoIntervaloMs: { name: "HEMOVIDA_CONVOCACAO_INTERVALO_MS", fallback: 2_000, min: 0, max: 60_000 },
  /** Dias sem nova convocação para o mesmo doador (cooldown). */
  convocacaoCooldownDias: { name: "HEMOVIDA_CONVOCACAO_COOLDOWN_DIAS", fallback: 7, min: 0, max: 365 },
  /** Minutos entre dois syncs (full refresh) do espelho de doadores a partir do legado. */
  hemovidaSyncIntervaloMin: { name: "HEMOVIDA_SYNC_INTERVALO_MINUTOS", fallback: 15, min: 1, max: 1440 },
  /** Horas sem sync com sucesso até BLOQUEAR a convocação (o espelho ficaria velho demais para mandar WhatsApp). */
  hemovidaSyncStaleMaxHoras: { name: "HEMOVIDA_SYNC_STALE_MAX_HORAS", fallback: 24, min: 1, max: 720 },
  /** Minutos entre dois syncs MANUAIS (botão "Atualizar"), vale entre réplicas (0 = sem cooldown). */
  hemovidaSyncManualCooldownMin: { name: "HEMOVIDA_SYNC_MANUAL_COOLDOWN_MIN", fallback: 5, min: 0, max: 1440 },
} as const satisfies Record<string, IntSpec>;

export type CaptacaoEnvKey = keyof typeof CAPTACAO_ENV;

const warned = new Set<string>();

export function intFromEnv(spec: IntSpec, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[spec.name]?.trim();
  if (!raw) return spec.fallback;
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (Number.isInteger(value) && value >= spec.min && value <= spec.max) return value;
  if (!warned.has(spec.name)) {
    warned.add(spec.name);
    console.warn(`[captacao] ${spec.name} inválido; usando ${spec.fallback}`);
  }
  return spec.fallback;
}

export const captacaoSetting = (key: CaptacaoEnvKey, env: NodeJS.ProcessEnv = process.env) => intFromEnv(CAPTACAO_ENV[key], env);

const isHttpUrl = (value: string) => {
  try {
    const url = new URL(value.split("{token}").join("x"));
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
};

/**
 * Páginas do site para onde apontam os links dos e-mails: CAPTACAO_PUBLIC_BASE_URL (consulta/cancelamento,
 * obrigatória) e CAPTACAO_PUBLIC_CONFIRM_URL (confirmação; vazia => a de consulta). Sem elas o doador
 * receberia um e-mail sem como confirmar. Devolve o problema (sem valores) ou null se ok.
 */
export function publicLinksProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const base = env.CAPTACAO_PUBLIC_BASE_URL?.trim();
  const confirm = env.CAPTACAO_PUBLIC_CONFIRM_URL?.trim();
  if (!base) return "CAPTACAO_PUBLIC_BASE_URL não definida";
  if (!isHttpUrl(base)) return "CAPTACAO_PUBLIC_BASE_URL não é uma URL http(s)";
  if (confirm && !isHttpUrl(confirm)) return "CAPTACAO_PUBLIC_CONFIRM_URL não é uma URL http(s)";
  return null;
}

/**
 * Origem pública do site (esquema + host + porta), derivada de CAPTACAO_PUBLIC_BASE_URL (a mesma variável dos links dos
 * e-mails; o caminho e o marcador {token} são descartados). Ausente/inválida => null (links de convite indisponíveis).
 */
export function publicOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const base = env.CAPTACAO_PUBLIC_BASE_URL?.trim();
  if (!base || !isHttpUrl(base)) return null;
  return new URL(base.split("{token}").join("x")).origin;
}

export type EstoqueAlertaConfig = {
  /** null => alerta desligado (ausente ou não http(s)). */
  webhookUrl: string | null;
  webhookSecret: string | undefined;
  intervalMs: number;
  nivel: NivelAlerta;
  repetirMs: number;
  /** Empresa gestora cujas faixas o alerta usa; 0 => não configurada (alerta desligado). */
  empresaId: number;
};

/** Alerta de estoque sanguíneo crítico (ESTOQUE_ALERTA_*). Nível inválido => CRITICO (com aviso, sem valores sensíveis). */
export function estoqueAlertaConfig(env: NodeJS.ProcessEnv = process.env): EstoqueAlertaConfig {
  const url = env.ESTOQUE_ALERTA_WEBHOOK_URL?.trim();
  const nivelRaw = (env.ESTOQUE_ALERTA_NIVEL?.trim() || "CRITICO").toUpperCase();
  const nivel = (NIVEIS_ALERTA as readonly string[]).includes(nivelRaw) ? (nivelRaw as NivelAlerta) : "CRITICO";
  if (nivel !== nivelRaw && !warned.has("ESTOQUE_ALERTA_NIVEL")) {
    warned.add("ESTOQUE_ALERTA_NIVEL");
    console.warn("[captacao] ESTOQUE_ALERTA_NIVEL inválido; usando CRITICO");
  }
  return {
    webhookUrl: url && isHttpUrl(url) ? url : null,
    webhookSecret: env.ESTOQUE_ALERTA_WEBHOOK_SECRET?.trim() || undefined,
    intervalMs: captacaoSetting("estoqueAlertaIntervalMs", env),
    nivel,
    repetirMs: captacaoSetting("estoqueAlertaRepetirHoras", env) * 3_600_000,
    empresaId: captacaoSetting("estoqueAlertaEmpresaId", env),
  };
}

/** Segredo do CAPTCHA (Turnstile) das agendas sem confirmação por e-mail. Devolve o problema ou null se ok. */
export function captchaProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.CAPTACAO_CAPTCHA_SECRET?.trim() ? null : "CAPTACAO_CAPTCHA_SECRET não definida";
}

export const MIN_DONOR_KEY_LENGTH = 32;

/**
 * Chave do cadastro de doador (CAPTACAO_DONOR_KEY, >= 32 caracteres). Ausente/curta => o recurso fica DESLIGADO
 * (agenda pública com donorProfileEnabled=false e rotas /doadores respondendo 503). Devolve o problema ou null se ok.
 */
export function donorKeyProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.CAPTACAO_DONOR_KEY?.trim();
  if (!key) return "CAPTACAO_DONOR_KEY não definida";
  return key.length < MIN_DONOR_KEY_LENGTH ? `CAPTACAO_DONOR_KEY curta (mínimo ${MIN_DONOR_KEY_LENGTH} caracteres)` : null;
}

export const donorProfileEnabled = (env: NodeJS.ProcessEnv = process.env) => donorKeyProblem(env) === null;

/** Tamanho mínimo dos segredos do webhook/da chave de contato do WhatsApp (mesmo piso de CAPTACAO_PEPPER/CAPTACAO_DONOR_KEY). */
export const MIN_WHATSAPP_SECRET_LENGTH = 32;
const WHATSAPP_SECRETS = [
  "EVOLUTION_WEBHOOK_SECRET",
  "EVOLUTION_WEBHOOK_SECRET_ANTERIOR",
  "HEMOVIDA_CONTATO_HMAC_KEY",
  "HEMOVIDA_CONTATO_HMAC_KEY_ANTERIOR",
] as const;

/**
 * Segredos do webhook de respostas do WhatsApp DEFINIDOS mas curtos (< 32 caracteres, após trim). Ausentes não entram: sem eles o
 * webhook já responde 503 (fail-closed). Só os nomes, nunca os valores.
 */
export function whatsappSecretsProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  return WHATSAPP_SECRETS.filter((name) => {
    const v = env[name]?.trim();
    return !!v && v.length < MIN_WHATSAPP_SECRET_LENGTH;
  }).map((name) => `${name} curto (mínimo ${MIN_WHATSAPP_SECRET_LENGTH} caracteres)`);
}

const CAPTCHA_BYPASS_ENVS = ["development", "test"];

/**
 * Pular o CAPTCHA sem segredo exige opt-in explícito (CAPTACAO_CAPTCHA_DISABLED=true) E NODE_ENV development/test.
 * NODE_ENV indefinido, desconhecido ou production => fechado (fail-closed).
 */
export function captchaBypassAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CAPTACAO_CAPTCHA_DISABLED?.trim().toLowerCase() === "true" && CAPTCHA_BYPASS_ENVS.includes(env.NODE_ENV ?? "");
}

export const CAPTCHA_DISABLED_IGNORED =
  "CAPTACAO_CAPTCHA_DISABLED=true ignorado: o opt-in só vale com NODE_ENV=development ou test";

/**
 * Avisos de boot da Captação em produção. Não impedem o SGA de subir (o módulo é opcional e o POST público
 * já responde 503 enquanto faltar configuração: links => agendas com confirmação por e-mail; segredo do CAPTCHA
 * => agendas sem confirmação por e-mail). CAPTACAO_CAPTCHA_DISABLED=true em produção é ignorado, com aviso. Segredos do webhook do
 * WhatsApp curtos (whatsappSecretsProblems) também só avisam. Devolve as mensagens emitidas.
 */
export function warnCaptacaoBootConfig(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.NODE_ENV !== "production") return [];
  const links = publicLinksProblem(env);
  const captcha = captchaProblem(env);
  const ignored = env.CAPTACAO_CAPTCHA_DISABLED?.trim().toLowerCase() === "true" ? CAPTCHA_DISABLED_IGNORED : null;
  const segredosWhatsapp = whatsappSecretsProblems(env);
  if (links) console.error(`[captacao] ${links}: o agendamento público das agendas com confirmação por e-mail responde 503 até corrigir`);
  if (captcha) console.error(`[captacao] ${captcha}: o agendamento público das agendas sem confirmação por e-mail responde 503 até corrigir`);
  if (ignored) console.error(`[captacao] ${ignored}`);
  for (const p of segredosWhatsapp) console.error(`[captacao] ${p}: gere um segredo forte (ex.: openssl rand -base64 48)`);
  return [links, captcha, ignored, ...segredosWhatsapp].filter((p): p is string => p !== null);
}

/** Testes: volta a avisar sobre variáveis inválidas. */
export function resetCaptacaoConfigWarnings() {
  warned.clear();
}
