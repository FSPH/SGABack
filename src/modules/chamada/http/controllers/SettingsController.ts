import type { Context } from "hono";
import { SettingsService, SettingsValidationError } from "../../application/SettingsService.ts";
import { RoomModel } from "../../infra/Room.ts";
import { RoomEvents } from "../../application/RoomEvents.ts";
import { broadcastUpdate } from "../../infra/realtime/websocket.ts";
import { getOperatorId } from "../../../../platform/auth/operatorId.ts";

export class SettingsController {
  static async get(c: Context) {
    return c.json(await SettingsService.getAll());
  }

  /** Atualização parcial. 400 `{error, fields}` quando inválido. */
  static async update(c: Context) {
    const body = await c.req.json().catch(() => null);

    try {
      const { settings, defaultMaxChanged } = await SettingsService.update(body, getOperatorId(c));

      await broadcastUpdate(null, { type: "settings_updated", ts: new Date().toISOString(), settings });

      if (defaultMaxChanged) {
        // O padrão global só afeta as salas sem override
        const rooms = await RoomModel.findUsingDefaultMax();
        for (const room of rooms) await RoomEvents.roomState(room.id);
        await RoomEvents.roomsUpdated();
      }
      return c.json(settings);
    } catch (e) {
      if (e instanceof SettingsValidationError) {
        return c.json({ error: e.message, fields: e.fields }, 400);
      }
      throw e;
    }
  }
}
