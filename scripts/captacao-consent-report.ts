/**
 * Relatório somente leitura dos textos de consentimento por agenda (apoio ao jurídico para escolher o texto
 * global). Uso: `npm run captacao:consent-report` ou `npm run captacao:consent-report -- --full`.
 * Só executa SELECTs; não altera dado nenhum.
 */
import dotenv from "dotenv";
import { db } from "../src/platform/db/prisma.ts";
import { formatConsentReport, loadConsentReport } from "../src/modules/captacao/application/captacaoConsentReport.ts";

dotenv.config();

const entries = await loadConsentReport(db());
process.stdout.write(formatConsentReport(entries, process.argv.includes("--full")));
await db().$disconnect();
process.exit(0);
