import { Prisma } from "@prisma/client";
import { db } from "../../../platform/db/prisma.ts";
import { prismaCode } from "../../../platform/db/prismaErrors.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "./CaptacaoAgenda.ts";
import type { WhatsappConfig, WhatsappConfigInput, WhatsappRecipientInput, WhatsappSource } from "../domain/notificacaoWhatsapp.ts";

/** Configuração (1 linha por empresa) e destinatários dos avisos internos por WhatsApp. Tudo escopado pela empresa do contexto. */
const toConfig = (row: Prisma.CaptacaoNotificacaoWhatsappConfigGetPayload<object>): WhatsappConfig => ({
  enabled: row.enabled, delayMinMs: row.delayMinMs, delayMaxMs: row.delayMaxMs, batchSize: row.batchSize, maxPerHour: row.maxPerHour,
  windowStart: row.windowStart, windowEnd: row.windowEnd, timezone: row.timezone, body: row.body,
  updatedAt: row.updatedAt.toISOString(),
});

export class CaptacaoNotificacaoWhatsappConfigModel {
  /** Só leitura (não cria): null = a empresa nunca configurou (equivale a desabilitado). Usado pelo notifier e pelo worker. */
  static async find(): Promise<WhatsappConfig | null> {
    const row = await db().captacaoNotificacaoWhatsappConfig.findUnique({ where: { empresaOperadoraId: currentEmpresaId() } });
    return row ? toConfig(row) : null;
  }

  /** Lê a configuração da empresa (cria com os padrões do banco no 1º acesso). Chamar antes de abrir transação (P2002 aborta a tx). */
  static async get(client: Client = db()): Promise<WhatsappConfig> {
    const empresaOperadoraId = currentEmpresaId();
    const upsert = () => client.captacaoNotificacaoWhatsappConfig.upsert({ where: { empresaOperadoraId }, create: { empresaOperadoraId }, update: {} });
    const row = await upsert().catch((err) => {
      if (prismaCode(err) === "P2002") return upsert();
      throw err;
    });
    return toConfig(row);
  }

  static async save(input: WhatsappConfigInput, userId: number | null, now: Date, client: Client = db()): Promise<void> {
    const empresaOperadoraId = currentEmpresaId();
    await client.captacaoNotificacaoWhatsappConfig.upsert({
      where: { empresaOperadoraId },
      create: { empresaOperadoraId, ...input, updatedAt: now, updatedBy: userId },
      update: { ...input, updatedAt: now, updatedBy: userId },
    });
  }
}

export class CaptacaoNotificacaoWhatsappDestinatarioModel {
  /** Insere os destinatários já normalizados; os telefones que já existem na empresa são ignorados. Devolve quantos foram criados. */
  static async addMany(recipients: WhatsappRecipientInput[], source: WhatsappSource, userId: number | null, client: Client = db()): Promise<number> {
    if (recipients.length === 0) return 0;
    const empresaOperadoraId = currentEmpresaId();
    const { count } = await client.captacaoNotificacaoWhatsappDestinatario.createMany({
      data: recipients.map(({ telefone, nome }) => ({ empresaOperadoraId, telefone, nome, source, createdBy: userId })),
      skipDuplicates: true,
    });
    return count;
  }

  /** Subconjunto de `telefones` que já está cadastrado (prévia do CSV). */
  static async existing(telefones: string[]): Promise<Set<string>> {
    if (telefones.length === 0) return new Set();
    const rows = await db().captacaoNotificacaoWhatsappDestinatario.findMany({ where: { telefone: { in: telefones } }, select: { telefone: true } });
    return new Set(rows.map((r) => r.telefone));
  }

  static async list(page: number, pageSize: number) {
    const [total, items] = await Promise.all([
      db().captacaoNotificacaoWhatsappDestinatario.count(),
      db().captacaoNotificacaoWhatsappDestinatario.findMany({
        orderBy: [{ telefone: "asc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: { id: true, telefone: true, nome: true, source: true, optOut: true, createdAt: true },
      }),
    ]);
    return { total, items };
  }

  static async remove(id: number): Promise<boolean> {
    const { count } = await db().captacaoNotificacaoWhatsappDestinatario.deleteMany({ where: { id } });
    return count > 0;
  }

  /** Atualiza opt-out e/ou nome (campos ausentes não mudam). Devolve o estado final ou null se o destinatário não existe. */
  static async update(id: number, data: { optOut?: boolean; nome?: string | null }): Promise<{ optOut: boolean; nome: string | null } | null> {
    const { count } = await db().captacaoNotificacaoWhatsappDestinatario.updateMany({ where: { id }, data });
    if (count === 0) return null;
    return db().captacaoNotificacaoWhatsappDestinatario.findFirst({ where: { id }, select: { optOut: true, nome: true } });
  }

  /** Nome cadastrado para o telefone (já normalizado), ou null. */
  static async nomeDe(telefone: string): Promise<string | null> {
    const row = await db().captacaoNotificacaoWhatsappDestinatario.findFirst({ where: { telefone }, select: { nome: true } });
    return row?.nome ?? null;
  }

  /** Quem recebe o aviso (sem optOut), com o nome para a saudação. Teto de segurança: 5000. */
  static async activeRecipients(): Promise<WhatsappRecipientInput[]> {
    const rows = await db().captacaoNotificacaoWhatsappDestinatario.findMany({
      where: { optOut: false },
      orderBy: { id: "asc" },
      take: 5000,
      select: { telefone: true, nome: true },
    });
    return rows.map((r) => ({ telefone: r.telefone, nome: r.nome }));
  }
}
