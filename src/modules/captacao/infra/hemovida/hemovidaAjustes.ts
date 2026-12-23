import { db } from "../../../../platform/db/prisma.ts";
import type { AjustesReader } from "../../application/hemovidaDoadoresPorts.ts";
import type { Client } from "../CaptacaoAgenda.ts";

export async function getAjustesTelefone(empresaOperadoraId: number): Promise<Map<string, string>> {
  const rows = await db().hemovidaAjusteTelefone.findMany({ where: { empresaOperadoraId } });
  return new Map(rows.map((r) => [r.registro, r.numero]));
}

/** `client`: transação do caso de uso (gravação + auditoria juntas); padrão db(). */
export async function upsertAjusteTelefone(
  registro: string,
  empresaOperadoraId: number,
  numero: string,
  client: Client = db(),
): Promise<void> {
  await client.hemovidaAjusteTelefone.upsert({
    where: { registro_empresaOperadoraId: { registro, empresaOperadoraId } },
    create: { registro, empresaOperadoraId, numero },
    update: { numero },
  });
}

/** Quantos ajustes foram removidos (0 = o doador não tinha telefone corrigido). */
export async function deleteAjusteTelefone(registro: string, empresaOperadoraId: number, client: Client = db()): Promise<number> {
  const { count } = await client.hemovidaAjusteTelefone.deleteMany({ where: { registro, empresaOperadoraId } });
  return count;
}

export async function getContatos(empresaOperadoraId: number): Promise<Map<string, { contatadoEm: Date; vezes: number }>> {
  const rows = await db().hemovidaContato.findMany({ where: { empresaOperadoraId } });
  return new Map(rows.map((r) => [r.registro, { contatadoEm: r.contatadoEm, vezes: r.vezes }]));
}

export async function upsertContato(registro: string, empresaOperadoraId: number): Promise<void> {
  const existing = await db().hemovidaContato.findUnique({
    where: { registro_empresaOperadoraId: { registro, empresaOperadoraId } },
  });
  if (existing) {
    await db().hemovidaContato.update({
      where: { registro_empresaOperadoraId: { registro, empresaOperadoraId } },
      data: { vezes: existing.vezes + 1, contatadoEm: new Date() },
    });
  } else {
    await db().hemovidaContato.create({ data: { registro, empresaOperadoraId } });
  }
}

export async function deleteContato(registro: string, empresaOperadoraId: number): Promise<void> {
  await db().hemovidaContato.deleteMany({ where: { registro, empresaOperadoraId } });
}

/** Porta de leitura dos ajustes/contatos da empresa (leitura do espelho). */
export const hemovidaAjustesReader: AjustesReader = {
  ajustesTelefone: getAjustesTelefone,
  contatos: getContatos,
};
