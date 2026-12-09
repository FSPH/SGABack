/**
 * Módulo Chamada (senhas, filas, salas, painéis, analytics): o que a composição (app.ts / index.ts) usa.
 * Só src/app.ts e src/index.ts importam este arquivo (ver architecture.test.ts); outros módulos usam ./public.
 */
import type { Server } from "http";
import admin from "./http/routes/admin.ts";
import analytics from "./http/routes/analytics.ts";
import dashboard from "./http/routes/dashboard.ts";
import live from "./http/routes/live.ts";
import display from "./http/routes/display.ts";
import operator from "./http/routes/operator.ts";
import services from "./http/routes/services.ts";
import tickets from "./http/routes/tickets.ts";
import workflows from "./http/routes/workflows.ts";
import { RoomOccupancySweeper } from "./infra/jobs/RoomOccupancySweeper.ts";
import { videosAccess } from "./http/middleware/videosAccess.ts";
import { resolveEmpresaFromWsQuery } from "./http/middleware/publicTenant.ts";
import { createWebSocketServer } from "./infra/realtime/websocket.ts";
import { registerPermissions } from "../../platform/auth/permissionRegistry.ts";
import { CHAMADA_PERMISSION_DEFS } from "./domain/permissions.ts";

/** Catálogo de permissões do módulo (a platform só enxerga o registro). */
registerPermissions("chamada", CHAMADA_PERMISSION_DEFS);

/** Routers Hono; o prefixo e a ORDEM de montagem ficam em app.ts. */
export const routers = { tickets, services, operator, display, workflows, admin, dashboard, analytics, live };

/** Guarda do estático `/videos/*` (namespace por empresa); a montagem do serveStatic fica em app.ts. */
export { videosAccess };

/** Verificações de boot: a Chamada não tem nenhuma (mantido para o contrato uniforme dos módulos). */
export function bootChecks(): void {}

/**
 * Jobs de processo: WebSocket no mesmo servidor HTTP e a varredura de salas de operadores que saíram sem avisar
 * (sem heartbeat). Nenhum precisa ser aguardado no shutdown.
 */
export function startJobs(server: Server): void {
  createWebSocketServer(server, { resolveAnonymousEmpresa: resolveEmpresaFromWsQuery });
  RoomOccupancySweeper.start();
}
