/**
 * Falha (exit 1) se faltar alguma garantia do banco: tabelas/triggers do consentimento, índices parciais e CHECKs
 * validados. Uso no CI depois de `npm run db:migrate` e manual: `npm run db:verify`.
 */
import dotenv from "dotenv";
import { db } from "../src/platform/db/prisma.ts";
import { consentIntegrityProblems } from "../src/modules/captacao/application/captacaoReadiness.ts";

dotenv.config();

const problems = await consentIntegrityProblems(db());
await db().$disconnect();
if (problems.length) {
  for (const p of problems) console.error(`[db:verify] ${p}`);
  process.exit(1);
}
console.log("[db:verify] ok: triggers, índices parciais e CHECKs presentes e validados");
