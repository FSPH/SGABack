/**
 * Envio de e-mail (SMTP via nodemailer) atrás da interface `MailTransport` (DIP: o worker e o fluxo de
 * agendamento dependem só da interface; os testes injetam um transporte fake com `setTransport`).
 *
 * Configuração por env, validada com zod: SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM.
 * Sem SMTP_HOST o mailer fica DESABILITADO (um único aviso no log): o agendamento segue normalmente e a
 * linha do outbox nasce SKIPPED, sem corpo (ver CaptacaoEmailOutboxModel.enqueue). Config inválida
 * também desabilita (erro único no log, só os nomes das variáveis, nunca os valores).
 */
import nodemailer from "nodemailer";
import { z } from "zod";

/** Imagem embutida no HTML: `<img src="cid:...">` aponta para `cid` (o nodemailer a envia como inline). */
export type MailAttachment = { filename: string; path: string; cid: string };
export type MailMessage = { to: string; subject: string; text: string; html: string; attachments?: MailAttachment[] };

export interface MailTransport {
  send(message: MailMessage): Promise<void>;
}

const BOOL_RE = /^(true|false|1|0)$/i;
const NO_CRLF = (v: string) => !/[\r\n]/.test(v);

const SmtpEnvSchema = z
  .object({
    SMTP_HOST: z.string().trim().min(1).max(255).refine(NO_CRLF),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    SMTP_SECURE: z
      .string()
      .trim()
      .regex(BOOL_RE)
      .optional()
      .transform((v) => v !== undefined && /^(true|1)$/i.test(v)),
    SMTP_USER: z.string().min(1).max(255).optional(),
    SMTP_PASS: z.string().min(1).max(1024).optional(),
    SMTP_FROM: z.string().trim().min(3).max(255).refine(NO_CRLF).refine((v) => v.includes("@")),
  })
  .refine((v) => (v.SMTP_USER === undefined) === (v.SMTP_PASS === undefined), {
    message: "SMTP_USER e SMTP_PASS devem vir juntos",
    path: ["SMTP_PASS"],
  });

export type SmtpConfig = {
  host: string;
  port: number;
  secure: boolean;
  auth?: { user: string; pass: string };
  from: string;
};

export class MailerConfigError extends Error {
  constructor(readonly variables: string[]) {
    super(`Configuração SMTP inválida: ${variables.join(", ")}`);
    this.name = "MailerConfigError";
  }
}

const emptyToUndefined = (v: string | undefined) => (v === undefined || v.trim() === "" ? undefined : v);

/** Lê a config SMTP do env. `null` = desabilitado (sem SMTP_HOST). Inválida => MailerConfigError (sem valores). */
export function loadSmtpConfig(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  if (!emptyToUndefined(env.SMTP_HOST)) return null;
  const parsed = SmtpEnvSchema.safeParse({
    SMTP_HOST: env.SMTP_HOST,
    SMTP_PORT: emptyToUndefined(env.SMTP_PORT),
    SMTP_SECURE: emptyToUndefined(env.SMTP_SECURE),
    SMTP_USER: emptyToUndefined(env.SMTP_USER),
    SMTP_PASS: emptyToUndefined(env.SMTP_PASS),
    SMTP_FROM: env.SMTP_FROM,
  });
  if (!parsed.success) {
    throw new MailerConfigError([...new Set(parsed.error.issues.map((i) => String(i.path[0])))]);
  }
  const c = parsed.data;
  return {
    host: c.SMTP_HOST,
    port: c.SMTP_PORT,
    secure: c.SMTP_SECURE,
    ...(c.SMTP_USER && c.SMTP_PASS ? { auth: { user: c.SMTP_USER, pass: c.SMTP_PASS } } : {}),
    from: c.SMTP_FROM,
  };
}

/** Remove CR/LF/controles de valores que viram cabeçalho (defesa extra contra injeção de header). */
// eslint-disable-next-line no-control-regex -- remover controles é justamente o objetivo
const headerSafe = (v: string) => v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();

type SendMail = (options: { from: string } & MailMessage) => Promise<unknown>;
type TransportFactory = (options: Record<string, unknown>) => { sendMail: SendMail };

/**
 * Adapter nodemailer -> MailTransport. `factory` injetável para teste.
 * TLS obrigatório: sem `secure` (porta 587) exige STARTTLS (`requireTLS`: nunca cai para texto puro, o
 * corpo leva dado pessoal e o link com o token); TLS 1.2 no mínimo nos dois modos.
 */
export function createSmtpTransport(
  config: SmtpConfig,
  factory: TransportFactory = nodemailer.createTransport as unknown as TransportFactory,
): MailTransport {
  const transporter = factory({
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: !config.secure,
    tls: { minVersion: "TLSv1.2" },
    ...(config.auth ? { auth: config.auth } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return {
    async send(message) {
      await transporter.sendMail({
        from: config.from,
        to: headerSafe(message.to),
        subject: headerSafe(message.subject),
        text: message.text,
        html: message.html,
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      });
    },
  };
}

// ─── Transporte do processo (lazy, com override para testes) ─────────────────

let override: { transport: MailTransport | null } | null = null;
let resolved: { transport: MailTransport | null } | null = null;

function resolveFromEnv(): MailTransport | null {
  try {
    const config = loadSmtpConfig();
    if (!config) {
      console.warn("[mailer] SMTP_HOST não configurado: envio de e-mail desabilitado (outbox SKIPPED)");
      return null;
    }
    return createSmtpTransport(config);
  } catch (err) {
    if (err instanceof MailerConfigError) {
      console.error(`[mailer] ${err.message}: envio de e-mail desabilitado`);
      return null;
    }
    throw err;
  }
}

/** Transporte ativo, ou `null` se o envio estiver desabilitado. Resolvido uma vez (aviso único). */
export function getTransport(): MailTransport | null {
  if (override) return override.transport;
  if (!resolved) resolved = { transport: resolveFromEnv() };
  return resolved.transport;
}

export function isMailerEnabled(): boolean {
  return getTransport() !== null;
}

/**
 * Testes: força um transporte (`null` = desabilitado). `undefined` volta a ler o env na próxima chamada.
 */
export function setTransport(transport: MailTransport | null | undefined) {
  override = transport === undefined ? null : { transport };
  resolved = null;
}
