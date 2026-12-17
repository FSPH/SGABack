/**
 * Envio de mensagens WhatsApp via Evolution API.
 *
 * Configuração por env, validada com zod: EVOLUTION_API_URL, EVOLUTION_API_KEY, EVOLUTION_INSTANCE_NAME.
 * Sem EVOLUTION_API_URL o serviço fica DESABILITADO (aviso único no log): os fluxos que dependem dele
 * devem verificar `isWhatsAppEnabled()` antes de tentar enviar.
 * Config inválida também desabilita (erro único no log, só os nomes das variáveis, nunca os valores).
 */
import { z } from "zod";

export type WhatsAppMessage = { to: string; text: string };

export interface WhatsAppTransport {
  send(message: WhatsAppMessage): Promise<void>;
}

const EnvSchema = z.object({
  EVOLUTION_API_URL: z.string().trim().url(),
  EVOLUTION_API_KEY: z.string().trim().min(1),
  EVOLUTION_INSTANCE_NAME: z.string().trim().min(1),
});

export type WhatsAppConfig = {
  apiUrl: string;
  apiKey: string;
  instanceName: string;
};

export class WhatsAppConfigError extends Error {
  constructor(readonly variables: string[]) {
    super(`Configuração Evolution inválida: ${variables.join(", ")}`);
    this.name = "WhatsAppConfigError";
  }
}

const emptyToUndefined = (v: string | undefined) => (v === undefined || v.trim() === "" ? undefined : v);

/** Lê a config do env. `null` = desabilitado (sem EVOLUTION_API_URL). Inválida => WhatsAppConfigError. */
export function loadWhatsAppConfig(env: NodeJS.ProcessEnv = process.env): WhatsAppConfig | null {
  if (!emptyToUndefined(env.EVOLUTION_API_URL)) return null;
  const parsed = EnvSchema.safeParse({
    EVOLUTION_API_URL: env.EVOLUTION_API_URL,
    EVOLUTION_API_KEY: emptyToUndefined(env.EVOLUTION_API_KEY),
    EVOLUTION_INSTANCE_NAME: emptyToUndefined(env.EVOLUTION_INSTANCE_NAME),
  });
  if (!parsed.success) {
    throw new WhatsAppConfigError([...new Set(parsed.error.issues.map((i) => String(i.path[0])))]);
  }
  const c = parsed.data;
  return { apiUrl: c.EVOLUTION_API_URL, apiKey: c.EVOLUTION_API_KEY, instanceName: c.EVOLUTION_INSTANCE_NAME };
}

type Fetcher = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Sanitiza o número: mantém só dígitos, garante DDI 55 (Brasil). */
function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  return digits.startsWith("55") ? digits : `55${digits}`;
}

export function createWhatsAppTransport(config: WhatsAppConfig, fetch: Fetcher = globalThis.fetch): WhatsAppTransport {
  return {
    async send({ to, text }) {
      const phone = normalizePhone(to);
      const url = `${config.apiUrl}/send/text`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: config.apiKey },
        body: JSON.stringify({ number: phone, text, instance: config.instanceName }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "(sem body)");
        throw new Error(`Evolution API erro ${res.status}: ${body}`);
      }
    },
  };
}

// ─── Transporte do processo (lazy, com override para testes) ─────────────────

let override: { transport: WhatsAppTransport | null } | null = null;
let resolved: { transport: WhatsAppTransport | null } | null = null;

function resolveFromEnv(): WhatsAppTransport | null {
  try {
    const config = loadWhatsAppConfig();
    if (!config) {
      console.warn("[whatsapp] EVOLUTION_API_URL não configurado: envio WhatsApp desabilitado");
      return null;
    }
    return createWhatsAppTransport(config);
  } catch (err) {
    if (err instanceof WhatsAppConfigError) {
      console.error(`[whatsapp] ${err.message}: envio WhatsApp desabilitado`);
      return null;
    }
    throw err;
  }
}

/** Transporte ativo, ou `null` se o envio estiver desabilitado. Resolvido uma vez (aviso único). */
export function getWhatsAppTransport(): WhatsAppTransport | null {
  if (override) return override.transport;
  if (!resolved) resolved = { transport: resolveFromEnv() };
  return resolved.transport;
}

export function isWhatsAppEnabled(): boolean {
  return getWhatsAppTransport() !== null;
}

/** Testes: força um transporte (`null` = desabilitado). `undefined` volta a ler o env na próxima chamada. */
export function setWhatsAppTransport(transport: WhatsAppTransport | null | undefined) {
  override = transport === undefined ? null : { transport };
  resolved = null;
}
