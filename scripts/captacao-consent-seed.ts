/**
 * Seed único do consentimento global da Captação (ver docs/captacao.md, "Ordem de deploy").
 * Rodar no container NOVO (precisa do código novo) antes de abrir tráfego. Só funciona com o global vazio.
 * Uso: npm run captacao:consent-seed -- --privacy-file X --health-file Y --guardian-file Z
 *        --approved-sha256 <sha256 do aviso> [--ref "ticket/data jurídico"]
 */
import dotenv from "dotenv";
import { db } from "../src/platform/db/prisma.ts";
import { CaptacaoError } from "../src/modules/captacao/application/captacaoErrors.ts";
import { SeedError, parseSeedArgs, seedGlobalConsent } from "../src/modules/captacao/application/captacaoConsentSeed.ts";

dotenv.config();

let code = 0;
try {
  const result = await seedGlobalConsent(parseSeedArgs(process.argv.slice(2)));
  process.stdout.write(`Consentimento global gravado: ${JSON.stringify(result)}\n`);
} catch (err) {
  code = 1;
  if (err instanceof SeedError) process.stderr.write(`${err.message}\n`);
  else if (err instanceof CaptacaoError) process.stderr.write(`Recusado (${err.code}): ${err.message}\n`);
  else process.stderr.write(`Falha inesperada: ${(err as Error).name}\n`);
}
await db().$disconnect().catch(() => undefined);
process.exit(code);
