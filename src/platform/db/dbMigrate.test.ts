import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import {
  BASELINE,
  failedMigrationsError,
  inspectDatabase,
  legacyPushSchema,
  pgConnectionString,
  planMigration,
} from "../../../scripts/db-migrate.mjs";

describe("scripts/db-migrate.mjs: planMigration", () => {
  it("banco novo (sem tabelas): só migrate deploy", () => {
    expect(planMigration({ hasAppTables: false, hasMigrationsTable: false, baselineApplied: false })).toEqual(["deploy"]);
  });

  it("banco legado de db push (tabelas, sem baseline): push uma vez, marca baseline, deploy", () => {
    expect(planMigration({ hasAppTables: true, hasMigrationsTable: false, baselineApplied: false })).toEqual([
      "push",
      "resolve-baseline",
      "deploy",
    ]);
    // _prisma_migrations com registros antigos (migrations hoje arquivadas) também é legado
    expect(planMigration({ hasAppTables: true, hasMigrationsTable: true, baselineApplied: false })).toEqual([
      "push",
      "resolve-baseline",
      "deploy",
    ]);
  });

  it("banco já convertido: nunca mais roda push", () => {
    expect(planMigration({ hasAppTables: true, hasMigrationsTable: true, baselineApplied: true })).toEqual(["deploy"]);
  });
});

describe("scripts/db-migrate.mjs: inspectDatabase", () => {
  it("consulta o baseline e as migrations com falha pendente só se a tabela de migrations existe", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ has_app_tables: true, has_migrations_table: true }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{}], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ migration_name: "20261109000001_captacao_campanhas" }], rowCount: 1 });
    expect(await inspectDatabase({ query })).toEqual({
      hasAppTables: true,
      hasMigrationsTable: true,
      baselineApplied: true,
      failed: ["20261109000001_captacao_campanhas"],
    });
    expect(query.mock.calls[1][1]).toEqual([BASELINE]);
    expect(query.mock.calls[2][0]).toMatch(/finished_at IS NULL AND rolled_back_at IS NULL/);
  });

  it("sem tabela de migrations: baseline não aplicado, uma consulta só", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ has_app_tables: true, has_migrations_table: false }], rowCount: 1 });
    expect(await inspectDatabase({ query })).toEqual({
      hasAppTables: true,
      hasMigrationsTable: false,
      baselineApplied: false,
      failed: [],
    });
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("scripts/db-migrate.mjs: falhas pendentes e URL", () => {
  it("migration com falha pendente aborta com instrução de resolve (o deploy recusaria com P3009)", () => {
    expect(failedMigrationsError([])).toBeNull();
    const msg = failedMigrationsError(["0_baseline"]);
    expect(msg).toContain("0_baseline");
    expect(msg).toContain("migrate resolve --rolled-back");
  });

  it("remove só o parâmetro schema do Prisma, preservando sslmode", () => {
    const url = pgConnectionString("postgresql://u:p@h:5432/db?schema=public&sslmode=require");
    expect(url).toContain("sslmode=require");
    expect(url).not.toContain("schema=public");
  });
});

describe("scripts/db-migrate.mjs: legacyPushSchema", () => {
  it("remove só os índices parciais (push recusaria índice único sem --accept-data-loss)", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "legacy-baseline.prisma"), "utf8");
    const out = legacyPushSchema(schema);
    expect(schema).toMatch(/where:\s*raw\(/);
    expect(out).not.toMatch(/where:\s*raw\(/);
    expect(out).toContain('@@unique([agendaId, version])');
    expect(out).toContain('@@map("captacao_agendamentos")');
    const removed = schema.split(/\r?\n/).length - out.split("\n").length;
    expect(removed).toBe(8);
  });
});

describe("prisma/legacy-baseline.prisma (snapshot do 0_baseline)", () => {
  it("o entrypoint usa o snapshot, não o schema atual (UNIQUEs/FKs novos vêm das migrations, não do push)", () => {
    const script = readFileSync(join(process.cwd(), "scripts", "db-migrate.mjs"), "utf8");
    expect(script).toContain('"prisma/legacy-baseline.prisma"');
    expect(script).not.toContain('"prisma/schema.prisma"');
  });

  it("o snapshot cria as mesmas tabelas que o 0_baseline (CI confere o SQL inteiro com migrate diff)", () => {
    const snapshot = readFileSync(join(process.cwd(), "prisma", "legacy-baseline.prisma"), "utf8");
    const baseline = readFileSync(join(process.cwd(), "prisma", "migrations", "0_baseline", "migration.sql"), "utf8");
    const maps = [...snapshot.matchAll(/@@map\("([^"]+)"\)/g)].map((m) => m[1]).sort();
    const tables = [...baseline.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]).sort();
    expect(maps).toEqual(tables);
  });
});

describe("Dockerfile", () => {
  it("boot usa o entrypoint de migrations, sem db push nem download do prisma", () => {
    const dockerfile = readFileSync(join(process.cwd(), "Dockerfile"), "utf8");
    expect(dockerfile).toContain("node scripts/db-migrate.mjs && node dist/index.js");
    expect(dockerfile).toContain("COPY --from=builder /app/scripts/db-migrate.mjs");
    expect(dockerfile.replace(/^#.*$/gm, "")).not.toMatch(/db push|npx -y prisma/);
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.dependencies.prisma).toBeDefined();
    expect(pkg.devDependencies?.prisma).toBeUndefined();
  });
});
