import sql from "mssql";

let pool: sql.ConnectionPool | null = null;

function getConfig(): sql.config {
  const env = process.env;
  return {
    server: env.HEMOVIDA_DB_SERVER ?? '',
    port: parseInt(env.HEMOVIDA_DB_PORT ?? '1433', 10),
    database: env.HEMOVIDA_DB_DATABASE ?? 'hemovida',
    user: env.HEMOVIDA_DB_TRUSTED === '1' ? undefined : (env.HEMOVIDA_DB_USER ?? ''),
    password: env.HEMOVIDA_DB_TRUSTED === '1' ? undefined : (env.HEMOVIDA_DB_PASSWORD ?? ''),
    domain: env.HEMOVIDA_DB_INSTANCE || undefined,
    options: {
      trustServerCertificate: true,
      encrypt: env.HEMOVIDA_DB_ENCRYPT === '1',
      enableArithAbort: true,
      requestTimeout: parseInt(env.HEMOVIDA_DB_TIMEOUT_MS ?? '120000', 10),
    },
    connectionTimeout: 30000,
    pool: { max: 5, min: 0, idleTimeoutMillis: 60000 },
  };
}

export async function getHemovidaPool(): Promise<sql.ConnectionPool> {
  if (pool && pool.connected) return pool;
  pool = await new sql.ConnectionPool(getConfig()).connect();
  return pool;
}

export async function closeHemovidaPool(): Promise<void> {
  if (pool) { await pool.close(); pool = null; }
}
