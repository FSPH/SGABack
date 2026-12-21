/**
 * Mensagens RECEBIDAS do WhatsApp (webhook do provedor). Contrato neutro: o resto do sistema só enxerga `MensagemRecebida`; o formato
 * do provedor fica no adapter (`evolutionGoInbound.ts`), substituível sem tocar no caso de uso.
 *
 * Autenticação: segredo compartilhado na querystring (`token`) OU no header `X-SGA-Webhook-Secret`, comparado em tempo constante com
 * EVOLUTION_WEBHOOK_SECRET (ou EVOLUTION_WEBHOOK_SECRET_ANTERIOR, durante a rotação). Sem o segredo configurado => WebhookNaoConfiguradoError
 * (a rota responde 503, fail-closed: nunca aceita sem segredo).
 */
import { createHash, timingSafeEqual } from "node:crypto";

export type MensagemRecebida = {
  idMensagem: string;
  instancia: string;
  /** Só dígitos (DDI + DDD + número), como veio do JID do remetente. */
  telefone: string;
  texto: string;
  recebidaEm: Date;
};

export const MOTIVOS_IGNORADO = [
  "EVENTO_NAO_MENSAGEM",
  "INSTANCIA_DIFERENTE",
  "FROM_ME",
  "GRUPO",
  "BROADCAST_STATUS",
  "NEWSLETTER",
  "SEM_TELEFONE",
  "NAO_TEXTO",
  "EDICAO",
  "EFEMERA_VIEW_ONCE",
  "TEXTO_VAZIO",
  "SEM_ID",
  "ANTIGA",
  "PAYLOAD_INVALIDO",
] as const;
export type MotivoIgnorado = (typeof MOTIVOS_IGNORADO)[number];

export type ResultadoParse = { ok: true; mensagem: MensagemRecebida } | { ok: false; motivo: MotivoIgnorado };

export type RequisicaoWebhook = { query: URLSearchParams; headers: Headers };

export interface InboundParser {
  /**
   * Lança SegredoInvalidoError (401) ou WebhookNaoConfiguradoError (503). Só usa query/headers: roda ANTES de ler o corpo (requisição
   * sem o segredo não consome leitura/parse do corpo).
   */
  autenticar(req: RequisicaoWebhook): void;
  /** Nunca lança: o que não for uma mensagem de texto processável volta como `{ ok: false, motivo }`. */
  parse(corpo: unknown): ResultadoParse;
}

export const WEBHOOK_SECRET_HEADER = "X-SGA-Webhook-Secret";

export class SegredoInvalidoError extends Error {
  constructor() {
    super("Segredo do webhook inválido");
    this.name = "SegredoInvalidoError";
  }
}

/** Configuração obrigatória do webhook ausente (só os NOMES das variáveis, nunca valores). */
export class WebhookNaoConfiguradoError extends Error {
  constructor(readonly variables: string[]) {
    super(`Webhook do WhatsApp não configurado: ${variables.join(", ")}`);
    this.name = "WebhookNaoConfiguradoError";
  }
}

const vazio = (v: string | undefined | null) => v === undefined || v === null || v.trim() === "";

/** Compara em tempo constante (os digests têm sempre o mesmo tamanho: nem o tamanho do segredo vaza). */
function confere(recebido: string, esperado: string): boolean {
  const a = createHash("sha256").update(recebido, "utf8").digest();
  const b = createHash("sha256").update(esperado, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Valida o segredo do webhook (querystring `token` ou header). Comum a qualquer provedor: os adapters delegam para cá.
 * Compara com os dois segredos SEM curto-circuito (o tempo não revela qual deles bateu).
 */
export function autenticarSegredo(req: RequisicaoWebhook, env: NodeJS.ProcessEnv = process.env): void {
  const atual = env.EVOLUTION_WEBHOOK_SECRET;
  if (vazio(atual)) throw new WebhookNaoConfiguradoError(["EVOLUTION_WEBHOOK_SECRET"]);
  const recebido = req.query.get("token") ?? req.headers.get(WEBHOOK_SECRET_HEADER) ?? "";
  if (recebido === "") throw new SegredoInvalidoError();
  const anterior = env.EVOLUTION_WEBHOOK_SECRET_ANTERIOR;
  const bateAtual = confere(recebido, atual!.trim());
  const bateAnterior = !vazio(anterior) && confere(recebido, anterior!.trim());
  if (!bateAtual && !bateAnterior) throw new SegredoInvalidoError();
}

/**
 * Chave de idempotência da mensagem recebida: sha256(instancia + ":" + idMensagem). O provedor reentrega a mesma mensagem (retries,
 * reconexão); a inbox guarda só este hash (nem texto nem telefone).
 */
export function hashMensagem(m: Pick<MensagemRecebida, "instancia" | "idMensagem">): string {
  return createHash("sha256").update(`${m.instancia}:${m.idMensagem}`, "utf8").digest("hex");
}
