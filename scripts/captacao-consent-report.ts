/**
 * Relatório somente leitura dos textos de consentimento por agenda (apoio ao jurídico para escolher o texto
 * global). Uso: `npm run captacao:consent-report -- [--empresa <slug>] [--full]` (empresa padrão: "padrao").
 * Só executa SELECTs; não altera dado nenhum.
 */
import dotenv from "dotenv";
import { db } from "../src/platform/db/prisma.ts";
import { resolveActiveEmpresaBySlug } from "../src/platform/tenant/empresaResolver.ts";
import { runWithTenant } from "../src/platform/tenant/tenantContext.ts";
import { formatConsentReport, loadConsentReport } from "../src/modules/captacao/application/captacaoConsentReport.ts";

dotenv.config();

const flag = process.argv.indexOf("--empresa");
const slug = flag >= 0 ? (process.argv[flag + 1] ?? "") : "padrao";
const empresaId = await resolveActiveEmpresaBySlug(slug);
let code = 0;
if (empresaId === null) {
  process.stderr.write(`Empresa ativa não encontrada para o slug informado.
`);
  code = 1;
} else {
  const entries = await runWithTenant(empresaId, () => loadConsentReport(db()));
  process.stdout.write(formatConsentReport(entries, process.argv.includes("--full")));
}
await db().$disconnect();
process.exit(code);
