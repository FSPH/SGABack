/**
 * Prontidão do banco da Captação: tabelas do consentimento global, triggers de imutabilidade/consistência, índices
 * parciais (um agendamento ativo por pessoa/dia, check-in idempotente, questionário único) e CHECKs pendentes de
 * validação. Tudo vem das migrations (scripts/db-migrate.mjs no boot), mas a migration de integridade NÃO derruba o
 * deploy quando há dado antigo duplicado/inválido, e um rollback para imagem antiga (db push) apaga os índices
 * parciais: esta verificação acusa o que estiver faltando, divergente (objeto homônimo adulterado) ou desabilitado.
 * No boot em produção só LOGA (CRITICAL), sem derrubar o processo: o módulo é opcional e o resto do SGA precisa subir.
 */
import type { Client } from "../infra/CaptacaoAgenda.ts";
import { db } from "../../../platform/db/prisma.ts";
import { EXPECTED_PARTIAL_INDEX_DEFS, EXPECTED_TRIGGER_DEFS } from "../../../platform/db/expectedDbObjects.ts";

type NamedDef = { name: string; def: string };
type Probe = {
  head_table: string | null;
  versions_table: string | null;
  triggers: (NamedDef & { enabled: string })[] | null;
  indexes: NamedDef[] | null;
  not_valid_checks: string[] | null;
};

/** Compara os objetos encontrados com os esperados (puro). */
export function objectProblems(
  kind: "trigger" | "índice",
  expected: readonly NamedDef[],
  found: readonly (NamedDef & { enabled?: string })[],
): string[] {
  const byName = new Map(found.map((f) => [f.name, f]));
  const missing: string[] = [];
  const divergent: string[] = [];
  const disabled: string[] = [];
  for (const e of expected) {
    const f = byName.get(e.name);
    if (!f) missing.push(e.name);
    else if (f.def !== e.def) divergent.push(e.name);
    else if (f.enabled === "D") disabled.push(e.name);
  }
  const problems: string[] = [];
  if (missing.length) problems.push(`${kind}s ausentes: ${missing.join(", ")}`);
  if (divergent.length) problems.push(`${kind}s com definição divergente da esperada: ${divergent.join(", ")}`);
  if (disabled.length) problems.push(`${kind}s desabilitados: ${disabled.join(", ")}`);
  return problems;
}

/** Problemas encontrados (vazio = ok). Só mensagens fixas e nomes de objetos, sem dado de negócio. */
export async function consentIntegrityProblems(client: Client = db()): Promise<string[]> {
  const triggerNames = EXPECTED_TRIGGER_DEFS.map((t) => t.name);
  const indexNames = EXPECTED_PARTIAL_INDEX_DEFS.map((i) => i.name);
  const rows = await client.$queryRaw<Probe[]>`
    SELECT to_regclass('captacao_global_consent_head')::text AS head_table,
           to_regclass('captacao_global_consent_versions')::text AS versions_table,
           (SELECT coalesce(json_agg(json_build_object('name', t.tgname, 'def', pg_get_triggerdef(t.oid), 'enabled', t.tgenabled)), '[]'::json)
              FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname = ANY(${triggerNames})
           ) AS triggers,
           (SELECT coalesce(json_agg(json_build_object('name', i.indexname, 'def', i.indexdef)), '[]'::json)
              FROM pg_indexes i WHERE i.schemaname = 'public' AND i.indexname = ANY(${indexNames})
           ) AS indexes,
           (SELECT coalesce(array_agg(c.conname::text ORDER BY c.conname), ARRAY[]::text[]) FROM pg_constraint c
             WHERE c.contype = 'c' AND NOT c.convalidated AND c.connamespace = 'public'::regnamespace
               AND c.conname LIKE 'captacao\\_%'
           ) AS not_valid_checks`;
  const probe = Array.isArray(rows) ? rows[0] : undefined;
  const problems: string[] = [];
  if (!probe?.head_table) problems.push("tabela captacao_global_consent_head ausente");
  if (!probe?.versions_table) problems.push("tabela captacao_global_consent_versions ausente");
  problems.push(...objectProblems("trigger", EXPECTED_TRIGGER_DEFS, probe?.triggers ?? []));
  problems.push(...objectProblems("índice", EXPECTED_PARTIAL_INDEX_DEFS, probe?.indexes ?? []));
  if (probe?.not_valid_checks?.length) {
    problems.push(`CHECKs NOT VALID (linhas antigas violam): ${probe.not_valid_checks.join(", ")}`);
  }
  return problems;
}

/**
 * Boot em produção: confere e loga erro alto se faltar algo. Nunca lança (falha da própria consulta também é só
 * logada). Devolve os problemas (testes).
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
        `[captacao] CRITICAL: ${p}. Rode npm run db:diagnostico e corrija os dados; ver docs/banco-refatoracao.md`,
      );
    }
    return problems;
  } catch {
    const problem = "não foi possível verificar a integridade do banco da captação";
    console.error(`[captacao] CRITICAL: ${problem}; confira o banco e as migrations (docs/banco-refatoracao.md)`);
    return [problem];
  }
}
