import type { RefreshTokenRecord, SessionRepository } from "../application/ports.ts";
import type { Db } from "./prismaDb.ts";

const toRecord = (r: { id: number; userId: number; familyId: string; expiresAt: Date; revokedAt: Date | null; replacedById: number | null }): RefreshTokenRecord => ({
  id: r.id, userId: r.userId, familyId: r.familyId, expiresAt: r.expiresAt, revokedAt: r.revokedAt, replacedById: r.replacedById,
});

/** Refresh tokens: só o hash SHA-256 é guardado (nunca o token). */
export class PrismaSessionRepository implements SessionRepository {
  constructor(private readonly db: Db) {}

  async create(data: { userId: number; tokenHash: string; familyId: string; expiresAt: Date; ipHash: string | null; userAgent: string | null }): Promise<RefreshTokenRecord> {
    return toRecord(await this.db.refreshToken.create({ data }));
  }

  async findByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    const row = await this.db.refreshToken.findUnique({ where: { tokenHash } });
    return row ? toRecord(row) : null;
  }

  async findById(id: number): Promise<RefreshTokenRecord | null> {
    const row = await this.db.refreshToken.findUnique({ where: { id } });
    return row ? toRecord(row) : null;
  }

  async claim(id: number, now: Date): Promise<boolean> {
    const result = await this.db.refreshToken.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: now, lastUsedAt: now } });
    return result.count === 1;
  }

  async linkReplacement(id: number, replacedById: number): Promise<void> {
    await this.db.refreshToken.update({ where: { id }, data: { replacedById } });
  }

  async revokeFamily(familyId: string, now: Date): Promise<void> {
    await this.db.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: now } });
  }

  async revokeAllForUser(userId: number, now: Date): Promise<void> {
    await this.db.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  }

  async revokeAllForEmpresa(empresaId: number, now: Date): Promise<void> {
    await this.db.refreshToken.updateMany({ where: { revokedAt: null, user: { empresaOperadoraId: empresaId } }, data: { revokedAt: now } });
  }

  async isFamilyActive(familyId: string, now: Date): Promise<boolean> {
    const n = await this.db.refreshToken.count({ where: { familyId, revokedAt: null, expiresAt: { gt: now } } });
    return n > 0;
  }
}
