import type { Repos, UnitOfWork } from "../application/ports.ts";
import { PrismaAuditRepository } from "./PrismaAuditRepository.ts";
import { PrismaContaRepository } from "./PrismaContaRepository.ts";
import { PrismaFatosRepository } from "./PrismaFatosRepository.ts";
import { PrismaHistoricoRepository } from "./PrismaHistoricoRepository.ts";
import { PrismaCatalogoRepository } from "./PrismaCatalogoRepository.ts";
import { PrismaReguaRepository } from "./PrismaReguaRepository.ts";
import { rootDb, type Db } from "./prismaDb.ts";

function createRepos(db: Db): Repos {
  return {
    catalogo: new PrismaCatalogoRepository(db), regua: new PrismaReguaRepository(db),
    auditoria: new PrismaAuditRepository(db),
    contas: new PrismaContaRepository(db), fatos: new PrismaFatosRepository(db), historico: new PrismaHistoricoRepository(db),
  };
}

/** `repos` usa o client direto; `run` abre uma transação interativa (todos os repositórios compartilham o mesmo tx). */
export class PrismaUnitOfWork implements UnitOfWork {
  get repos(): Repos {
    return createRepos(rootDb());
  }

  run<T>(fn: (repos: Repos) => Promise<T>): Promise<T> {
    return rootDb().$transaction((tx) => fn(createRepos(tx)));
  }
}
