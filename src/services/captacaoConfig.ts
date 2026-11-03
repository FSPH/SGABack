/**
 * Parâmetros numéricos da Captação lidos do env (validados; ausente/inválido => padrão, com aviso único
 * por variável inválida). Fonte única dos padrões documentados no .env.example.
 */
type IntSpec = { name: string; fallback: number; min: number; max: number };

export const CAPTACAO_ENV = {
  /** Dias após o horário até anonimizar o agendamento. */
  retentionDays: { name: "CAPTACAO_RETENTION_DAYS", fallback: 90, min: 1, max: 3650 },
  /** Dias após o horário até apagar as respostas do questionário (dado de saúde: prazo curto). */
  answersRetentionDays: { name: "CAPTACAO_ANSWERS_RETENTION_DAYS", fallback: 7, min: 0, max: 3650 },
  /** Dias de guarda da trilha de auditoria. */
  auditRetentionDays: { name: "CAPTACAO_AUDIT_RETENTION_DAYS", fallback: 365, min: 1, max: 3650 },
  /** Minutos que um agendamento PENDENTE_CONFIRMACAO segura a vaga esperando o clique no e-mail. */
  confirmTtlMinutes: { name: "CAPTACAO_CONFIRM_TTL_MINUTES", fallback: 30, min: 5, max: 24 * 60 },
  /** Agendamentos ativos (AGENDADO + pendentes não vencidos) por ipHash por agenda/dia (0 = sem teto). */
  maxPerIpDay: { name: "CAPTACAO_MAX_PER_IP_DAY", fallback: 5, min: 0, max: 10_000 },
  /** E-mails enfileirados por destinatário em 24 h (0 = sem teto). */
  emailMaxPerRecipientDay: { name: "CAPTACAO_EMAIL_MAX_PER_RECIPIENT_DAY", fallback: 5, min: 0, max: 10_000 },
  /** E-mails enviados (ou em envio) por hora, no total: circuit breaker do worker (0 = sem teto). */
  emailMaxPerHour: { name: "CAPTACAO_EMAIL_MAX_PER_HOUR", fallback: 300, min: 0, max: 1_000_000 },
  /** E-mails disparados pelo POST público por rede de origem (ipHash, IPv6 /64) por hora (0 = sem teto). */
  emailMaxPerIpHour: { name: "CAPTACAO_EMAIL_MAX_PER_IP_HOUR", fallback: 20, min: 0, max: 100_000 },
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
 * Avisos de boot da Captação em produção. Não impedem o SGA de subir (o módulo é opcional e o POST público
 * já responde 503 enquanto faltar configuração). Devolve as mensagens emitidas.
 */
export function warnCaptacaoBootConfig(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.NODE_ENV !== "production") return [];
  const problems = [publicLinksProblem(env)].filter((p): p is string => p !== null);
  for (const p of problems) console.error(`[captacao] ${p}: o agendamento público responde 503 até corrigir`);
  return problems;
}

/** Testes: volta a avisar sobre variáveis inválidas. */
export function resetCaptacaoConfigWarnings() {
  warned.clear();
}
