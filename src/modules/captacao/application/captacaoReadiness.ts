/**
 * Prontidão do banco para o consentimento global da Captação. O deploy usa `prisma db push`, que cria as tabelas
 * mas NÃO os triggers das migrations SQL; sem eles a prova de consentimento deixa de ser imutável. No boot em
 * produção só LOGA (CRITICAL), sem derrubar o processo: o módulo é opcional e o resto do SGA precisa subir.
 */
import type { Client } from "../infra/CaptacaoAgenda.ts";
import { db } from "../../../platform/db/prisma.ts";

/** Triggers esperados por migration SQL (nome do trigger no catálogo do Postgres). */
export const REQUIRED_CONSENT_TRIGGERS = {
  "20261030000002": ["captacao_global_consent_versions_immutable"],
  "20261030000005": [
    "captacao_global_consent_versions_no_truncate",
    "captacao_global_consent_versions_check_insert",
    "captacao_global_consent_head_check_update",
    "captacao_global_consent_head_no_delete",
    "captacao_global_consent_head_no_truncate",
  ],
} as const;

type Probe = { head_table: string | null; versions_table: string | null; triggers: string[] | null };

/** Problemas encontrados (vazio = ok). Só mensagens fixas, sem dado de negócio. */
export async function consentIntegrityProblems(client: Client = db()): Promise<string[]> {
  const rows = await client.$queryRaw<Probe[]>`
    SELECT to_regclass('captacao_global_consent_head')::text AS head_table,
           to_regclass('captacao_global_consent_versions')::text AS versions_table,
           (SELECT coalesce(array_agg(t.tgname::text), ARRAY[]::text[]) FROM pg_trigger t
             WHERE NOT t.tgisinternal
               AND t.tgrelid IN (to_regclass('captacao_global_consent_head'), to_regclass('captacao_global_consent_versions'))
           ) AS triggers`;
  const probe = Array.isArray(rows) ? rows[0] : undefined;
  const problems: string[] = [];
  if (!probe?.head_table) problems.push("tabela captacao_global_consent_head ausente");
  if (!probe?.versions_table) problems.push("tabela captacao_global_consent_versions ausente");
  const present = new Set(probe?.triggers ?? []);
  for (const [migration, names] of Object.entries(REQUIRED_CONSENT_TRIGGERS)) {
    const missing = names.filter((n) => !present.has(n));
    if (missing.length) problems.push(`migration ${migration} não aplicada (triggers ausentes: ${missing.join(", ")})`);
  }
  return problems;
}

/**
 * Boot em produção: confere e loga erro alto se faltar tabela/trigger. Nunca lança (falha da própria consulta
 * também é só logada). Devolve os problemas (testes).
 */
export async function checkConsentIntegrityAtBoot(
  env: NodeJS.ProcessEnv = process.env,
  client?: Client,
): Promise<string[]> {
  if (env.NODE_ENV !== "production") return [];
  try {
    const problems = await consentIntegrityProblems(client);
    for (const p of problems) {
      console.error(
        `[captacao] CRITICAL: ${p}. Aplique as migrations SQL de prisma/migrations (db push não cria triggers); ver docs/captacao.md`,
      );
    }
    return problems;
  } catch {
    const problem = "não foi possível verificar tabelas/triggers do consentimento global";
    console.error(`[captacao] CRITICAL: ${problem}; confira o banco e as migrations SQL (docs/captacao.md)`);
    return [problem];
  }
}
