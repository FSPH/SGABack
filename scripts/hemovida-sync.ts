/**
 * Sync manual do espelho de doadores do Hemovida pela linha de comando (ex.: carga inicial logo após o deploy da migration).
 * Uso: `npm run hemovida:sync`. Respeita o lease do banco (se o job estiver rodando, sai com código 2 sem fazer nada).
 * Só imprime contadores e o código de erro (nunca dado de doador nem mensagem do driver).
 */
import dotenv from "dotenv";
import { db } from "../src/platform/db/prisma.ts";
import { closeHemovidaPool } from "../src/modules/captacao/infra/hemovida/hemovidaPool.ts";
import { sincronizarDoadores } from "../src/modules/captacao/infra/hemovida/hemovidaDoadoresCompose.ts";

dotenv.config();

const r = await sincronizarDoadores.sincronizar({ origem: "CLI" });
let code = 0;
if (!r) {
  process.stderr.write("Já há um sync do espelho de doadores em andamento.\n");
  code = 2;
} else {
  const c = r.contadores;
  process.stdout.write(
    `status=${r.status} erro=${r.erroCodigo ?? "-"} lidos=${c.lidosOrigem ?? 0} unicos=${c.unicos ?? 0} inseridos=${c.inseridos ?? 0} ` +
      `atualizados=${c.atualizados ?? 0} removidos=${c.removidos ?? 0} inalterados=${c.inalterados ?? 0}\n`,
  );
  if (r.status !== "SUCESSO") code = 1;
}
await closeHemovidaPool();
await db().$disconnect();
process.exit(code);
