/**
 * Diagnóstico SOMENTE LEITURA do banco (refatoração do schema, fase 0). Mostra o que as migrations SQL deveriam ter
 * criado e o `prisma db push` não cria (índices parciais, CHECKs, triggers) e a qualidade dos dados que as próximas
 * fases vão restringir (duplicatas em junções, órfãos, valores de domínio). Nenhuma consulta devolve dado pessoal:
 * só contagens, nomes de objetos e valores de domínio (status, tipos).
 */

/** Índices parciais que só existem via migration SQL (o schema.prisma não os declarava). */
export const EXPECTED_PARTIAL_INDEXES = [
  "captacao_agendamentos_person_day_active_key",
  "captacao_questionarios_one_draft_key",
  "captacao_questionarios_one_published_key",
  "captacao_agendamentos_ticket_id_key",
  "captacao_agendamentos_retention_idx",
  "captacao_agendamentos_pending_expiry_idx",
  "captacao_email_outbox_sent_at_idx",
  "captacao_email_outbox_pending_created_at_idx",
] as const;

/** Triggers de imutabilidade/consistência criados por migration SQL. */
export const EXPECTED_TRIGGERS = [
  "captacao_consent_versions_no_update",
  "captacao_regras_fill_interval",
  "captacao_global_consent_versions_immutable",
  "captacao_global_consent_versions_no_truncate",
  "captacao_global_consent_versions_check_insert",
  "captacao_global_consent_head_check_update",
  "captacao_global_consent_head_no_delete",
  "captacao_global_consent_head_no_truncate",
] as const;

export type DiagnosticCheck = { label: string; sql: string };

const list = (names: readonly string[]) => names.map((n) => `'${n}'`).join(", ");

export const DIAGNOSTIC_CHECKS: readonly DiagnosticCheck[] = [
  { label: "Histórico de migrations do Prisma", sql: `SELECT migration_name, (finished_at IS NOT NULL) AS ok, (rolled_back_at IS NOT NULL) AS rolled_back FROM _prisma_migrations ORDER BY started_at` },
  {
    label: "Índices parciais esperados: presentes?",
    sql: `SELECT e.name, (i.indexname IS NOT NULL) AS presente FROM unnest(ARRAY[${list(EXPECTED_PARTIAL_INDEXES)}]) AS e(name)
          LEFT JOIN pg_indexes i ON i.schemaname = 'public' AND i.indexname = e.name ORDER BY 1`,
  },
  {
    label: "Triggers esperados: presentes?",
    sql: `SELECT e.name, EXISTS (SELECT 1 FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname = e.name) AS presente
          FROM unnest(ARRAY[${list(EXPECTED_TRIGGERS)}]) AS e(name) ORDER BY 1`,
  },
  { label: "CHECKs por tabela", sql: `SELECT conrelid::regclass::text AS tabela, count(*)::int AS checks FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace GROUP BY 1 ORDER BY 1` },
  { label: "Constraints NOT VALID", sql: `SELECT conrelid::regclass::text AS tabela, conname FROM pg_constraint WHERE NOT convalidated AND connamespace = 'public'::regnamespace ORDER BY 1, 2` },
  { label: "Duplicatas: service_rooms", sql: `SELECT count(*)::int AS grupos FROM (SELECT 1 FROM service_rooms GROUP BY service_id, room_id HAVING count(*) > 1) x` },
  { label: "Duplicatas: workflow_step_rooms", sql: `SELECT count(*)::int AS grupos FROM (SELECT 1 FROM workflow_step_rooms GROUP BY workflow_step_id, room_id HAVING count(*) > 1) x` },
  { label: "Duplicatas: display_panel_services", sql: `SELECT count(*)::int AS grupos FROM (SELECT 1 FROM display_panel_services GROUP BY panel_id, service_id HAVING count(*) > 1) x` },
  { label: "Duplicatas: display_panel_rooms", sql: `SELECT count(*)::int AS grupos FROM (SELECT 1 FROM display_panel_rooms GROUP BY panel_id, room_id HAVING count(*) > 1) x` },
  { label: "Duplicatas: workflow_steps (workflow_id, step_order)", sql: `SELECT count(*)::int AS grupos FROM (SELECT 1 FROM workflow_steps GROUP BY workflow_id, step_order HAVING count(*) > 1) x` },
  { label: "Duplicatas: agendamento ativo por pessoa/dia", sql: `SELECT count(*)::int AS grupos FROM (SELECT 1 FROM captacao_agendamentos WHERE status IN ('AGENDADO','PENDENTE_CONFIRMACAO') GROUP BY agenda_id, person_key, slot_date HAVING count(*) > 1) x` },
  { label: "Duplicatas: ticket_id em agendamentos", sql: `SELECT count(*)::int AS grupos FROM (SELECT 1 FROM captacao_agendamentos WHERE ticket_id IS NOT NULL GROUP BY ticket_id HAVING count(*) > 1) x` },
  { label: "tickets.status", sql: `SELECT status, count(*)::int AS n FROM tickets GROUP BY 1 ORDER BY 2 DESC` },
  { label: "rooms.room_type", sql: `SELECT room_type, count(*)::int AS n FROM rooms GROUP BY 1 ORDER BY 2 DESC` },
  { label: "display_settings.media_type", sql: `SELECT media_type, count(*)::int AS n FROM display_settings GROUP BY 1 ORDER BY 2 DESC` },
  { label: "tickets.priority_type sem priority_types", sql: `SELECT t.priority_type, count(*)::int AS n FROM tickets t LEFT JOIN priority_types p ON p.code = t.priority_type WHERE t.priority_type IS NOT NULL AND p.id IS NULL GROUP BY 1` },
  { label: "Órfãos: services.unit_id", sql: `SELECT count(*)::int AS n FROM services s LEFT JOIN units u ON u.id = s.unit_id WHERE s.unit_id IS NOT NULL AND u.id IS NULL` },
  {
    label: "Órfãos: agendas/campanhas sem unidade/serviço",
    sql: `SELECT 'agendas' AS tabela, count(*) FILTER (WHERE u.id IS NULL)::int AS sem_unidade, count(*) FILTER (WHERE s.id IS NULL)::int AS sem_servico
            FROM captacao_agendas a LEFT JOIN units u ON u.id = a.unit_id LEFT JOIN services s ON s.id = a.service_id
          UNION ALL
          SELECT 'campanhas', count(*) FILTER (WHERE u.id IS NULL)::int, count(*) FILTER (WHERE s.id IS NULL)::int
            FROM captacao_campanhas a LEFT JOIN units u ON u.id = a.unit_id LEFT JOIN services s ON s.id = a.service_id`,
  },
  { label: "Agendamentos por consent_source", sql: `SELECT consent_source, count(*)::int AS n FROM captacao_agendamentos GROUP BY 1` },
  {
    label: "Prova legada: agendamentos AGENDA sem versão em captacao_consent_versions",
    sql: `SELECT count(*)::int AS n FROM captacao_agendamentos g WHERE g.consent_source = 'AGENDA' AND NOT EXISTS
            (SELECT 1 FROM captacao_consent_versions v WHERE v.agenda_id = g.agenda_id AND v.version = g.consent_version AND v.kind = 'PRIVACY')`,
  },
  {
    label: "Agendas com texto de consentimento legado preenchido",
    sql: `SELECT count(*) FILTER (WHERE privacy_notice IS NOT NULL)::int AS privacy, count(*) FILTER (WHERE health_consent_text IS NOT NULL)::int AS health,
                 count(*) FILTER (WHERE guardian_consent_text IS NOT NULL)::int AS guardian, count(*)::int AS total FROM captacao_agendas`,
  },
  { label: "Uso dos índices (idx_scan)", sql: `SELECT relname AS tabela, indexrelname AS indice, idx_scan::bigint AS scans FROM pg_stat_user_indexes ORDER BY relname, indexrelname` },
  { label: "Linhas por tabela (estimativa)", sql: `SELECT relname AS tabela, n_live_tup::bigint AS linhas FROM pg_stat_user_tables ORDER BY n_live_tup DESC` },
];

export type QueryRunner = { query: (sql: string) => Promise<{ rows: Record<string, unknown>[] }> };
export type DiagnosticResult = { label: string; rows?: Record<string, unknown>[]; error?: string };

/** Roda tudo numa transação READ ONLY (o Postgres recusa qualquer escrita). Erro de uma consulta não para as outras. */
export async function runDiagnostics(client: QueryRunner, checks: readonly DiagnosticCheck[] = DIAGNOSTIC_CHECKS): Promise<DiagnosticResult[]> {
  const results: DiagnosticResult[] = [];
  await client.query("BEGIN TRANSACTION READ ONLY");
  try {
    for (const check of checks) {
      await client.query("SAVEPOINT diag");
      try {
        const { rows } = await client.query(check.sql);
        results.push({ label: check.label, rows });
        await client.query("RELEASE SAVEPOINT diag");
      } catch (e) {
        results.push({ label: check.label, error: e instanceof Error ? e.message : String(e) });
        await client.query("ROLLBACK TO SAVEPOINT diag");
      }
    }
  } finally {
    await client.query("ROLLBACK");
  }
  return results;
}

/** Texto para o terminal (uma seção por verificação). */
export function formatDiagnostics(results: DiagnosticResult[]): string {
  return results
    .map((r) => {
      if (r.error) return `## ${r.label}\nERRO: ${r.error}\n`;
      if (!r.rows?.length) return `## ${r.label}\n(nenhuma linha)\n`;
      const cols = Object.keys(r.rows[0]);
      const lines = r.rows.map((row) => cols.map((c) => String(row[c] ?? "null")).join(" | "));
      return `## ${r.label}\n${cols.join(" | ")}\n${lines.join("\n")}\n`;
    })
    .join("\n");
}
