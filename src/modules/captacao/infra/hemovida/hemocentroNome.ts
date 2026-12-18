import { db } from "../../../../platform/db/prisma.ts";
import type { HemocentroNomeReader } from "../../application/hemovidaConvocacaoPorts.ts";

/** Nome do hemocentro na mensagem da convocação = nome da empresa operadora (tenant). */
export const hemocentroNomeReader: HemocentroNomeReader = {
  async nome(empresaId) {
    const empresa = await db().empresaOperadora.findUnique({ where: { id: empresaId }, select: { nome: true } });
    return empresa?.nome ?? "";
  },
};
