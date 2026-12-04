import { Hono } from "hono";
import { DisplayController } from "../controllers/DisplayController.ts";
import { db } from "../../../../platform/db/prisma.ts";


const display = new Hono();

// display.use(authMiddleware);

// ─── Rota PÚBLICA: lista painéis para seleção no APK (sem auth) ───────────────
// Expõe apenas id e name — sem dados sensíveis.
display.get("/panels", async (c) => {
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

// Get display data for a specific panel or overall
display.get("/:panelId?", DisplayController.getDisplayData);

export default display;
