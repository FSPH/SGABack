/**
 * Limite de tamanho do corpo (mesma API do `bodyLimit` de "hono/body-limit"), seguro com `overrideGlobalObjects: false` (src/index.ts).
 *
 * Por que não o do Hono: sem `Content-Length` (POST vazio ou corpo em chunks, `Transfer-Encoding: chunked`) ele lê o corpo e recria a
 * requisição com `new Request(c.req.raw, ...)`. Com `overrideGlobalObjects: false`, `c.req.raw` é o Request leve do @hono/node-server,
 * que o construtor nativo não consegue copiar ("Cannot read private member #state") => 500 em qualquer rota com limite de corpo.
 * Aqui a requisição é recriada a partir da URL, do método e dos headers (nunca do objeto original).
 *
 * Com `Content-Length` (o caso comum) nada muda: compara o header e segue, sem ler o corpo.
 */
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";

export type BodyLimitOptions = {
  /** Tamanho máximo do corpo, em bytes. */
  maxSize: number;
  /** Resposta quando passa do limite (padrão: 413 "Payload Too Large"). */
  onError?: (c: Context) => Response | Promise<Response>;
};

function juntar(chunks: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

export function bodyLimit(options: BodyLimitOptions): MiddlewareHandler {
  const onError =
    options.onError ??
    (() => {
      throw new HTTPException(413, { res: new Response("Payload Too Large", { status: 413 }) });
    });
  const { maxSize } = options;

  return async function bodyLimitMiddleware(c, next) {
    const raw = c.req.raw;
    if (!raw.body) return next();
    const chunked = raw.headers.has("transfer-encoding");
    if (raw.headers.has("content-length") && !chunked) {
      return Number.parseInt(raw.headers.get("content-length") || "0", 10) > maxSize ? onError(c) : next();
    }

    let size = 0;
    const chunks: Uint8Array[] = [];
    const reader = raw.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxSize) {
        await reader.cancel().catch(() => {});
        return onError(c);
      }
      chunks.push(value);
    }

    // O corpo original já foi consumido: recria a requisição com o que foi lido (a partir da URL, ver o cabeçalho do arquivo).
    c.req.raw = new Request(raw.url, { method: raw.method, headers: new Headers(raw.headers), body: juntar(chunks, size) });
    return next();
  };
}
