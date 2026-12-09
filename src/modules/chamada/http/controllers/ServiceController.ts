import { Context } from "hono";
import { ServiceModel } from "../../infra/Service.ts";
import { toPublicServiceDto } from "../publicDto.ts";

export class ServiceController {
  /** Rota com ramo público (totem): responde o DTO reduzido, sem empresaOperadoraId/SLA/timestamps. */
  static async listAll(c: Context) {
    const services = await ServiceModel.findAll();
    return c.json(services.map(toPublicServiceDto));
  }
}
