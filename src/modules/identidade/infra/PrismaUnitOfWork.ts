import type { Repos, UnitOfWork } from "../application/ports.ts";
import { PrismaAuditRepository } from "./PrismaAuditRepository.ts";
import { PrismaEmpresaRepository } from "./PrismaEmpresaRepository.ts";
import { PrismaPermissionTableRepository } from "./PrismaPermissionTableRepository.ts";
import { PrismaRoleRepository } from "./PrismaRoleRepository.ts";
import { PrismaSessionRepository } from "./PrismaSessionRepository.ts";
import { PrismaUsuarioRepository } from "./PrismaUsuarioRepository.ts";
import { rootDb, type Db } from "./prismaDb.ts";

function createRepos(db: Db): Repos {
  return {
    usuarios: new PrismaUsuarioRepository(db),
    roles: new PrismaRoleRepository(db),
    empresas: new PrismaEmpresaRepository(db),
    sessoes: new PrismaSessionRepository(db),
    auditoria: new PrismaAuditRepository(db),
    permissoes: new PrismaPermissionTableRepository(db),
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
