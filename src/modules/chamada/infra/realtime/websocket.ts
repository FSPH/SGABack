import { WebSocketServer } from "ws";
import { Server, IncomingMessage } from "http";
import type { Duplex } from "stream";
import { createHash } from "crypto";
import { getAuthProvider, type AuthProvider, type AuthRequest } from "../../../../platform/auth/authPort.ts";
import { checkAccess } from "../../../../platform/billing/accessGate.ts";
import { isSameHostOrigin, normalizeOrigin, parseOriginList } from "../../../../platform/http/origin.ts";
import { currentEmpresaId, hasTenantContext } from "../../../../platform/tenant/tenantContext.ts";

/**
 * Tempo real POR EMPRESA (multi-tenant). Contrato do handshake (`/ws` ou `/websocket`):
 *  - COM cookie de sessão (`auth_token` no modo barramento, `sga_at` no modo local): o handshake é autenticado pela porta AuthProvider e o
 *    socket fica preso à empresa do USUÁRIO (cookie inválido => 401; auth fora => 503; super-admin => 403). Os query params de identificação são ignorados.
 *  - SEM cookie (painel/totem/acompanhamento públicos): a empresa vem de UM identificador na query, resolvido no servidor:
 *    `?panelId=<id>`, `?totemId=<id>`, `?ticketId=<id>`, `?unitId=<id>` ou `?empresa=<slug>`. Vários identificadores devem pertencer à mesma empresa.
 *    Sem identificador => 400; não resolvido/empresa inativa => 404; empresas diferentes => 422. Recebem só o payload reduzido (toPublicMessage).
 *  - Todo evento é entregue SOMENTE aos sockets da empresa em que foi gerado (sem broadcast global; sem empresa no contexto => descartado).
 */
let wss: WebSocketServer | null = null;
/** Chave `${empresaId}:${operatorId}`: o mesmo id de operador em empresas diferentes nunca se mistura. */
const operatorSockets = new Map<string, Set<any>>();
const socketKey = (empresaId: number, operatorId: string) => `${empresaId}:${operatorId}`;

export type AnonymousEmpresaResolution =
  | { kind: "ok"; empresaId: number }
  | { kind: "missing" }
  | { kind: "not_found" }
  | { kind: "mismatch" };
/** Resolve a empresa de um cliente anônimo a partir da query do handshake (injetado pela composição do módulo). */
export type AnonymousEmpresaResolver = (query: URLSearchParams) => Promise<AnonymousEmpresaResolution>;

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

/** Valor em cache de um handshake autenticado: o usuário e a empresa (namespace) a que o token pertence. */
const authCache = new Map<string, { userId: number; empresaId: number; expiresAt: number }>();
/** Cache negativo: evita martelar a fonte de auth com uma credencial inválida repetida. */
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
  | { kind: "user"; userId: number; empresaId: number }
  | { kind: "forbidden" }
  | { kind: "invalid" }
  | { kind: "unavailable" };

/** Limpa o cache de credenciais do handshake (uso em testes). */
export function clearWsAuthCache() {
  authCache.clear();
  invalidTokenCache.clear();
  inflightValidations.clear();
}

type HandshakeHeaders = Pick<IncomingMessage, "headers">;

/** Adapta o handshake ao AuthRequest da porta (GET /ws; sem corpo). */
function toAuthRequest(request: HandshakeHeaders & { url?: string }): AuthRequest {
  return {
    method: "GET",
    // O barramento rejeita '/ws' com 403 (não reconhece paths fora de /api/).
    // Enviamos '/api/ws' para que o barramento valide o token sem checar autorização de path.
    url: "http://localhost/api/ws",
    header: (name) => {
      const v = request.headers?.[name.toLowerCase()];
      return Array.isArray(v) ? v.join(", ") : v;
    },
    bodyText: async () => "",
  };
}

/** Chave do cache: hash (o cookie nunca fica em memória em claro) do cookie + User-Agent (o barramento amarra o token ao UA). */
function credentialKey(req: AuthRequest): string {
  return createHash("sha256").update(`${req.header("cookie") ?? ""}\u0000${req.header("user-agent") ?? ""}`).digest("hex");
}

async function requestWsValidation(provider: AuthProvider, req: AuthRequest): Promise<UpgradeAuth> {
  try {
    const result = await provider.authenticate(req);
    if (result.kind === "unavailable") return { kind: "unavailable" };
    if (result.kind === "unauthenticated") return (result.status ?? 401) >= 500 ? { kind: "unavailable" } : { kind: "invalid" };
    const { userId, empresaId, isSuperAdmin } = result.context;
    // Super-admin (plataforma) não tem tenant nem dado de negócio: sem canal de tempo real.
    if (isSuperAdmin || empresaId === null) return { kind: "forbidden" };
    if (userId === null) return { kind: "invalid" };
    return { kind: "user", userId, empresaId };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Valida a credencial pela porta AuthProvider (cache de 30s credencial -> usuário/empresa; 5s para credencial inválida). */
async function validateWs(provider: AuthProvider, req: AuthRequest): Promise<UpgradeAuth> {
  const key = credentialKey(req);
  const now = Date.now();
  const cached = authCache.get(key);
  if (cached && cached.expiresAt > now) return { kind: "user", userId: cached.userId, empresaId: cached.empresaId };
  const invalidUntil = invalidTokenCache.get(key);
  if (invalidUntil && invalidUntil > now) return { kind: "invalid" };

  const inflight = inflightValidations.get(key);
  if (inflight) return inflight;

  const promise = requestWsValidation(provider, req)
    .then((result) => {
      if (result.kind === "user") {
        boundedSet(
          authCache,
          key,
          { userId: result.userId, empresaId: result.empresaId, expiresAt: Date.now() + AUTH_CACHE_TTL_MS },
          (v) => v.expiresAt <= Date.now()
        );
      } else if (result.kind === "invalid") {
        boundedSet(invalidTokenCache, key, Date.now() + INVALID_TOKEN_TTL_MS, (v) => v <= Date.now());
      }
      return result;
    })
    .finally(() => inflightValidations.delete(key));
  inflightValidations.set(key, promise);
  return promise;
}

/**
 * Autentica o handshake pelo AuthProvider do modo ativo. Sem credencial (cookie do modo) => anônimo (somente leitura; a empresa vem
 * da query, ver o contrato acima); credencial inválida => invalid. O usuário/empresa vêm do servidor (`?user_id` da URL é ignorado).
 */
export async function authenticateUpgrade(request: HandshakeHeaders & { url?: string }): Promise<UpgradeAuth> {
  let provider: AuthProvider;
  try {
    provider = getAuthProvider();
  } catch {
    return { kind: "unavailable" };
  }
  const req = toAuthRequest(request);
  if (!provider.hasCredentials?.(req)) return { kind: "anonymous" };
  return validateWs(provider, req);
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

function registerSocket(empresaId: number, operatorId: string | null, ws: any) {
  if (!operatorId) return;

  const key = socketKey(empresaId, operatorId);
  const sockets = operatorSockets.get(key) || new Set<any>();
  sockets.add(ws);
  operatorSockets.set(key, sockets);
  ws.operatorId = operatorId;
}

function unregisterSocket(ws: any) {
  const operatorId = ws.operatorId as string | undefined;
  if (!operatorId || typeof ws.empresaId !== "number") return;

  const key = socketKey(ws.empresaId, operatorId);
  const sockets = operatorSockets.get(key);
  if (!sockets) return;

  sockets.delete(ws);
  if (sockets.size === 0) {
    // A liberação de salas de quem saiu é feita pelo RoomOccupancySweeper,
    // baseada no heartbeat autenticado gravado no banco.
    operatorSockets.delete(key);
  }
}

/**
 * Periodicamente: derruba sockets mortos, reenvia ping e revalida a credencial dos autenticados pela porta AuthProvider
 * (cache de 30s) — sessão revogada/expirada, usuário ou empresa desativados => terminate() (em até ~1 min).
 */
export function sweepClients() {
  wss?.clients.forEach((client: any) => {
    if (client.isAlive === false) {
      client.terminate();
      return;
    }
    client.isAlive = false;
    client.ping();

    if (client.authRequest) {
      let provider: AuthProvider;
      try {
        provider = getAuthProvider();
      } catch {
        return;
      }
      void validateWs(provider, client.authRequest).then((auth) => {
        // Trocou de empresa/usuário sob o mesmo cookie não deveria ocorrer; se ocorrer, derruba.
        const changed = auth.kind === "user" && (auth.empresaId !== client.empresaId || String(auth.userId) !== client.authUserId);
        if (auth.kind === "invalid" || auth.kind === "forbidden" || changed) client.terminate();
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

  void broadcastUpdate(null, { type: "totem_heartbeat", totem_id: totemId, ts: new Date(now).toISOString() }, null, ws.empresaId);
}

export interface WebSocketServerOptions {
  /** Resolve a empresa de clientes ANÔNIMOS (painel/totem) pela query. Ausente => anônimos são recusados (fail-closed). */
  resolveAnonymousEmpresa?: AnonymousEmpresaResolver;
}

const ANON_REJECTIONS = {
  missing: [400, "Bad Request"],
  not_found: [404, "Not Found"],
  mismatch: [422, "Unprocessable Entity"],
} as const;

/**
 * Initializes the WebSocket server for Node.js.
 *
 * @param server HTTP Server instance
 */
export function createWebSocketServer(server: Server, options: WebSocketServerOptions = {}) {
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
      if (auth.kind === "forbidden") {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      if (auth.kind === "unavailable") {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }

      let empresaId: number;
      if (auth.kind === "user") {
        empresaId = auth.empresaId;
      } else {
        // Anônimo: a empresa vem do recurso identificado na query. Sem resolver => fail-closed.
        const resolved: AnonymousEmpresaResolution = options.resolveAnonymousEmpresa
          ? await options.resolveAnonymousEmpresa(new URL(request.url || "/", "http://localhost").searchParams)
          : { kind: "missing" };
        if (resolved.kind !== "ok") {
          const [status, text] = ANON_REJECTIONS[resolved.kind];
          rejectUpgrade(socket, status, text);
          return;
        }
        empresaId = resolved.empresaId;
      }

      // Gate de cobrança: cliente anônimo (painel/totem) = superfície `publico`; usuário logado = `operacao`. Bloqueada => 402 (fail-open em erro).
      const access = await checkAccess(empresaId, auth.kind === "user" ? "operacao" : "publico");
      if (!access.allowed) {
        rejectUpgrade(socket, 402, "Payment Required");
        return;
      }

      const authRequest = auth.kind === "user" ? toAuthRequest(request) : null;
      wss?.handleUpgrade(request, socket, head, (ws) => {
        (ws as any).isAnonymous = auth.kind === "anonymous";
        (ws as any).empresaId = empresaId;
        (ws as any).authUserId = auth.kind === "user" ? String(auth.userId) : null;
        (ws as any).authRequest = authRequest;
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
    registerSocket((ws as any).empresaId, (ws as any).authUserId ?? null, ws);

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
 * Envia a mensagem aos clientes da EMPRESA do contexto de tenant (ou da `empresaId` explícita, p.ex. o heartbeat do totem).
 * Sem empresa => descartada (fail-closed): nunca há broadcast global.
 * Works for both Node.js (via wss) and Cloudflare Workers (via Durable Objects, uma instância por empresa).
 *
 * @param env Cloudflare Environment (optional)
 * @param message Message object to broadcast
 * @param targetOperatorId só o(s) socket(s) deste operador (dentro da empresa)
 * @param empresaId empresa explícita; padrão: a do contexto de tenant atual
 */
export async function broadcastUpdate(env: any, message: any, targetOperatorId?: string | null, empresaId?: number) {
  let empresa: number;
  try {
    empresa = empresaId ?? currentEmpresaId();
  } catch {
    console.error(`[WebSocket] broadcast "${message?.type}" descartado: sem empresa no contexto`);
    return;
  }
  const payload = JSON.stringify(message);
  const sensitive = SENSITIVE_EVENT_TYPES.has(message?.type);
  // Anônimos (e o Durable Object, que não distingue clientes) recebem a versão reduzida, se houver
  const publicMessage = toPublicMessage(message);
  const publicPayload = publicMessage ? JSON.stringify(publicMessage) : payload;

  // 1. Node.js (Local Dev)
  if (wss) {
    wss.clients.forEach((client) => {
      if (client.readyState === 1) { // OPEN
        if ((client as any).empresaId !== empresa) return;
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
      const id = env.WEBSOCKET_DO.idFromName(`empresa-${empresa}`);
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
 * Checks if a given operator of the CURRENT empresa is connected via WebSocket (sem contexto de tenant => false).
 *
 * @param operatorId Operator ID to check
 */
export function isOperatorConnected(operatorId: number): boolean {
  if (!hasTenantContext()) return false;
  const sockets = operatorSockets.get(socketKey(currentEmpresaId(), String(operatorId)));
  return !!(sockets && sockets.size > 0);
}
