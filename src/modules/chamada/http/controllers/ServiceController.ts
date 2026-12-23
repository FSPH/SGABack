import { Context } from "hono";
import { ServiceModel } from "../../infra/Service.ts";
import { toPublicServiceDto } from "../publicDto.ts";
import { isTotemServicesQuery } from "../middleware/publicTenant.ts";

export class ServiceController {
  /**
   * Rota com ramo público (totem): responde o DTO reduzido, sem empresaOperadoraId/SLA/timestamps. No escopo do totem
   * (?totem_id= ou ?unit_id=) só saem serviços em que a senha pode ser emitida (sala ativa); sem esses parâmetros
   * (telas de gestão, ex.: fluxos) a lista é completa.
   */
  static async listAll(c: Context) {
    const services = await ServiceModel.findAll();
    if (!isTotemServicesQuery(c)) return c.json(services.map(toPublicServiceDto));
    const issuable = await ServiceModel.issuableIds(services.map((s) => s.id));
    return c.json(services.filter((s) => issuable.has(s.id)).map(toPublicServiceDto));
  }
}
