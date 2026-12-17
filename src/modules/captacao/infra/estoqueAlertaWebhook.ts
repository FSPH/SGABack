/**
 * Adapter EstoqueAlertaNotifier -> webhook HTTP (POST JSON). Com segredo, assina o corpo com HMAC-SHA256 em
 * `X-SGA-Signature: sha256=<hex>`. A URL (pode conter token) e o segredo NUNCA vão para log nem para a mensagem do erro.
 */
import { createHmac } from "node:crypto";
import type { EstoqueAlertaNotifier } from "../application/estoqueAlertaPorts.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";

export const WEBHOOK_TIMEOUT_MS = 10_000;

export type WebhookConfig = { url: string; secret?: string; fetchImpl?: typeof fetch };

/** Erro com só o status HTTP (safeErrorCode loga `ESTOQUE_WEBHOOK_HTTP <status>`). */
export class WebhookHttpError extends Error {
  readonly code = "ESTOQUE_WEBHOOK_HTTP";
  constructor(readonly responseCode: number) {
    super(`webhook respondeu HTTP ${responseCode}`);
  }
}

export const assinar = (body: string, secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

export class WebhookEstoqueNotifier implements EstoqueAlertaNotifier {
  private readonly url: string;
  private readonly secret: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(config: WebhookConfig) {
    this.url = config.url;
    this.secret = config.secret || undefined;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async notificar(eventos: EstoqueCriticoEvent[]): Promise<void> {
    const body = JSON.stringify({ versao: 1, evento: "estoque.alerta", emitidoEm: new Date().toISOString(), itens: eventos });
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.secret) headers["X-SGA-Signature"] = assinar(body, this.secret);
    const res = await this.fetchImpl(this.url, { method: "POST", headers, body, signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) });
    if (!res.ok) throw new WebhookHttpError(res.status);
  }
}
