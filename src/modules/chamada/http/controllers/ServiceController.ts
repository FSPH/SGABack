import { Context } from "hono";
import { ServiceModel } from "../../infra/Service.ts";

export class ServiceController {
  static async listAll(c: Context) {
    const services = await ServiceModel.findAll();
    return c.json(services.map(s => ({
      ...s,
      is_active: s.isActive ? 1 : 0,
      unit_id: s.unitId,
      sla_minutes: s.slaMinutes,
      priority_criteria: s.priorityCriteria,
      allow_normal: s.allowNormal
    })));
  }
}
