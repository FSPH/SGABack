import { WebSocketServer } from "ws";
import { Server, IncomingMessage } from "http";
import type { Duplex } from "stream";
import { getTokenFromCookie, isValidToken, requestBarramentoValidation } from "../../../../platform/auth/barramento.ts";
import { isSameHostOrigin, normalizeOrigin, parseOriginList } from "../../../../platform/http/origin.ts";
import { getUserIdFromUser } from "../../../../platform/auth/operatorId.ts";

let wss: WebSocketServer | null = null;
const operatorSockets = new Map<string, Set<any>>();

/**
 * Eventos que carregam dados de operadores (nome/ocupação) ou configuração: só vão para
 * sockets autenticados. Sockets anônimos (displays/totem públicos) recebem os demais.
 */
const SENSITIVE_EVENT_TYPES = new Set(["room_claimed", "room_released", "room_state", "settings_updated"]);

/**
 * Eventos de ticket: sockets autenticados recebem o payload completo; anônimos (displays/totem/
 * acompanhamento) só recebem os campos que as telas públicas usam (sem customerName/notes/operatorId).
 * As telas públicas apenas reagem ao `type` e refazem o fetch.
 */
const PUBLIC_TICKET_EVENT_TYPES = new Set([
  "ticket_called",
  "ticket_created",
  "ticket_started",
  "ticket_finished",
  "ticket_next_step",
]);
const PUBLIC_TICKET_FIELDS = [
  "id",
  "ticketNumber",
  "ticket_number",
  "serviceId",
  "service_name",
  "color",
  "room_name",
  "isPriority",
  "is_priority",
  "calledAt",
  "called_at",
  "status",
] as const;

/** Versão reduzida (pública) da mensagem, ou null quando o tipo não exige redução. */
export function toPublicMessage(message: any): Record<string, unknown> | null {
  if (!message || !PUBLIC_TICKET_EVENT_TYPES.has(message.type)) return null;
  const out: Record<string, unknown> = { type: message.type };
  if (message.ticket_id !== undefined) out.ticket_id = message.ticket_id;
  if (message.ticket && typeof message.ticket === "object") {
    const ticket: Record<string, unknown> = {};
    for (const field of PUBLIC_TICKET_FIELDS) {
      if (message.ticket[field] !== undefined) ticket[field] = message.ticket[field];
    }
    out.ticket = ticket;
  }
  return out;
}

const AUTH_CACHE_TTL_MS = 30_000;
const INVALID_TOKEN_TTL_MS = 5_000;
const MAX_TOKEN_CACHE = 1000;
const MAX_WS_PAYLOAD_BYTES = 4 * 1024;
const TOTEM_HEARTBEAT_MIN_INTERVAL_MS = 1_000;

const authCache = new Map<string, { userId: number; expiresAt: number }>();
/** Cache negativo: evita martelar o barramento com um token inválido repetido. */
const invalidTokenCache = new Map<string, number>();
const inflightValidations = new Map<string, Promise<UpgradeAuth>>();

function boundedSet<V>(map: Map<string, V>, key: string, value: V, isExpired: (v: V) => boolean) {
  if (map.size >= MAX_TOKEN_CACHE) {
    for (const [k, v] of map) if (isExpired(v)) map.delete(k);
    if (map.size >= MAX_TOKEN_CACHE) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  map.set(key, value);
}

export type UpgradeAuth =
  | { kind: "anonymous" }
  | { kind: "user"; userId: number }
  | { kind: "invalid" }
  | { kind: "unavailable" };

/** Limpa o cache de tokens do handshake (uso em testes). */
export function clearWsAuthCache() {
  authCache.clear();
  invalidTokenCache.clear();
  inflightValidations.clear();
}

async function requestWsValidation(token: string, userAgent?: string): Promise<UpgradeAuth> {
  try {
    // O barramento amarra o token ao User-Agent do navegador: repassamos o do handshake.
    const response = await requestBarramentoValidation(token, userAgent ? { "User-Agent": userAgent } : {});
    if (response.status >= 500) return { kind: "unavailable" };
    if (response.status !== 200) return { kind: "invalid" };

    const data = (await response.json().catch(() => null)) as { user?: unknown } | null;
    const userId = getUserIdFromUser(data?.user);
    if (userId === null) return { kind: "invalid" };

    return { kind: "user", userId };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Valida o token no barramento (cache de 30s token -> userId; 5s para token inválido). */
async function validateWsToken(token: string, userAgent?: string): Promise<UpgradeAuth> {
  if (!isValidToken(token)) return { kind: "invalid" };

  const now = Date.now();
  const cached = authCache.get(token);
  if (cached && cached.expiresAt > now) return { kind: "user", userId: cached.userId };
  const invalidUntil = invalidTokenCache.get(token);
  if (invalidUntil && invalidUntil > now) return { kind: "invalid" };

  const inflight = inflightValidations.get(token);
  if (inflight) return inflight;

  const promise = requestWsValidation(token, userAgent)
    .then((result) => {
      if (result.kind === "user") {
        boundedSet(
          authCache,
          token,
          { userId: result.userId, expiresAt: Date.now() + AUTH_CACHE_TTL_MS },
          (v) => v.expiresAt <= Date.now()
        );
      } else if (result.kind === "invalid") {
        boundedSet(invalidTokenCache, token, Date.now() + INVALID_TOKEN_TTL_MS, (v) => v <= Date.now());
      }
      return result;
    })
    .finally(() => inflightValidations.delete(token));
  inflightValidations.set(token, promise);
  return promise;
}

/**
 * Autentica o handshake pelo cookie `auth_token`. Sem cookie => anônimo (somente leitura);
 * cookie inválido => invalid. O userId vem do servidor (o `?user_id` da URL é ignorado).
 */
export async function authenticateUpgrade(request: Pick<IncomingMessage, "headers">): Promise<UpgradeAuth> {
  const token = getTokenFromCookie(request.headers?.cookie);
  if (!token) return { kind: "anonymous" };
  const ua = request.headers?.["user-agent"];
  return validateWsToken(token, typeof ua === "string" ? ua : undefined);
}

/**
 * Origin permitida? Com `WS_ALLOWED_ORIGINS` (CSV) definida, só as da lista. Sem a env: em produção
 * aceita apenas Origin same-host (host do Origin == `host`); fora de produção libera.
 * Sem Origin = cliente não-navegador (permitido).
 */
export function isOriginAllowed(origin: string | undefined, host?: string | undefined): boolean {
  if (!origin) return true;
  const list = parseOriginList(process.env.WS_ALLOWED_ORIGINS);
  if (list.length > 0) return list.includes(normalizeOrigin(origin));
  if (process.env.NODE_ENV === "production") return isSameHostOrigin(origin, host);
  return true;
}

function rejectUpgrade(socket: Duplex, status: number, text: string) {
  socket.write(["HTTP/1.1 " + status + " " + text, "Connection: close", "Content-Length: 0", "", ""].join("\r\n"));
  socket.destroy();
}

/** Intervalo do ping de protocolo: mantém o proxy (nginx) aberto e detecta conexões mortas. */
const HEARTBEAT_INTERVAL_MS = 30_000;

function registerSocket(operatorId: string | null, ws: any) {
  if (!operatorId) return;

  const sockets = operatorSockets.get(operatorId) || new Set<any>();
  sockets.add(ws);
  operatorSockets.set(operatorId, sockets);
  ws.operatorId = operatorId;
}

function unregisterSocket(ws: any) {
  const operatorId = ws.operatorId as string | undefined;
  if (!operatorId) return;

  const sockets = operatorSockets.get(operatorId);
  if (!sockets) return;

  sockets.delete(ws);
  if (sockets.size === 0) {
    // A liberação de salas de quem saiu é feita pelo RoomOccupancySweeper,
    // baseada no heartbeat autenticado gravado no banco.
    operatorSockets.delete(operatorId);
  }
}

/**
 * Periodicamente: derruba sockets mortos, reenvia ping e revalida o token dos autenticados
 * (cache de 30s) — token revogado/expirado => terminate().
 */
export function sweepClients() {
  wss?.clients.forEach((client: any) => {
    if (client.isAlive === false) {
      client.terminate();
      return;
    }
    client.isAlive = false;
    client.ping();

    if (client.authToken) {
      void validateWsToken(client.authToken, client.userAgent ?? undefined).then((auth) => {
        if (auth.kind === "invalid") client.terminate();
      });
    }
  });
}

/**
 * `totem_heartbeat`: só de socket autenticado (a menos que `WS_ALLOW_ANON_TOTEM_HEARTBEAT=true`,
 * para totens sem login), com campos whitelisted (type, totem_id, ts) e throttle por socket.
 */
function relayTotemHeartbeat(ws: any, data: any) {
  const allowAnonymous = process.env.WS_ALLOW_ANON_TOTEM_HEARTBEAT === "true";
  if (ws.isAnonymous && !allowAnonymous) return;

  const totemId = Number(data?.totem_id);
  if (!Number.isInteger(totemId) || totemId <= 0 || totemId > 2_147_483_647) return;

  const now = Date.now();
  if (ws.lastTotemHeartbeatAt && now - ws.lastTotemHeartbeatAt < TOTEM_HEARTBEAT_MIN_INTERVAL_MS) return;
  ws.lastTotemHeartbeatAt = now;

  void broadcastUpdate(null, { type: "totem_heartbeat", totem_id: totemId, ts: new Date(now).toISOString() });
}

/**
 * Initializes the WebSocket server for Node.js.
 *
 * @param server HTTP Server instance
 */
export function createWebSocketServer(server: Server) {
  wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });

  server.on("upgrade", async (request, socket, head) => {
    try {
      // Não confia no header Host para montar a URL
      const { pathname } = new URL(request.url || "/", "http://localhost");

      if (pathname !== "/ws" && pathname !== "/websocket") {
        socket.destroy();
        return;
      }

      const hostHeader = (request.headers["x-forwarded-host"] as string | undefined) ?? request.headers.host;
      if (!isOriginAllowed(request.headers.origin, hostHeader)) {
        console.warn(`[WebSocket] Origin não permitida: ${request.headers.origin}`);
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }

      const auth = await authenticateUpgrade(request);
      if (auth.kind === "invalid") {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      if (auth.kind === "unavailable") {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }

      const token = auth.kind === "user" ? getTokenFromCookie(request.headers.cookie) : undefined;
      wss?.handleUpgrade(request, socket, head, (ws) => {
        (ws as any).isAnonymous = auth.kind === "anonymous";
        (ws as any).authUserId = auth.kind === "user" ? String(auth.userId) : null;
        (ws as any).authToken = token ?? null;
        const ua = request.headers["user-agent"];
        (ws as any).userAgent = typeof ua === "string" ? ua : null;
        wss?.emit("connection", ws, request);
      });
    } catch (e) {
      console.error("❌ [WebSocket] Falha no upgrade:", e);
      socket.destroy();
    }
  });

  // Heartbeat: ping de protocolo (respondido automaticamente pelo navegador).
  // Mantém o proxy sem derrubar conexões ociosas, encerra sockets mortos e revalida tokens.
  const heartbeat = setInterval(sweepClients, HEARTBEAT_INTERVAL_MS);
  wss.on("close", () => clearInterval(heartbeat));

  wss.on("connection", (ws) => {
    console.log("🔌 [WebSocket] Cliente conectado");
    registerSocket((ws as any).authUserId ?? null, ws);

    (ws as any).isAlive = true;
    ws.on("pong", () => {
      (ws as any).isAlive = true;
    });

    ws.on("message", (message) => {
      (ws as any).isAlive = true;
      try {
        const data = JSON.parse(message.toString());
        if (data.type === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
        } else if (data.type === "totem_heartbeat") {
          relayTotemHeartbeat(ws, data);
        }
      } catch (e) {
        // Ignorar mensagens inválidas
      }
    });

    // Sem listener, um erro do socket (ex.: payload > maxPayload) derrubaria o processo
    ws.on("error", (err) => {
      console.warn(`[WebSocket] Erro no socket: ${err.message}`);
    });

    ws.on("close", () => {
      unregisterSocket(ws);
      console.log("🔌 [WebSocket] Cliente desconectado");
    });

    // Welcome message
    ws.send(JSON.stringify({ type: "connected", timestamp: new Date().toISOString() }));
  });

  return wss;
}

/**
 * Broadcasts a message to all connected clients.
 * Works for both Node.js (via wss) and Cloudflare Workers (via Durable Objects).
 *
 * @param env Cloudflare Environment (optional)
 * @param message Message object to broadcast
 */
export async function broadcastUpdate(env: any, message: any, targetOperatorId?: string | null) {
  const payload = JSON.stringify(message);
  const sensitive = SENSITIVE_EVENT_TYPES.has(message?.type);
  // Anônimos (e o Durable Object, que não distingue clientes) recebem a versão reduzida, se houver
  const publicMessage = toPublicMessage(message);
  const publicPayload = publicMessage ? JSON.stringify(publicMessage) : payload;

  // 1. Node.js (Local Dev)
  if (wss) {
    wss.clients.forEach((client) => {
      if (client.readyState === 1) { // OPEN
        if (targetOperatorId && (client as any).operatorId !== targetOperatorId) {
          return;
        }
        if (sensitive && (client as any).isAnonymous) {
          return;
        }
        client.send((client as any).isAnonymous ? publicPayload : payload);
      }
    });
  }

  // 2. Cloudflare Worker (Production)
  // Eventos sensíveis nunca vão para o DO (ele não diferencia sockets anônimos)
  if (env && env.WEBSOCKET_DO && !sensitive) {
    try {
      const id = env.WEBSOCKET_DO.idFromName("global");
      const stub = env.WEBSOCKET_DO.get(id);
      await stub.fetch("http://do/broadcast", {
        method: "POST",
        body: publicPayload,
      });
    } catch (error) {
      console.error("❌ [WebSocket Broadcast Error]:", error);
    }
  }
}

/**
 * Checks if a given operator is connected via WebSocket.
 *
 * @param operatorId Operator ID to check
 */
export function isOperatorConnected(operatorId: number): boolean {
  const sockets = operatorSockets.get(String(operatorId));
  return !!(sockets && sockets.size > 0);
}
