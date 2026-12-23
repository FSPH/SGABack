/**
 * Telefone corrigido manualmente do doador do Hemovida (hemovida_ajuste_telefone), por empresa. Grava/remove e audita na MESMA
 * transação (fail-closed: sem trilha, sem alteração). A auditoria guarda só o registro do doador: nunca o número (dado pessoal).
 * - UPDATE_DONOR_PHONE: a cada gravação (nova ou troca).
 * - REMOVE_DONOR_PHONE: só quando havia ajuste a remover (como DONOR_PROFILE_ERASE).
 */
import { db } from "../../../platform/db/prisma.ts";
import { deleteAjusteTelefone, upsertAjusteTelefone } from "../infra/hemovida/hemovidaAjustes.ts";
import type { Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";

/** `numero`: já validado e normalizado (só dígitos: DonorPhoneSchema). */
export async function atualizarTelefoneDoador(
  empresaId: number,
  registro: string,
  numero: string,
  actor: Pick<Actor, "userId" | "now">,
): Promise<void> {
  await db().$transaction(async (tx) => {
    await upsertAjusteTelefone(registro, empresaId, numero, tx);
    await audit("UPDATE_DONOR_PHONE", actor.userId, actor.now, [{ details: { registro } }], tx);
  });
}

export async function removerTelefoneDoador(empresaId: number, registro: string, actor: Pick<Actor, "userId" | "now">): Promise<void> {
  await db().$transaction(async (tx) => {
    const removidos = await deleteAjusteTelefone(registro, empresaId, tx);
    if (removidos > 0) await audit("REMOVE_DONOR_PHONE", actor.userId, actor.now, [{ details: { registro } }], tx);
  });
}
