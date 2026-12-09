import { Hono } from "hono";
import { DisplayController } from "../controllers/DisplayController.ts";
import { db } from "../../../../platform/db/prisma.ts";
import { identifyPanelParam, tenantFromEmpresaSlug, tenantFromResources } from "../middleware/publicTenant.ts";

const display = new Hono();

// Rotas PÚBLICAS (painel/APK, sem login): a empresa vem do recurso (painel) ou do slug da empresa; ver publicTenant.ts.

// ─── Lista painéis ativos de UMA empresa para seleção no APK (?empresa=<slug>) ────────────────────────────
// Expõe apenas id, name e media_type — sem dados sensíveis.
display.get("/panels", tenantFromEmpresaSlug, async (c) => {
  try {
    const panels = await db().displaySettings.findMany({
      where: { isActive: true },
      select: { id: true, name: true, mediaType: true },
      orderBy: { createdAt: "desc" },
    });
    return c.json(
      panels.map((p) => ({ id: p.id, name: p.name, media_type: p.mediaType }))
    );
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Get display data for a specific panel (o id do painel resolve a empresa)
display.get("/:panelId?", tenantFromResources(identifyPanelParam), DisplayController.getDisplayData);

export default display;
