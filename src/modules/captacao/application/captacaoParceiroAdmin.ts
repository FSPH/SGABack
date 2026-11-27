/**
 * Regras de negócio dos Parceiros da Captação (só gestão). O parceiro é um cadastro INTERNO e reutilizável (logo, CNPJ,
 * coordenador e endereço); a campanha aponta para ele por `partnerId` (FK RESTRICT) e ele NUNCA aparece na rota pública.
 *
 * - Authz em duas camadas: o guard por nível da rota e `assertManagement` aqui (o atendimento nunca chega).
 * - Unicidade: o nome pela chave normalizada (`nameKey`, shared/captacaoParceiro.ts) e o CNPJ (só dígitos). O 409
 *   PARTNER_CONFLICT devolve o parceiro que já existe (`existing`) para o front reutilizá-lo; o UNIQUE do banco é a rede.
 * - Excluir: sem campanhas apaga de verdade; com campanhas só INATIVA (o vínculo das campanhas é preservado e a campanha
 *   segue mostrando o parceiro). Inativo não pode ser vinculado a campanha nova (captacaoCampanhaAdmin).
 * - Auditoria (só ids, mesma transação, fail-closed): CREATE/UPDATE/SET_ACTIVE/DELETE_PARTNER. `UPDATE_PARTNER` registra só os
 *   NOMES dos campos enviados; nunca e-mail, telefone, CNPJ ou nome do coordenador.
 */
import type { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { CaptacaoParceiroModel, type PartnerRow } from "../infra/CaptacaoParceiro.ts";
import {
  PartnerInputSchema,
  PartnerListQuerySchema,
  PartnerUpdateSchema,
  normalizePartnerName,
  type PartnerDeleteResponse,
  type PartnerDto,
  type PartnerListResponse,
} from "../domain/captacaoParceiro.ts";
import { assertManagement, type Actor } from "./captacaoAgendaAdmin.ts";
import { audit } from "./captacaoAudit.ts";
import { CaptacaoError, notFound, parseOrThrow, prismaCode } from "./captacaoErrors.ts";

const PARTNER_NOT_FOUND = "Parceiro não encontrado";

export function toPartnerDto(p: PartnerRow): PartnerDto {
  return {
    id: p.id,
    name: p.name,
    logoUrl: p.logoUrl,
    cnpj: p.cnpj,
    coordinatorName: p.coordinatorName,
    coordinatorEmail: p.coordinatorEmail,
    coordinatorPhone: p.coordinatorPhone,
    addressLine: p.addressLine,
    addressNumber: p.addressNumber,
    addressComplement: p.addressComplement,
    district: p.district,
    city: p.city,
    state: p.state,
    zip: p.zip,
    active: p.active,
    campaignCount: p._count?.campanhas ?? 0,
    createdBy: p.createdBy,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

const PARTNER_CONFLICT = (fields: Record<string, string>, existing: PartnerRow) =>
  new CaptacaoError(409, "PARTNER_CONFLICT", "Já existe um parceiro com este nome ou CNPJ", fields, { existing: toPartnerDto(existing) });

/** 409 por campo se o nome (chave normalizada) ou o CNPJ já pertencem a OUTRO parceiro. */
async function assertUnique(tx: Prisma.TransactionClient, nameKey: string | undefined, cnpj: string | null | undefined, exceptId: number | null) {
  const byName = nameKey ? await CaptacaoParceiroModel.findByNameKey(nameKey, tx) : null;
  const byCnpj = cnpj ? await CaptacaoParceiroModel.findByCnpj(cnpj, tx) : null;
  const fields: Record<string, string> = {};
  if (byName && byName.id !== exceptId) fields.name = "Já existe um parceiro com este nome";
  if (byCnpj && byCnpj.id !== exceptId) fields.cnpj = "CNPJ já cadastrado";
  const existing = fields.name ? byName : byCnpj;
  if (existing && Object.keys(fields).length) throw PARTNER_CONFLICT(fields, existing);
}

/** Corrida pega pelo UNIQUE: o alvo (nome ou CNPJ) sai do erro quando o driver o informa; o existente é relido. */
async function mapUnique(err: unknown, nameKey: string | undefined, cnpj: string | null | undefined): Promise<never> {
  if (prismaCode(err) !== "P2002") throw err;
  const text = `${(err as Error)?.message ?? ""} ${JSON.stringify((err as { meta?: unknown })?.meta ?? {})}`;
  const onCnpj = /cnpj/i.test(text) && !/name_key|nameKey/.test(text);
  const existing = onCnpj ? (cnpj ? await CaptacaoParceiroModel.findByCnpj(cnpj) : null) : nameKey ? await CaptacaoParceiroModel.findByNameKey(nameKey) : null;
  if (!existing) throw err;
  throw PARTNER_CONFLICT(onCnpj ? { cnpj: "CNPJ já cadastrado" } : { name: "Já existe um parceiro com este nome" }, existing);
}

async function requirePartner(id: number, tx?: Prisma.TransactionClient): Promise<PartnerRow> {
  const partner = await CaptacaoParceiroModel.findById(id, tx);
  if (!partner) throw notFound(PARTNER_NOT_FOUND);
  return partner;
}

// ─── Casos de uso ───────────────────────────────────────────────────────────

export async function listPartners(query: unknown, actor: Actor): Promise<PartnerListResponse> {
  assertManagement(actor);
  const q = parseOrThrow(PartnerListQuerySchema, query);
  const { items, total } = await CaptacaoParceiroModel.list(q);
  return { items: items.map(toPartnerDto), total, page: q.page, limit: q.limit };
}

export async function createPartner(body: unknown, actor: Actor): Promise<PartnerDto> {
  assertManagement(actor);
  const input = parseOrThrow(PartnerInputSchema, body);
  const nameKey = normalizePartnerName(input.name);
  try {
    const created = await db().$transaction(async (tx) => {
      await assertUnique(tx, nameKey, input.cnpj, null);
      const row = await CaptacaoParceiroModel.create({ ...input, nameKey, createdBy: actor.userId } as Prisma.CaptacaoParceiroUncheckedCreateInput, tx);
      await audit("CREATE_PARTNER", actor.userId, actor.now, [{ details: { partnerId: row.id } }], tx);
      return row;
    });
    return toPartnerDto(created);
  } catch (err) {
    return mapUnique(err, nameKey, input.cnpj);
  }
}

/** Atualização parcial. `active` troca a situação (audita SET_PARTNER_ACTIVE); os demais campos auditam UPDATE_PARTNER (só nomes). */
export async function updatePartner(id: number, body: unknown, actor: Actor): Promise<PartnerDto> {
  assertManagement(actor);
  const { active, ...fields } = parseOrThrow(PartnerUpdateSchema, body);
  await requirePartner(id);
  const nameKey = fields.name !== undefined ? normalizePartnerName(fields.name) : undefined;
  try {
    const saved = await db().$transaction(async (tx) => {
      const current = await requirePartner(id, tx);
      const fieldNames = Object.keys(fields).sort();
      const activeChanged = active !== undefined && active !== current.active;
      if (!fieldNames.length && !activeChanged) return current;
      await assertUnique(
        tx,
        nameKey !== undefined && nameKey !== current.nameKey ? nameKey : undefined,
        fields.cnpj !== undefined && fields.cnpj !== current.cnpj ? fields.cnpj : undefined,
        id,
      );
      const row = await CaptacaoParceiroModel.update(
        id,
        { ...fields, ...(nameKey !== undefined ? { nameKey } : {}), ...(activeChanged ? { active } : {}) },
        tx,
      );
      if (fieldNames.length) await audit("UPDATE_PARTNER", actor.userId, actor.now, [{ details: { partnerId: id, fields: fieldNames } }], tx);
      if (activeChanged) await audit("SET_PARTNER_ACTIVE", actor.userId, actor.now, [{ details: { partnerId: id, active } }], tx);
      return row;
    });
    return toPartnerDto(saved);
  } catch (err) {
    if (prismaCode(err) === "P2025") throw notFound(PARTNER_NOT_FOUND);
    return mapUnique(err, nameKey, fields.cnpj);
  }
}

/** Inativa (se ainda ativo, com auditoria) e devolve quantas campanhas apontam para o parceiro. */
async function deactivateInTx(tx: Prisma.TransactionClient, id: number, actor: Actor): Promise<number> {
  const row = await requirePartner(id, tx);
  if (row.active) {
    await CaptacaoParceiroModel.update(id, { active: false }, tx);
    await audit("SET_PARTNER_ACTIVE", actor.userId, actor.now, [{ details: { partnerId: id, active: false } }], tx);
  }
  return CaptacaoParceiroModel.countCampaigns(id, tx);
}

/**
 * Sem campanhas: apaga fisicamente (DELETED). Com campanhas: só inativa (DEACTIVATED), preservando o vínculo. Se uma campanha
 * passa a apontar para o parceiro entre a contagem e o DELETE, a FK RESTRICT (P2003) cai no mesmo caminho de inativação.
 */
export async function deletePartner(id: number, actor: Actor): Promise<PartnerDeleteResponse> {
  assertManagement(actor);
  await requirePartner(id);
  const deactivate = async (): Promise<PartnerDeleteResponse> => ({
    success: true,
    action: "DEACTIVATED",
    campaignCount: await db().$transaction((tx) => deactivateInTx(tx, id, actor)),
  });
  try {
    return await db().$transaction(async (tx): Promise<PartnerDeleteResponse> => {
      const campaignCount = await CaptacaoParceiroModel.countCampaigns(id, tx);
      if (campaignCount > 0) {
        await deactivateInTx(tx, id, actor);
        return { success: true, action: "DEACTIVATED", campaignCount };
      }
      await CaptacaoParceiroModel.delete(id, tx);
      await audit("DELETE_PARTNER", actor.userId, actor.now, [{ details: { partnerId: id } }], tx);
      return { success: true, action: "DELETED", campaignCount: 0 };
    });
  } catch (err) {
    if (prismaCode(err) === "P2003") return deactivate();
    if (prismaCode(err) === "P2025") throw notFound(PARTNER_NOT_FOUND);
    throw err;
  }
}
