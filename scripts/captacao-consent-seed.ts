/**
 * Seed único do consentimento global da Captação (ver docs/captacao.md, "Ordem de deploy").
 * Rodar no container NOVO (precisa do código novo) antes de abrir tráfego. Só funciona com o global vazio.
 * Uso: npm run captacao:consent-seed -- --privacy-file X --health-file Y --guardian-file Z
 *        --approved-sha256 <sha256 do aviso> [--ref "ticket/data jurídico"] [--empresa <slug>, padrão "padrao"]
 * O consentimento é POR EMPRESA: rode uma vez por empresa.
 */
import dotenv from "dotenv";
import { db } from "../src/platform/db/prisma.ts";
import { resolveActiveEmpresaBySlug } from "../src/platform/tenant/empresaResolver.ts";
import { runWithTenant } from "../src/platform/tenant/tenantContext.ts";
import { CaptacaoError } from "../src/modules/captacao/application/captacaoErrors.ts";
import { SeedError, parseSeedArgs, seedGlobalConsent } from "../src/modules/captacao/application/captacaoConsentSeed.ts";

dotenv.config();

let code = 0;
try {
  const argv = process.argv.slice(2);
  const flag = argv.indexOf("--empresa");
  const slug = flag >= 0 ? (argv[flag + 1] ?? "") : "padrao";
  const rest = flag >= 0 ? [...argv.slice(0, flag), ...argv.slice(flag + 2)] : argv;
  const empresaId = await resolveActiveEmpresaBySlug(slug);
  if (empresaId === null) throw new SeedError("Empresa ativa não encontrada para o slug informado.");
  const result = await runWithTenant(empresaId, () => seedGlobalConsent(parseSeedArgs(rest)));
  process.stdout.write(`Consentimento global gravado: ${JSON.stringify(result)}\n`);
} catch (err) {
  code = 1;
  if (err instanceof SeedError) process.stderr.write(`${err.message}\n`);
  else if (err instanceof CaptacaoError) process.stderr.write(`Recusado (${err.code}): ${err.message}\n`);
  else process.stderr.write(`Falha inesperada: ${(err as Error).name}\n`);
}
await db().$disconnect().catch(() => undefined);
process.exit(code);
