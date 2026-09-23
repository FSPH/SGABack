import { WebSocketServer } from "ws";
import { Server } from "http";

let wss: WebSocketServer | null = null;
const operatorSockets = new Map<string, Set<any>>();

/** Intervalo do ping de protocolo: mantém o proxy (nginx) aberto e detecta conexões mortas. */
const HEARTBEAT_INTERVAL_MS = 30_000;

function getOperatorIdFromRequest(request: { url?: string | null; headers?: { host?: string | null } }): string | null {
  try {
    const url = new URL(request.url || "", `http://${request.headers?.host || "localhost"}`);
    return url.searchParams.get("user_id") || url.searchParams.get("operator_id");
  } catch {
    return null;
  }
}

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
 * Initializes the WebSocket server for Node.js.
 * 
 * @param server HTTP Server instance
 */
export function createWebSocketServer(server: Server) {
  wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const { pathname } = new URL(request.url || "", `http://${request.headers.host}`);

    if (pathname === "/ws" || pathname === "/websocket") {
      wss?.handleUpgrade(request, socket, head, (ws) => {
        wss?.emit("connection", ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  // Heartbeat: ping de protocolo (respondido automaticamente pelo navegador).
  // Mantém o proxy sem derrubar conexões ociosas e encerra sockets mortos.
  const heartbeat = setInterval(() => {
    wss?.clients.forEach((client: any) => {
      if (client.isAlive === false) {
        client.terminate();
        return;
      }
      client.isAlive = false;
      client.ping();
    });
  }, HEARTBEAT_INTERVAL_MS);
  wss.on("close", () => clearInterval(heartbeat));

  wss.on("connection", (ws, request) => {
    console.log("🔌 [WebSocket] Cliente conectado");
    const operatorId = getOperatorIdFromRequest(request as any);
    registerSocket(operatorId, ws);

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
          broadcastUpdate(null, data);
        }
      } catch (e) {
        // Ignorar mensagens inválidas
      }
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

  // 1. Node.js (Local Dev)
  if (wss) {
    wss.clients.forEach((client) => {
      if (client.readyState === 1) { // OPEN
        if (targetOperatorId && (client as any).operatorId !== targetOperatorId) {
          return;
        }
        client.send(payload);
      }
    });
  }

  // 2. Cloudflare Worker (Production)
  if (env && env.WEBSOCKET_DO) {
    try {
      const id = env.WEBSOCKET_DO.idFromName("global");
      const stub = env.WEBSOCKET_DO.get(id);
      await stub.fetch("http://do/broadcast", {
        method: "POST",
        body: payload,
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
