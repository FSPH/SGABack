import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "./bodyLimit.ts";

// Servidor Node REAL com overrideGlobalObjects: false (igual a src/index.ts): é só aí que o bodyLimit do Hono quebrava (o app.request
// do teste usa o Request nativo e não reproduz).
const MAX = 64;
let server: ServerType;
let port: number;

beforeAll(async () => {
  const app = new Hono();
  app.use("*", bodyLimit({ maxSize: MAX, onError: (c) => c.json({ code: "PAYLOAD_TOO_LARGE" }, 413) }));
  app.post("/", async (c) => c.json({ texto: await c.req.text(), metodo: c.req.method, tipo: c.req.header("content-type") ?? null }));
  app.get("/", (c) => c.json({ ok: true }));
  app.onError((e, c) => c.json({ code: "INTERNAL_ERROR", detalhe: (e as Error).message }, 500));
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", overrideGlobalObjects: false }, () => resolve());
  });
  port = (server.address() as AddressInfo).port;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Requisição HTTP crua (controle total dos headers: sem Content-Length, chunked etc.). */
function enviar(opts: { method?: string; headers?: Record<string, string>; partes?: string[] }): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/", method: opts.method ?? "POST", headers: opts.headers }, (res) => {
      let dados = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (dados += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(dados || "{}") }));
    });
    req.on("error", reject);
    for (const p of opts.partes ?? []) req.write(p);
    req.end();
  });
}

/** POST cru no socket, SEM Content-Length nem Transfer-Encoding (como o curl -X POST sem -d): o cliente http do Node poria Content-Length: 0. */
function postSemCorpoCru(): Promise<{ status: number; corpo: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(port, "127.0.0.1", () => s.write("POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"));
    let dados = "";
    s.setEncoding("utf8");
    s.on("data", (d) => (dados += d));
    s.on("error", reject);
    s.on("end", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(dados)?.[1] ?? 0), corpo: dados.slice(dados.indexOf("\r\n\r\n") + 4) }));
  });
}

describe("bodyLimit (platform/http) com overrideGlobalObjects: false", () => {
  it("POST sem corpo e sem Content-Length segue para a rota (antes: 500 'Cannot read private member #state')", async () => {
    const r = await postSemCorpoCru();
    expect(r.status).toBe(200);
    expect(r.corpo).toContain('"metodo":"POST"');
  });

  it("corpo em chunks (Transfer-Encoding: chunked) dentro do limite chega inteiro à rota, com os headers", async () => {
    const r = await enviar({ headers: { "Content-Type": "application/json", "Transfer-Encoding": "chunked" }, partes: ['{"a":', "1}"] });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ texto: '{"a":1}', metodo: "POST", tipo: "application/json" });
  });

  it("corpo em chunks acima do limite => onError (413)", async () => {
    const r = await enviar({ headers: { "Transfer-Encoding": "chunked" }, partes: ["x".repeat(40), "y".repeat(40)] });
    expect(r.status).toBe(413);
    expect(r.json).toEqual({ code: "PAYLOAD_TOO_LARGE" });
  });

  it("com Content-Length: decide pelo header, sem reler o corpo", async () => {
    const ok = await enviar({ headers: { "Content-Length": "5" }, partes: ["abcde"] });
    expect(ok).toMatchObject({ status: 200, json: { texto: "abcde" } });
    const grande = "z".repeat(MAX + 1);
    const r = await enviar({ headers: { "Content-Length": String(grande.length) }, partes: [grande] });
    expect(r.status).toBe(413);
  });

  it("GET (sem corpo) passa direto", async () => {
    expect(await enviar({ method: "GET" })).toMatchObject({ status: 200, json: { ok: true } });
  });

  it("sem onError: 413 padrão", async () => {
    const app = new Hono();
    app.use("*", bodyLimit({ maxSize: 2 }));
    app.post("/", (c) => c.text("ok"));
    const res = await app.request("/", { method: "POST", body: "abc", headers: { "Content-Length": "3" } });
    expect(res.status).toBe(413);
  });
});

describe("ninguém usa o bodyLimit do Hono direto", () => {
  it("nenhum arquivo de src importa 'hono/body-limit' (usar platform/http/bodyLimit.ts)", () => {
    const SRC = join(process.cwd(), "src");
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    const proibidos = walk(SRC)
      .filter((f) => f.endsWith(".ts") && !f.endsWith("bodyLimit.test.ts"))
      .filter((f) => /from\s+["']hono\/body-limit["']/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split(sep).join("/"));
    expect(proibidos).toEqual([]);
  });
});
