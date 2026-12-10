/**
 * Cria o super-admin da plataforma (idempotente). E-mail e senha SÓ por variável de ambiente (nunca fixos, nunca em argumento de linha
 * de comando): AUTH_SEED_SUPERADMIN_EMAIL e AUTH_SEED_SUPERADMIN_PASSWORD (>= 10 caracteres). A senha nasce com troca obrigatória.
 * Já existindo o e-mail, nada muda; para redefinir a senha: AUTH_SEED_SUPERADMIN_RESET=true.
 * Super-admin BLOQUEADO por tentativas (sem outro super-admin para desbloquear): AUTH_SEED_SUPERADMIN_UNLOCK=true com só o e-mail
 * (a senha não é lida nem alterada); fica `user.unlocked` (origem "cli") na trilha da plataforma (GET /api/platform/auditoria).
 * Uso: npm run auth:seed-superadmin   (produção: npm run auth:seed-superadmin:prod)
 */
import dotenv from "dotenv";
import { dbUnscoped } from "../src/platform/db/prisma.ts";
import { SuperAdminSeedService } from "../src/modules/identidade/application/SuperAdminSeedService.ts";
import { IdentidadeError } from "../src/modules/identidade/domain/errors.ts";
import { Argon2PasswordHasher } from "../src/modules/identidade/infra/Argon2PasswordHasher.ts";
import { PrismaUnitOfWork } from "../src/modules/identidade/infra/PrismaUnitOfWork.ts";

dotenv.config();

let code = 0;
try {
  const service = new SuperAdminSeedService(new PrismaUnitOfWork(), new Argon2PasswordHasher(), { now: () => new Date() });
  const outcome = process.env.AUTH_SEED_SUPERADMIN_UNLOCK === "true"
    ? await service.desbloquear(process.env.AUTH_SEED_SUPERADMIN_EMAIL)
    : await service.seed({
        email: process.env.AUTH_SEED_SUPERADMIN_EMAIL,
        password: process.env.AUTH_SEED_SUPERADMIN_PASSWORD,
        resetPassword: process.env.AUTH_SEED_SUPERADMIN_RESET === "true",
      });
  process.stdout.write(`Super-admin: ${outcome}\n`);
} catch (err) {
  code = 1;
  if (err instanceof IdentidadeError) process.stderr.write(`Recusado (${err.code}): ${err.message}\n`);
  else process.stderr.write(`Falha inesperada: ${err instanceof Error ? err.name : "erro"}\n`);
}
await dbUnscoped().$disconnect().catch(() => undefined);
process.exit(code);
