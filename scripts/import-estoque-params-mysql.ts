/**
 * Import único das faixas de estoque do legado (tb_interface_params, MySQL fsph_cms) para hemovida_estoque_param da empresa
 * gestora (ESTOQUE_ALERTA_EMPRESA_ID). Rodar DEPOIS da migration 20261222000001_hemovida_estoque_param (que semeia defaults).
 * Idempotente: upsert por (empresa, grupo, fator). Linhas inválidas são reportadas e puladas; arredondamentos são logados.
 * Uso: npm run captacao:import-estoque-params [-- --dry-run]
 * Env: DB_HOST, DB_PORT (3306), DB_USER, DB_PASS, DB_NAME (fsph_cms) do MySQL legado + DATABASE_URL do SGA.
 * O driver mysql2 é devDependency (só este script usa; a imagem de produção não o instala).
 */
import dotenv from "dotenv";
import mysql from "mysql2/promise";
import type { RowDataPacket } from "mysql2";
import { db } from "../src/platform/db/prisma.ts";
import { runWithTenant } from "../src/platform/tenant/tenantContext.ts";
import { captacaoSetting } from "../src/modules/captacao/application/captacaoConfig.ts";
import { importEstoqueParams, planEstoqueParamsImport } from "../src/modules/captacao/application/estoqueParamsImport.ts";
import type { LegacyEstoqueParamRow } from "../src/modules/captacao/application/estoqueParamsImport.ts";

dotenv.config();

const dryRun = process.argv.includes("--dry-run");
let code = 0;
try {
  const empresaId = captacaoSetting("estoqueAlertaEmpresaId");
  if (empresaId <= 0) throw new Error("ESTOQUE_ALERTA_EMPRESA_ID não definida (empresa gestora que recebe os parâmetros).");

  const env = process.env;
  const conn = await mysql.createConnection({
    host: env.DB_HOST ?? "127.0.0.1",
    port: parseInt(env.DB_PORT ?? "3306", 10),
    user: env.DB_USER ?? "",
    password: env.DB_PASS ?? "",
    database: env.DB_NAME ?? "fsph_cms",
  });
  let rows: RowDataPacket[];
  try {
    [rows] = await conn.query<RowDataPacket[]>("SELECT * FROM tb_interface_params ORDER BY grupoabo, fatorrh");
  } finally {
    await conn.end();
  }

  const plan = planEstoqueParamsImport(rows as unknown as LegacyEstoqueParamRow[]);
  console.log(`Lidas ${rows.length} linhas de tb_interface_params; ${plan.items.length} válidas, ${plan.rejeitados.length} rejeitadas.`);
  for (const a of plan.arredondados) console.log(`  arredondado: ${a}`);
  for (const r of plan.rejeitados) console.warn(`  rejeitada ${r.linha}: ${r.motivo}`);

  if (dryRun) {
    console.log("--dry-run: nada gravado.");
  } else {
    const gravadas = await runWithTenant(empresaId, () => importEstoqueParams(empresaId, plan));
    console.log(`Gravadas ${gravadas} linhas em hemovida_estoque_param (empresa ${empresaId}).`);
  }
  if (plan.rejeitados.length > 0) code = 2;
} catch (err) {
  code = 1;
  // Só o nome/código do erro: a mensagem do driver pode trazer host/usuário.
  const e = err as { name?: string; code?: string; message?: string };
  console.error(`Falha no import: ${e.code ?? e.name ?? "erro"}${e.message?.startsWith("ESTOQUE_ALERTA_EMPRESA_ID") ? ` (${e.message})` : ""}`);
}
await db().$disconnect().catch(() => undefined);
process.exit(code);
