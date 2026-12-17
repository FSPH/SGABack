import mysql from "mysql2/promise";

let pool: mysql.Pool | null = null;

export function getMysqlPool(): mysql.Pool {
  if (pool) return pool;
  const env = process.env;
  pool = mysql.createPool({
    host: env.DB_HOST ?? '127.0.0.1',
    port: parseInt(env.DB_PORT ?? '3306', 10),
    user: env.DB_USER ?? '',
    password: env.DB_PASS ?? '',
    database: env.DB_NAME ?? 'fsph_cms',
    connectionLimit: parseInt(env.DB_CONNECTIONLIMIT ?? '2', 10),
    timezone: env.DB_TIMEZONE ?? '+00:00',
  });
  return pool;
}
