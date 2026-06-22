import { WebSocketServer } from "ws";
import { Server } from "http";

let wss: WebSocketServer | null = null;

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

  wss.on("connection", (ws) => {
    console.log("🔌 [WebSocket] Cliente conectado");
    
    ws.on("message", (message) => {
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

    ws.on("close", () => console.log("🔌 [WebSocket] Cliente desconectado"));
    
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
export async function broadcastUpdate(env: any, message: any) {
  const payload = JSON.stringify(message);

  // 1. Node.js (Local Dev)
  if (wss) {
    wss.clients.forEach((client) => {
      if (client.readyState === 1) { // OPEN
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
