import type { EmpresaOperadora } from "@prisma/client";
import { identidadeError } from "../domain/errors.ts";
import type { EmpresaRecord, EmpresaRepository } from "../application/ports.ts";
import { isPrismaCode, uniqueTarget, type Db } from "./prismaDb.ts";

const toRecord = (e: EmpresaOperadora): EmpresaRecord => ({
  id: e.id, nome: e.nome, slug: e.slug, cnpj: e.cnpj, isActive: e.isActive, permissoesTeto: e.permissoesTeto, createdAt: e.createdAt,
});

function conflict(err: unknown): never {
  if (isPrismaCode(err, "P2002")) {
    if (uniqueTarget(err).includes("cnpj")) throw identidadeError.conflict("CNPJ_IN_USE", "Já existe uma empresa com este CNPJ");
    throw identidadeError.conflict("SLUG_IN_USE", "Já existe uma empresa com este identificador");
  }
  throw err;
}

/** Empresas operadoras: gerida só pela plataforma (super-admin). */
export class PrismaEmpresaRepository implements EmpresaRepository {
  constructor(private readonly db: Db) {}

  async findById(id: number): Promise<EmpresaRecord | null> {
    const row = await this.db.empresaOperadora.findUnique({ where: { id } });
    return row ? toRecord(row) : null;
  }

  async findBySlug(slug: string): Promise<EmpresaRecord | null> {
    const row = await this.db.empresaOperadora.findUnique({ where: { slug } });
    return row ? toRecord(row) : null;
  }

  async list(): Promise<EmpresaRecord[]> {
    return (await this.db.empresaOperadora.findMany({ orderBy: [{ nome: "asc" }, { id: "asc" }] })).map(toRecord);
  }

  async create(novo: { nome: string; slug: string; cnpj: string | null; permissoesTeto: readonly string[] }): Promise<EmpresaRecord> {
    try {
      return toRecord(await this.db.empresaOperadora.create({ data: { nome: novo.nome, slug: novo.slug, cnpj: novo.cnpj, permissoesTeto: [...novo.permissoesTeto] } }));
    } catch (err) {
      return conflict(err);
    }
  }

  async update(id: number, patch: { nome?: string; cnpj?: string | null; isActive?: boolean; permissoesTeto?: readonly string[] }): Promise<EmpresaRecord | null> {
    try {
      const result = await this.db.empresaOperadora.updateMany({
        where: { id },
        data: { nome: patch.nome, cnpj: patch.cnpj, isActive: patch.isActive, ...(patch.permissoesTeto ? { permissoesTeto: [...patch.permissoesTeto] } : {}) },
      });
      if (result.count === 0) return null;
    } catch (err) {
      return conflict(err);
    }
    return this.findById(id);
  }
}
