import { describe, it, expect, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { ProxyConfigError, assertProxyConfig, clientIp, createRateLimiter, rateLimitByIp, trustedProxyHops } from "./rateLimit.ts";

afterEach(() => {
  delete process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY_HOPS;
});

describe("createRateLimiter (janela deslizante)", () => {
  it("bloqueia acima de max dentro da janela e libera conforme os hits antigos saem", () => {
    let t = 0;
    const rl = createRateLimiter({ windowMs: 10_000, max: 2, now: () => t });
    expect(rl.hit("a").allowed).toBe(true);
    t = 4_000;
    expect(rl.hit("a").allowed).toBe(true);
    t = 5_000;
    expect(rl.hit("a")).toEqual({ allowed: false, retryAfterSeconds: 5 });
    // Chaves são independentes
    expect(rl.hit("b").allowed).toBe(true);
    // Deslizante: aos 10s o primeiro hit (t=0) expira, o de t=4s ainda conta
    t = 10_000;
    expect(rl.hit("a").allowed).toBe(true);
    expect(rl.hit("a")).toEqual({ allowed: false, retryAfterSeconds: 4 });
  });

  it("negado não consome cota; Retry-After mínimo de 1s", () => {
    let t = 0;
    const rl = createRateLimiter({ windowMs: 1_000, max: 1, now: () => t });
    rl.hit("k");
    t = 999;
    expect(rl.hit("k")).toEqual({ allowed: false, retryAfterSeconds: 1 });
    t = 1_000;
    expect(rl.hit("k").allowed).toBe(true);
  });

  it("teto de chaves: remove expiradas primeiro e, se cheio, a mais antiga", () => {
    let t = 0;
    const rl = createRateLimiter({ windowMs: 1_000, max: 1, maxKeys: 2, now: () => t });
    rl.hit("a");
    rl.hit("b");
    rl.hit("c"); // cheio, nada expirado: descarta "a"
    expect(rl.size).toBe(2);
    expect(rl.hit("b").allowed).toBe(false);
    expect(rl.hit("a").allowed).toBe(true); // "a" foi descartada (entra de novo, descartando "b")
    t = 5_000;
    rl.hit("z"); // tudo expirado: limpa
    expect(rl.size).toBeLessThanOrEqual(2);
    rl.reset();
    expect(rl.size).toBe(0);
  });
});

describe("clientIp", () => {
  const ipOf = async (headers: Record<string, string>) => {
    const app = new Hono();
    app.get("/", (c) => c.text(String(clientIp(c))));
    return (await app.request("/", { headers })).text();
  };

  it("ignora x-forwarded-for sem TRUST_PROXY (cliente poderia forjar)", async () => {
    expect(await ipOf({ "x-forwarded-for": "1.2.3.4" })).toBe("null");
  });

  it("com TRUST_PROXY=true (compat = 1 salto) usa o último valor (o acrescentado pelo proxy)", async () => {
    process.env.TRUST_PROXY = "true";
    expect(await ipOf({ "x-forwarded-for": "6.6.6.6, 10.0.0.9" })).toBe("10.0.0.9");
    expect(await ipOf({})).toBe("null");
  });

  it("TRUST_PROXY_HOPS=n: n-ésimo valor do fim; cadeia menor que n => socket; 0 => socket; prevalece sobre TRUST_PROXY", async () => {
    process.env.TRUST_PROXY_HOPS = "2";
    expect(await ipOf({ "x-forwarded-for": "6.6.6.6, 203.0.113.5, 10.0.0.9" })).toBe("203.0.113.5");
    expect(await ipOf({ "x-forwarded-for": "10.0.0.9" })).toBe("null");
    process.env.TRUST_PROXY_HOPS = "0";
    process.env.TRUST_PROXY = "true";
    expect(await ipOf({ "x-forwarded-for": "6.6.6.6" })).toBe("null");
  });
});

describe("rateLimitByIp", () => {
  it("429 com Retry-After e código RATE_LIMITED", async () => {
    process.env.TRUST_PROXY = "true";
    const app = new Hono();
    app.get("/", rateLimitByIp(createRateLimiter({ windowMs: 60_000, max: 1 }), "t"), (c) => c.text("ok"));
    const h = { "x-forwarded-for": "9.9.9.9" };
    expect((await app.request("/", { headers: h })).status).toBe(200);
    const res = await app.request("/", { headers: h });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await res.json()).code).toBe("RATE_LIMITED");
    expect((await app.request("/", { headers: { "x-forwarded-for": "8.8.8.8" } })).status).toBe(200);
  });

  it("IPv6 conta por /64: trocar o endereço dentro da mesma rede não escapa do limite", async () => {
    process.env.TRUST_PROXY_HOPS = "1";
    const app = new Hono();
    app.get("/", rateLimitByIp(createRateLimiter({ windowMs: 60_000, max: 2 }), "t"), (c) => c.text("ok"));
    const from = (ip: string) => app.request("/", { headers: { "x-forwarded-for": ip } });
    expect((await from("2001:db8:1:2::1")).status).toBe(200);
    expect((await from("2001:db8:1:2:ffff:ffff:ffff:ffff")).status).toBe(200);
    expect((await from("2001:0db8:0001:0002:abcd::9")).status).toBe(429);
    // Outro /64 tem a própria cota
    expect((await from("2001:db8:1:3::1")).status).toBe(200);
  });
});

describe("trustedProxyHops / assertProxyConfig", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lê TRUST_PROXY_HOPS (0..10); inválido => 0; sem ela, TRUST_PROXY=true => 1", () => {
    expect(trustedProxyHops({})).toBe(0);
    expect(trustedProxyHops({ TRUST_PROXY: "true" })).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: "3", TRUST_PROXY: "true" })).toBe(3);
    for (const bad of ["-1", "abc", "11", "1.5"]) expect(trustedProxyHops({ TRUST_PROXY_HOPS: bad })).toBe(0);
  });

  it("produção sem TRUST_PROXY_HOPS, com 0, inválido ou só o booleano obsoleto => não sobe (ProxyConfigError)", () => {
    for (const env of [
      { NODE_ENV: "production" },
      { NODE_ENV: "production", TRUST_PROXY_HOPS: "0" },
      { NODE_ENV: "production", TRUST_PROXY_HOPS: "abc" },
      { NODE_ENV: "production", TRUST_PROXY: "true" },
      { NODE_ENV: "production", TRUST_PROXY_HOPS: "", CAPTACAO_ALLOW_NO_PROXY: "false" },
    ]) {
      expect(() => assertProxyConfig(env), JSON.stringify(env)).toThrow(ProxyConfigError);
    }
    expect(() => assertProxyConfig({ NODE_ENV: "production" })).toThrow(/Railway = 1, Railway \+ Cloudflare = 2/);
    expect(() => assertProxyConfig({ NODE_ENV: "production", TRUST_PROXY: "true" })).toThrow(/obsoleto/);
  });

  it("CAPTACAO_ALLOW_NO_PROXY=true: produção sem proxy sobe com aviso; config correta fica em silêncio", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(assertProxyConfig({ NODE_ENV: "production", CAPTACAO_ALLOW_NO_PROXY: "true" })).toMatch(/não definido/);
    expect(assertProxyConfig({ NODE_ENV: "production", TRUST_PROXY_HOPS: "0", CAPTACAO_ALLOW_NO_PROXY: "true" })).toMatch(/=0/);
    expect(assertProxyConfig({ NODE_ENV: "production", TRUST_PROXY_HOPS: "1" })).toBeNull();
    expect(assertProxyConfig({ NODE_ENV: "production", TRUST_PROXY_HOPS: "2" })).toBeNull();
    expect(assertProxyConfig({ NODE_ENV: "development" })).toBeNull();
    expect(assertProxyConfig({ NODE_ENV: "development", TRUST_PROXY_HOPS: "0" })).toBeNull();
    // Fora de produção, valor inválido só avisa
    expect(assertProxyConfig({ TRUST_PROXY_HOPS: "abc" })).toMatch(/inválido/);
    expect(console.warn).toHaveBeenCalledTimes(3);
  });
});
