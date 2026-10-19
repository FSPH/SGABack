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
} from "./websocket.ts";

let server: Server;
let wss: ReturnType<typeof createWebSocketServer>;
let port: number;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const clients: WebSocket[] = [];

type Conn = { ws: WebSocket; messages: any[] };

/** Conecta e resolve após o "connected". Rejeita com o status HTTP quando o upgrade é recusado. */
function connect(headers: Record<string, string> = {}, query = ""): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers });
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

const settle = () => new Promise((r) => setTimeout(r, 50));

beforeAll(async () => {
  server = createServer();
  wss = createWebSocketServer(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  wss.close();
  server.close();
});

beforeEach(() => {
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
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
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { messages } = await connect();
    await broadcastUpdate(null, { type: "room_claimed", room_id: 1, occupants: [{ operator_name: "Ana" }] });
    await broadcastUpdate(null, { type: "room_released", room_id: 1 });
    await broadcastUpdate(null, { type: "room_state", room_id: 1 });
    await broadcastUpdate(null, { type: "settings_updated" });
    await broadcastUpdate(null, { type: "rooms_updated" });
    await broadcastUpdate(null, { type: "ticket_called" });
    await settle();

    expect(messages.map((m) => m.type)).toEqual(["connected", "rooms_updated", "ticket_called"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cookie válido: autentica no barramento, recebe eventos sensíveis e o userId vem do servidor (?user_id ignorado)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ user: { id: 321 } }));
    vi.stubGlobal("fetch", fetchMock);

    const { messages } = await connect({ cookie: "x=1; auth_token=good" }, "?user_id=999");
    await broadcastUpdate(null, { type: "room_claimed", room_id: 1 });
    await settle();

    expect(fetchMock).toHaveBeenCalledWith(
      "http://barramento.local/auth/validar",
      expect.objectContaining({ headers: expect.objectContaining({ Cookie: "auth_token=good" }) })
    );
    expect(messages.map((m) => m.type)).toEqual(["connected", "room_claimed"]);
    expect(isOperatorConnected(321)).toBe(true);
    expect(isOperatorConnected(999)).toBe(false);
  });

  it("cacheia token -> userId por 30s", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ user: { id: 5 } }));
    vi.stubGlobal("fetch", fetchMock);
    await connect({ cookie: "auth_token=cached" });
    await connect({ cookie: "auth_token=cached" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cookie presente mas inválido: 401 e socket destruído", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ message: "nope" }, 401)));
    await expect(connect({ cookie: "auth_token=bad" })).rejects.toMatchObject({ status: 401 });
  });

  it("usuário sem id numérico é tratado como inválido", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ user: { user: "abc" } })));
    await expect(connect({ cookie: "auth_token=weird" })).rejects.toMatchObject({ status: 401 });
  });

  it("barramento fora: 503", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    await expect(connect({ cookie: "auth_token=any" })).rejects.toMatchObject({ status: 503 });
  });

  it("barramento 5xx: 503", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({}, 502)));
    await expect(connect({ cookie: "auth_token=any2" })).rejects.toMatchObject({ status: 503 });
  });

  it("WS_ALLOWED_ORIGINS: rejeita Origin fora da lista com 403 e aceita a da lista", async () => {
    process.env.WS_ALLOWED_ORIGINS = "https://app.exemplo.com, https://outro.com";
    await expect(connect({ origin: "https://evil.com" })).rejects.toMatchObject({ status: 403 });
    await expect(connect({ origin: "https://app.exemplo.com" })).resolves.toBeTruthy();
  });

  it("cache negativo: token inválido repetido não volta ao barramento por 5s", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ message: "nope" }, 401));
    vi.stubGlobal("fetch", fetchMock);
    await expect(connect({ cookie: "auth_token=bad2" })).rejects.toMatchObject({ status: 401 });
    await expect(connect({ cookie: "auth_token=bad2" })).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("token com caracteres inválidos é recusado (401) sem chamar o barramento", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(connect({ cookie: "auth_token=a<b>c" })).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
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

describe("WebSocket — payload reduzido para anônimos", () => {
  it("anônimo recebe ticket reduzido; autenticado recebe o completo; DO recebe o reduzido e ignora sensíveis", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ user: { id: 51 } })));
    const anon = await connect();
    const authed = await connect({ cookie: "auth_token=tfull" });
    const ticket = { id: 1, ticketNumber: "A1", customerName: "Ana", notes: "n", operatorId: 51, status: "called" };

    const doFetch = vi.fn().mockResolvedValue(new Response("ok"));
    const env = { WEBSOCKET_DO: { idFromName: () => "g", get: () => ({ fetch: doFetch }) } };
    await broadcastUpdate(env, { type: "ticket_called", ticket, operatorId: 51 });
    await broadcastUpdate(env, { type: "room_claimed", room_id: 1, occupants: [{ operator_name: "Ana" }] });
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

  it("totem_heartbeat: só de socket autenticado, retransmitido apenas com type/totem_id/ts", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ user: { id: 31 } })));
    const totem = await connect({ cookie: "auth_token=ttotem" });
    const viewer = await connect();

    totem.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 4, secret: "x", timestamp: 1 }));
    await settle();

    const hb = viewer.messages.find((m) => m.type === "totem_heartbeat");
    expect(Object.keys(hb).sort()).toEqual(["totem_id", "ts", "type"]);
    expect(hb.totem_id).toBe(4);
  });

  it("totem_heartbeat de socket anônimo é ignorado (e inválido/throttled também)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ user: { id: 32 } })));
    const anon = await connect();
    const viewer = await connect();
    anon.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 1 }));
    await settle();
    expect(viewer.messages.some((m) => m.type === "totem_heartbeat")).toBe(false);

    const authed = await connect({ cookie: "auth_token=tauth" });
    authed.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: "abc" }));
    authed.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 2 }));
    authed.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 3 })); // throttle 1s
    await settle();
    expect(viewer.messages.filter((m) => m.type === "totem_heartbeat").map((m) => m.totem_id)).toEqual([2]);
  });

  it("WS_ALLOW_ANON_TOTEM_HEARTBEAT=true libera totens sem login", async () => {
    process.env.WS_ALLOW_ANON_TOTEM_HEARTBEAT = "true";
    try {
      const anon = await connect();
      const viewer = await connect();
      anon.ws.send(JSON.stringify({ type: "totem_heartbeat", totem_id: 9 }));
      await settle();
      expect(viewer.messages.some((m) => m.type === "totem_heartbeat" && m.totem_id === 9)).toBe(true);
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

  it("revalida o token no ciclo de ping e derruba o socket quando deixa de ser válido", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ user: { id: 41 } }));
    vi.stubGlobal("fetch", fetchMock);
    const { ws } = await connect({ cookie: "auth_token=trevoked" });
    const closed = new Promise((r) => ws.on("close", r));

    fetchMock.mockResolvedValue(json({ message: "revogado" }, 401));
    clearWsAuthCache();
    sweepClients();
    await closed;
    await settle();
    expect(isOperatorConnected(41)).toBe(false);
  });

  it("desregistra o operador ao fechar o último socket", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ user: { id: 777 } })));
    const { ws } = await connect({ cookie: "auth_token=t777" });
    expect(isOperatorConnected(777)).toBe(true);
    ws.close();
    await settle();
    expect(isOperatorConnected(777)).toBe(false);
  });

  it("broadcast direcionado só chega ao operador alvo", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ user: { id: 11 } })));
    const target = await connect({ cookie: "auth_token=t11" });
    const other = await connect();
    await broadcastUpdate(null, { type: "rooms_updated" }, "11");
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

  it("authenticateUpgrade: sem cookie => anonymous", async () => {
    expect(await authenticateUpgrade({ headers: {} })).toEqual({ kind: "anonymous" });
  });
});
