/**
 * Aplica as migrations no boot do container (substitui o antigo `prisma db push`). JS puro: roda na imagem de
 * produção sem tsx. Fluxo:
 *  1. Banco LEGADO (tabelas criadas por `db push`, sem o registro do 0_baseline): roda `db push` uma última vez com o
 *     SNAPSHOT do baseline (prisma/legacy-baseline.prisma, sem os índices parciais; sem --accept-data-loss: mudança
 *     destrutiva FALHA), marca o 0_baseline como aplicado e segue. Acontece uma única vez por banco.
 *  2. `prisma migrate deploy`: aplica o que falta (em banco novo cria tudo a partir do 0_baseline).
 * Registros antigos e concluídos de _prisma_migrations (migrations hoje em prisma/migrations_archive) são ignorados;
 * registro com FALHA pendente aborta com instrução (o deploy recusaria com P3009). Tudo sob advisory lock: duas
 * réplicas subindo juntas não convertem o mesmo banco ao mesmo tempo.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

export const BASELINE = "0_baseline";
/** Snapshot do schema no estado do 0_baseline: o push legado leva o banco a ESSE estado (não ao atual), e as migrations
 * seguintes (UNIQUEs, FKs...) rodam pelo deploy, com limpeza de dados e tolerância que o push não tem. */
const BASELINE_SCHEMA = "prisma/legacy-baseline.prisma";
/** Chave do advisory lock da conversão (distinta da que o próprio `migrate deploy` usa). */
const LOCK_KEY = 74_201_2012;

/** Decide o que fazer a partir do estado do banco (puro, testável). */
export function planMigration({ hasAppTables, hasMigrationsTable, baselineApplied }) {
  if (hasMigrationsTable && baselineApplied) return ["deploy"];
  if (hasAppTables) return ["push", "resolve-baseline", "deploy"];
  return ["deploy"];
}

/** Migrations com falha pendente (iniciadas, não concluídas, não revertidas) bloqueiam o deploy: aborta com instrução. */
export function failedMigrationsError(failed) {
  if (!failed.length) return null;
  return (
    `migrations com falha pendente em _prisma_migrations: ${failed.join(", ")}. Confira o banco e marque cada uma ` +
    `(npx prisma migrate resolve --rolled-back <nome>) antes de subir; ver docs/banco-refatoracao.md`
  );
}

export async function inspectDatabase(client) {
  const { rows } = await client.query(
    `SELECT to_regclass('public.tickets') IS NOT NULL AS has_app_tables,
            to_regclass('public._prisma_migrations') IS NOT NULL AS has_migrations_table`,
  );
  const state = {
    hasAppTables: rows[0].has_app_tables,
    hasMigrationsTable: rows[0].has_migrations_table,
    baselineApplied: false,
    failed: [],
  };
  if (state.hasMigrationsTable) {
    const r = await client.query(
      `SELECT 1 FROM _prisma_migrations WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
      [BASELINE],
    );
    state.baselineApplied = r.rowCount > 0;
    const f = await client.query(
      `SELECT DISTINCT migration_name FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL ORDER BY 1`,
    );
    state.failed = f.rows.map((row) => row.migration_name);
  }
  return state;
}

/** Schema do push legado SEM os índices parciais: o push recusa índice único sem --accept-data-loss (travaria o boot). */
export function legacyPushSchema(schema) {
  return schema
    .split(/\r?\n/)
    .filter((line) => !/^\s*@@(unique|index)\(.*\bwhere:\s*raw\(/.test(line))
    .join("\n");
}

/** URL para o driver pg: remove só o `schema` (parâmetro do Prisma), preservando sslmode e afins. */
export function pgConnectionString(url) {
  const u = new URL(url);
  u.searchParams.delete("schema");
  return u.toString();
}

function run(args) {
  console.log(`[db-migrate] prisma ${args.join(" ")}`);
  const r = spawnSync("npx", ["--no-install", "prisma", ...args], { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(`prisma ${args.join(" ")} falhou (status ${r.status})`);
}

function runStep(step) {
  if (step === "deploy") return run(["migrate", "deploy"]);
  if (step === "resolve-baseline") return run(["migrate", "resolve", "--applied", BASELINE]);
  const tmpSchema = join(tmpdir(), `sga-legacy-push-${process.pid}.prisma`);
  writeFileSync(tmpSchema, legacyPushSchema(readFileSync(BASELINE_SCHEMA, "utf8")));
  try {
    run(["db", "push", "--schema", tmpSchema]);
  } finally {
    rmSync(tmpSchema, { force: true });
  }
}

export async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL não definida");
  const client = new pg.Client({ connectionString: pgConnectionString(url) });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    const state = await inspectDatabase(client);
    const failure = failedMigrationsError(state.failed);
    if (failure) throw new Error(failure);
    const steps = planMigration(state);
    if (steps.includes("resolve-baseline")) console.log("[db-migrate] banco legado (db push): migrando para migrations versionadas");
    for (const step of steps) runStep(step);
  } finally {
    await client.end(); // encerra a sessão e libera o advisory lock
  }
}

if (process.argv[1]?.endsWith("db-migrate.mjs")) {
  main().catch((e) => {
    console.error(`[db-migrate] ERRO: ${e.message}`);
    process.exit(1);
  });
}
