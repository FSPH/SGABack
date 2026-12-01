/**
 * Diagnóstico somente leitura do banco (refatoração do schema). Uso: `npm run db:diagnostico`
 * (usa DATABASE_URL). Roda numa transação READ ONLY; só imprime contagens, nomes de objetos e valores de domínio.
 */
import dotenv from "dotenv";
import pg from "pg";
import { formatDiagnostics, runDiagnostics } from "../src/platform/db/dbDiagnostics.ts";

dotenv.config();

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL não definida");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  process.stdout.write(formatDiagnostics(await runDiagnostics(client)));
} finally {
  await client.end();
}
