import { registerAccessGate, resetAccessGate } from "../../../../platform/billing/accessGate.ts";
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import WebSocket from "ws";
import {
  createWebSocketServer,
  broadcastUpdate,
  isOperatorConnected,
  isOriginAllowed,
  authenticateUpgrade,
  clearWsAuthCache,
  toPublicMessage,
  sweepClients,
  type AnonymousEmpresaResolver,
} from "./websocket.ts";
import { clearAuthProviders, registerAuthProvider, type AuthResult } from "../../../../platform/auth/authPort.ts";
import { runWithTenant, runWithoutTenant } from "../../../../platform/tenant/tenantContext.ts";

/** Provedor falso (modo barramento): o token do cookie `auth_token=<t>` mapeia para um AuthResult. */
let tokens: Record<string, AuthResult | (() => Promise<AuthResult>)> = {};
const authenticateSpy = vi.fn();
const ok = (userId: number | null, empresaId: number | null, isSuperAdmin = false): AuthResult => ({
  kind: "ok",
  context: { userId, empresaId, permissions: new Set(), isSuperAdmin, displayName: "x", source: "barramento" },
});
const cookieToken = (cookie?: string) => /(?:^|;\s*)auth_token=([^;]+)/.exec(cookie ?? "")?.[1];

/** panelId/totemId = id da empresa (1 ou 2); 99 inexistente; `empresa` slug a=1 b=2. */
const resolveAnonymousEmpresa: AnonymousEmpresaResolver = async (q) => {
  const found: number[] = [];
  let informed = 0;
  for (const k of ["panelId", "totemId"]) {
    const v = q.get(k);
    if (v === null) continue;
    informed++;
    if (v === "99") return { kind: "not_found" };
    found.push(Number(v));
  }
  const slug = q.get("empresa");
  if (slug !== null) {
    informed++;
    if (slug !== "a" && slug !== "b") return { kind: "not_found" };
    found.push(slug === "a" ? 1 : 2);
  }
  if (informed === 0) return { kind: "missing" };
  return new Set(found).size > 1 ? { kind: "mismatch" } : { kind: "ok", empresaId: found[0] };
};

let server: Server;
let wss: ReturnType<typeof createWebSocketServer>;
let port: number;

const clients: WebSocket[] = [];

type Conn = { ws: WebSocket; messages: any[] };

/** Conecta e resolve após o "connected". Rejeita com o status HTTP quando o upgrade é recusado. Anônimo sem query => ?panelId=1. */
function connect(headers: Record<string, string> = {}, query?: string): Promise<Conn> {
  const q = query ?? (headers.cookie ? "" : "?panelId=1");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${q}`, { headers });
    clients.push(ws);
    const messages: any[] = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      if (msg.type === "connected") resolve({ ws, messages });
    });
    ws.on("unexpected-response", (_req, res) => {
      reject(Object.assign(new Error("recusado"), { status: res.statusCode }));
    });
    ws.on("error", () => {});
  });
}

/** Autenticado como `userId` da `empresaId` (cookie único por token). */
const loginAs = (token: string, userId: number, empresaId: number) => {
  tokens[token] = ok(userId, empresaId);
  return { cookie: `auth_token=${token}` };
};

const broadcastTo = (empresaId: number, message: any, target?: string | null) =>
  runWithTenant(empresaId, () => broadcastUpdate(null, message, target));

const settle = () => new Promise((r) => setTimeout(r, 50));

beforeAll(async () => {
  server = createServer();
  wss = createWebSocketServer(server, { resolveAnonymousEmpresa });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  wss.close();
  server.close();
});

beforeEach(() => {
  tokens = {};
  authenticateSpy.mockReset();
  clearAuthProviders();
  registerAuthProvider({
    mode: "barramento",
    hasCredentials: (req) => !!cookieToken(req.header("cookie")),
    authenticate: async (req) => {
      authenticateSpy(req);
      const t = cookieToken(req.header("cookie"));
      const r = t ? tokens[t] : undefined;
      if (!r) return { kind: "unauthenticated", message: "nope" };
      return typeof r === "function" ? r() : r;
    },
  });
  delete process.env.WS_ALLOWED_ORIGINS;
  clearWsAuthCache();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  while (clients.length) clients.pop()!.terminate();
  await settle();
});

describe("WebSocket — autenticação do upgrade", () => {
  it("sem cookie: socket anônimo (somente leitura) conecta, não recebe eventos sensíveis mas recebe os demais", async () => {
    const { messages } = await connect();
    await broadcastTo(1, { type: "room_claimed", room_id: 1, occupants: [{ operator_name: "Ana" }] });
    await broadcastTo(1, { type: "room_released", room_id: 1 });
    await broadcastTo(1, { type: "room_state", room_id: 1 });
    await broadcastTo(1, { type: "settings_updated" });
    await broadcastTo(1, { type: "rooms_updated" });
    await broadcastTo(1, { type: "ticket_called" });
    await settle();

    expect(messages.map((m) => m.type)).toEqual(["connected", "rooms_updated", "ticket_called"]);
    expect(authenticateSpy).not.toHaveBeenCalled();
  });

  it("cookie válido: autentica pela porta, recebe eventos sensíveis e o userId vem do servidor (?user_id ignorado)", async () => {
    const { messages } = await connect(loginAs("good", 321, 1), "?user_id=999");
    await broadcastTo(1, { type: "room_claimed", room_id: 1 });
    await settle();

    expect(messages.map((m) => m.type)).toEqual(["connected", "room_claimed"]);
    expect(runWithTenant(1, () => isOperatorConnected(321))).toBe(true);
    expect(runWithTenant(1, () => isOperatorConnected(999))).toBe(false);
  });

  it("autenticado ignora identificadores da query: a empresa é a do usuário", async () => {
    const a = await connect(loginAs("ua", 5, 1), "?panelId=2");
    await broadcastTo(2, { type: "rooms_updated" });
    await broadcastTo(1, { type: "units_updated" });
    await settle();
    expect(a.messages.map((m) => m.type)).toEqual(["connected", "units_updated"]);
  });

  it("cacheia credencial -> usuário/empresa por 30s", async () => {
    const h = loginAs("cached", 5, 1);
    await connect(h);
    await connect(h);
    expect(authenticateSpy).toHaveBeenCalledTimes(1);
  });

  it("cookie presente mas inválido: 401 e socket destruído", async () => {
    await expect(connect({ cookie: "auth_token=bad" })).rejects.toMatchObject({ status: 401 });
  });

  it("usuário sem id numérico é tratado como inválido (401)", async () => {
    tokens.weird = ok(null, 1);
    await expect(connect({ cookie: "auth_token=weird" })).rejects.toMatchObject({ status: 401 });
  });

  it("super-admin (sem empresa) não abre canal de tempo real: 403", async () => {
    tokens.sa = ok(1, null, true);
    await expect(connect({ cookie: "auth_token=sa" })).rejects.toMatchObject({ status: 403 });
  });

  it("fonte de auth fora (unavailable, 5xx ou exceção): 503", async () => {
    tokens.down = { kind: "unavailable" };
    tokens.five = { kind: "unauthenticated", status: 502, message: "x" };
    tokens.boom = async () => {
      throw new Error("down");
    };
    for (const t of ["down", "five", "boom"]) await expect(connect({ cookie: `auth_token=${t}` })).rejects.toMatchObject({ status: 503 });
  });

  it("sem AuthProvider registrado para o modo: 503 (fail-closed)", async () => {
    clearAuthProviders();
    await expect(connect({ cookie: "auth_token=x" })).rejects.toMatchObject({ status: 503 });
  });

  it("WS_ALLOWED_ORIGINS: rejeita Origin fora da lista com 403 e aceita a da lista", async () => {
    process.env.WS_ALLOWED_ORIGINS = "https://app.exemplo.com, https://outro.com";
    await expect(connect({ origin: "https://evil.com" })).rejects.toMatchObject({ status: 403 });
    await expect(connect({ origin: "https://app.exemplo.com" })).resolves.toBeTruthy();
  });

  it("cache negativo: credencial inválida repetida não volta à fonte de auth por 5s", async () => {
    await expect(connect({ cookie: "auth_token=bad2" })).rejects.toMatchObject({ status: 401 });
    await expect(connect({ cookie: "auth_token=bad2" })).rejects.toMatchObject({ status: 401 });
    expect(authenticateSpy).toHaveBeenCalledTimes(1);
  });

  it("Origin da lista é normalizada (caixa/barra final)", async () => {
    process.env.WS_ALLOWED_ORIGINS = "HTTPS://App.Exemplo.com/";
    await expect(connect({ origin: "https://app.exemplo.com" })).resolves.toBeTruthy();
  });

  it("produção sem WS_ALLOWED_ORIGINS: só Origin same-host", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      await expect(connect({ origin: "https://evil.com" })).rejects.toMatchObject({ status: 403 });
      await expect(connect({ origin: `http://127.0.0.1:${port}` })).resolves.toBeTruthy();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("caminho diferente de /ws e /websocket é descartado", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/outra`);
    clients.push(ws);
    const err = await new Promise<Error>((resolve) => ws.on("error", resolve));
    expect(err).toBeTruthy();
  });
});

describe("WebSocket — empresa do cliente anônimo (painel/totem)", () => {
  it("sem identificador: 400; inexistente: 404; empresas diferentes: 422", async () => {
    await expect(connect({}, "")).rejects.toMatchObject({ status: 400 });
    await expect(connect({}, "?panelId=99")).rejects.toMatchObject({ status: 404 });
    await expect(connect({}, "?panelId=1&totemId=2")).rejects.toMatchObject({ status: 422 });
  });

  it("aceita ?empresa=<slug>, ?panelId= e ?totemId= (mesma empresa)", async () => {
    await expect(connect({}, "?empresa=a")).resolves.toBeTruthy();
    await expect(connect({}, "?panelId=1&totemId=1")).resolves.toBeTruthy();
  });

});

describe("WebSocket — gate de cobrança no handshake", () => {
  afterEach(() => resetAccessGate());

  it("anônimo => superfície publico; logado => operacao; bloqueada => 402; gate com erro => liberado", async () => {
    const seen: string[] = [];
    registerAccessGate({
      check: async (id, surface) => {
        seen.push(`${id}:${surface}`);
        return id === 2 ? { allowed: false, state: "SUSPENSA", code: "BILLING_SUSPENDED", message: "x" } : { allowed: true, state: "ATIVA" };
      },
    });
    await expect(connect({}, "?empresa=a")).resolves.toBeTruthy();
    await expect(connect({}, "?empresa=b")).rejects.toMatchObject({ status: 402 });
    await expect(connect(loginAs("tk", 5, 1), "")).resolves.toBeTruthy();
    await expect(connect(loginAs("tk2", 6, 2), "")).rejects.toMatchObject({ status: 402 });
    expect(seen).toEqual(expect.arrayContaining(["1:publico", "2:publico", "1:operacao", "2:operacao"]));
    vi.spyOn(console, "error").mockImplementation(() => {});
    registerAccessGate({ check: async () => { throw new Error("fora"); } });
    await expect(connect({}, "?empresa=a")).resolves.toBeTruthy();
  });
});

describe("WebSocket — isolamento por empresa", () => {
  it("evento da empresa A não chega a anônimos nem autenticados da empresa B (e vice-versa)", async () => {
    const anonA = await connect({}, "?panelId=1");
    const anonB = await connect({}, "?panelId=2");
    const userA = await connect(loginAs("ta", 10, 1));
    const userB = await connect(loginAs("tb", 20, 2));

    await broadcastTo(1, { type: "ticket_called", ticket: { id: 1 } });
    await broadcastTo(2, { type: "room_claimed", room_id: 7 });
    await settle();

    const types = (c: Conn) => c.messages.map((m) => m.type).filter((t) => t !== "connected");
    expect(types(anonA)).toEqual(["ticket_called"]);
    expect(types(userA)).toEqual(["ticket_called"]);
    expect(types(anonB)).toEqual([]);
    expect(types(userB)).toEqual(["room_claimed"]);
  });

  it("broadcast sem empresa no contexto é descartado (sem broadcast global)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const anon = await connect();
    await runWithoutTenant(() => broadcastUpdate(null, { type: "rooms_updated" }));
    await settle();
    expect(anon.messages.map((m) => m.type)).toEqual(["connected"]);
  });

  it("empresaId explícita tem precedência sobre o contexto", async () => {
    const anonB = await connect({}, "?panelId=2");
    await runWithTenant(1, () => broadcastUpdate(null, { type: "rooms_updated" }, null, 2));
    await settle();
    expect(anonB.messages.map((m) => m.type)).toContain("rooms_updated");
  });

  it("mesmo operatorId em empresas diferentes: presença e envio direcionado não se misturam", async () => {
    const a = await connect(loginAs("o1", 11, 1));
    const b = await connect(loginAs("o2", 11, 2));
    expect(runWithTenant(1, () => isOperatorConnected(11))).toBe(true);
    expect(runWithTenant(2, () => isOperatorConnected(11))).toBe(true);
    expect(runWithTenant(3, () => isOperatorConnected(11))).toBe(false);
    expect(runWithoutTenant(() => isOperatorConnected(11))).toBe(false); // sem contexto de tenant

    await broadcastTo(1, { type: "rooms_updated" }, "11");
    await settle();
    expect(a.messages.some((m) => m.type === "rooms_updated")).toBe(true);
    expect(b.messages.some((m) => m.type === "rooms_updated")).toBe(false);
    b.ws.close();
    await settle();
    expect(runWithTenant(2, () => isOperatorConnected(11))).toBe(false);
    expect(runWithTenant(1, () => isOperatorConnected(11))).toBe(true);
  });

  it("DO: uma instância por empresa", async () => {
    const names: string[] = [];
    const env = { WEBSOCKET_DO: { idFromName: (n: string) => (names.push(n), n), get: () => ({ fetch: vi.fn().mockResolvedValue(new Response("ok")) }) } };
    await runWithTenant(7, () => broadcastUpdate(env, { type: "rooms_updated" }));
    expect(names).toEqual(["empresa-7"]);
  });
});

describe("WebSocket — payload reduzido para anônimos", () => {
  it("anônimo recebe ticket reduzido; autenticado recebe o completo; DO recebe o reduzido e ignora sensíveis", async () => {
    const anon = await connect();
    const authed = await connect(loginAs("tfull", 51, 1));
    const ticket = { id: 1, ticketNumber: "A1", customerName: "Ana", notes: "n", operatorId: 51, status: "called" };

    const doFetch = vi.fn().mockResolvedValue(new Response("ok"));
    const env = { WEBSOCKET_DO: { idFromName: () => "g", get: () => ({ fetch: doFetch }) } };
    await runWithTenant(1, async () => {
      await broadcastUpdate(env, { type: "ticket_called", ticket, operatorId: 51 });
      await broadcastUpdate(env, { type: "room_claimed", room_id: 1, occupants: [{ operator_name: "Ana" }] });
    });
    await settle();

    const anonMsg = anon.messages.find((m) => m.type === "ticket_called");
    expect(anonMsg.ticket).toEqual({ id: 1, ticketNumber: "A1", status: "called" });
    expect(anonMsg.operatorId).toBeUndefined();
    const authedMsg = authed.messages.find((m) => m.type === "ticket_called");
    expect(authedMsg.ticket.customerName).toBe("Ana");
    expect(authedMsg.operatorId).toBe(51);

    expect(doFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(doFetch.mock.calls[0][1].body).ticket.customerName).toBeUndefined();
  });
});

describe("WebSocket — mensagens e ciclo de vida", () => {
  it("ping => pong; mensagem inválida é ignorada", async () => {
    const a = await connect();
    a.ws.send("{nao-json");
    a.ws.send(JSON.stringify({ type: "ping" }));
    await settle();
    expect(a.messages.map((m) => m.type)).toContain("pong");
  });

  it("totem_heartbeat: só de socket autenticado, retransmitido só à empresa e apenas com type/totem_id/ts", async () => {
    const totem = await connect(loginAs("ttotem", 31, 1));
    const viewer = await connect({}, "?panelId=1");
    const other = await connect({}, "?panelId=2");

    totem.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 4, secret: "x", timestamp: 1 }));
    await settle();

    const hb = viewer.messages.find((m) => m.type === "totem_heartbeat");
    expect(Object.keys(hb).sort()).toEqual(["totem_id", "ts", "type"]);
    expect(hb.totem_id).toBe(4);
    expect(other.messages.some((m) => m.type === "totem_heartbeat")).toBe(false);
  });

  it("totem_heartbeat de socket anônimo é ignorado (e inválido/throttled também)", async () => {
    const anon = await connect();
    const viewer = await connect();
    anon.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 1 }));
    await settle();
    expect(viewer.messages.some((m) => m.type === "totem_heartbeat")).toBe(false);

    const authed = await connect(loginAs("tauth", 32, 1));
    authed.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: "abc" }));
    authed.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 2 }));
    authed.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 3 })); // throttle 1s
    await settle();
    expect(viewer.messages.filter((m) => m.type === "totem_heartbeat").map((m) => m.totem_id)).toEqual([2]);
  });

  it("WS_ALLOW_ANON_TOTEM_HEARTBEAT=true libera totens sem login (na própria empresa)", async () => {
    process.env.WS_ALLOW_ANON_TOTEM_HEARTBEAT = "true";
    try {
      const anon = await connect();
      const viewer = await connect();
      const other = await connect({}, "?panelId=2");
      anon.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 9 }));
      await settle();
      expect(viewer.messages.some((m) => m.type === "totem_heartbeat" && m.totem_id === 9)).toBe(true);
      expect(other.messages.some((m) => m.type === "totem_heartbeat")).toBe(false);
    } finally {
      delete process.env.WS_ALLOW_ANON_TOTEM_HEARTBEAT;
    }
  });

  it("maxPayload de 4KB: mensagem maior derruba o socket", async () => {
    const a = await connect();
    const closed = new Promise((r) => a.ws.on("close", r));
    a.ws.send("x".repeat(5000));
    await closed;
  });

  it("revalida a credencial no ciclo de ping e derruba o socket quando deixa de ser válida", async () => {
    const { ws } = await connect(loginAs("trevoked", 41, 1));
    const closed = new Promise((r) => ws.on("close", r));

    delete tokens.trevoked; // sessão revogada / usuário desativado
    clearWsAuthCache();
    sweepClients();
    await closed;
    await settle();
    expect(runWithTenant(1, () => isOperatorConnected(41))).toBe(false);
  });

  it("revalidação que devolve outra empresa/usuário derruba o socket", async () => {
    const { ws } = await connect(loginAs("tswap", 42, 1));
    const closed = new Promise((r) => ws.on("close", r));
    tokens.tswap = ok(42, 2);
    clearWsAuthCache();
    sweepClients();
    await closed;
  });

  it("revalidação com a fonte de auth fora mantém o socket", async () => {
    const { ws } = await connect(loginAs("tkeep", 43, 1));
    tokens.tkeep = { kind: "unavailable" };
    clearWsAuthCache();
    sweepClients();
    await settle();
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("desregistra o operador ao fechar o último socket", async () => {
    const { ws } = await connect(loginAs("t777", 777, 1));
    expect(runWithTenant(1, () => isOperatorConnected(777))).toBe(true);
    ws.close();
    await settle();
    expect(runWithTenant(1, () => isOperatorConnected(777))).toBe(false);
  });

  it("broadcast direcionado só chega ao operador alvo", async () => {
    const target = await connect(loginAs("t11", 11, 1));
    const other = await connect();
    await broadcastTo(1, { type: "rooms_updated" }, "11");
    await settle();
    expect(target.messages.some((m) => m.type === "rooms_updated")).toBe(true);
    expect(other.messages.some((m) => m.type === "rooms_updated")).toBe(false);
  });
});

describe("helpers", () => {
  it("isOriginAllowed: sem env libera; sem Origin libera; com env filtra", () => {
    expect(isOriginAllowed("https://x.com")).toBe(true);
    process.env.WS_ALLOWED_ORIGINS = "https://a.com";
    expect(isOriginAllowed(undefined)).toBe(true);
    expect(isOriginAllowed("https://a.com")).toBe(true);
    expect(isOriginAllowed("https://b.com")).toBe(false);
    process.env.WS_ALLOWED_ORIGINS = "  ";
    expect(isOriginAllowed("https://b.com")).toBe(true);
  });

  it("isOriginAllowed em produção sem env: same-host; com env: a lista", () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(isOriginAllowed("https://a.com", "a.com")).toBe(true);
      expect(isOriginAllowed("https://b.com", "a.com")).toBe(false);
      expect(isOriginAllowed(undefined, "a.com")).toBe(true);
      process.env.WS_ALLOWED_ORIGINS = "https://b.com/";
      expect(isOriginAllowed("https://B.com", "a.com")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("toPublicMessage reduz eventos de ticket (sem customerName/notes/operatorId) e ignora outros tipos", () => {
    const reduced = toPublicMessage({
      type: "ticket_called",
      operatorId: 5,
      ticket: { id: 1, ticket_number: "A001", customer_name: "Ana", customerName: "Ana", notes: "x", operatorId: 5, color: "#fff", room_name: "G1", is_priority: 1, called_at: "t", status: "called", service_name: "S" },
    });
    expect(reduced).toEqual({
      type: "ticket_called",
      ticket: { id: 1, ticket_number: "A001", color: "#fff", room_name: "G1", is_priority: 1, called_at: "t", status: "called", service_name: "S" },
    });
    expect(toPublicMessage({ type: "ticket_finished", ticket_id: 3, operatorId: 5 })).toEqual({ type: "ticket_finished", ticket_id: 3 });
    expect(toPublicMessage({ type: "rooms_updated" })).toBeNull();
  });

  it("toPublicMessage nunca expõe empresaOperadoraId (nem aninhada no ticket)", () => {
    const reduced = toPublicMessage({ type: "ticket_created", empresaOperadoraId: 7, ticket: { id: 1, empresaOperadoraId: 7, ticketNumber: "A1", status: "waiting" } });
    expect(JSON.stringify(reduced)).not.toContain("empresaOperadoraId");
    expect(reduced).toEqual({ type: "ticket_created", ticket: { id: 1, ticketNumber: "A1", status: "waiting" } });
  });

  it("authenticateUpgrade: sem cookie => anonymous; com cookie válido => user com a empresa", async () => {
    expect(await authenticateUpgrade({ headers: {} })).toEqual({ kind: "anonymous" });
    tokens.u = ok(8, 3);
    expect(await authenticateUpgrade({ headers: { cookie: "auth_token=u" }, url: "/ws" })).toEqual({ kind: "user", userId: 8, empresaId: 3 });
  });
});

// Por último: createWebSocketServer troca o singleton `wss` do módulo.
describe("WebSocket — sem resolver de empresa", () => {
  it("sem resolver injetado os anônimos são recusados (fail-closed)", async () => {
    const s = createServer();
    const w = createWebSocketServer(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const p = (s.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${p}/ws?panelId=1`);
    clients.push(ws);
    ws.on("error", () => {});
    const status = await new Promise<number>((resolve) => ws.on("unexpected-response", (_r, res) => resolve(res.statusCode!)));
    expect(status).toBe(400);
    w.close();
    s.close();
  });
});
