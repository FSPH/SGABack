import { describe, it, expect, vi } from "vitest";
import { createHmac } from "node:crypto";
import { WebhookEstoqueNotifier, WebhookHttpError } from "./estoqueAlertaWebhook.ts";
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";

const URL_COM_TOKEN = "https://hook.example/in?token=SEGREDO";
const evento: EstoqueCriticoEvent = {
  tipoSanguineo: "O-", situacao: "CRITICO", situacaoAnterior: null, quantidade: 3, minimo: 5, ideal: 10,
  detectadoEm: new Date("2026-12-17T12:00:00Z"), evento: "estoque.critico",
};

const fakeFetch = (status = 200) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status }));

describe("WebhookEstoqueNotifier", () => {
  it("POST JSON versionado, com timeout e sem assinatura quando não há segredo", async () => {
    const fetchImpl = fakeFetch();
    await new WebhookEstoqueNotifier({ url: URL_COM_TOKEN, fetchImpl: fetchImpl as unknown as typeof fetch }).notificar([evento]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(URL_COM_TOKEN);
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const headers = init?.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-SGA-Signature"]).toBeUndefined();
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ versao: 1, evento: "estoque.alerta", itens: [{ tipoSanguineo: "O-", evento: "estoque.critico", detectadoEm: "2026-12-17T12:00:00.000Z" }] });
    expect(new Date(body.emitidoEm).toISOString()).toBe(body.emitidoEm);
  });

  it("com segredo assina o corpo exato (HMAC-SHA256)", async () => {
    const fetchImpl = fakeFetch();
    await new WebhookEstoqueNotifier({ url: URL_COM_TOKEN, secret: "s3gredo", fetchImpl: fetchImpl as unknown as typeof fetch }).notificar([evento]);
    const init = fetchImpl.mock.calls[0][1]!;
    const esperado = `sha256=${createHmac("sha256", "s3gredo").update(String(init.body)).digest("hex")}`;
    expect((init.headers as Record<string, string>)["X-SGA-Signature"]).toBe(esperado);
  });

  it("resposta não-2xx lança erro só com o status (nem URL nem segredo)", async () => {
    const notifier = new WebhookEstoqueNotifier({ url: URL_COM_TOKEN, secret: "s3gredo", fetchImpl: fakeFetch(503) as unknown as typeof fetch });
    const err = await notifier.notificar([evento]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebhookHttpError);
    expect(safeErrorCode(err)).toBe("ESTOQUE_WEBHOOK_HTTP 503");
    expect(String((err as Error).message)).not.toContain("SEGREDO");
    expect(String((err as Error).message)).not.toContain("s3gredo");
  });
});
