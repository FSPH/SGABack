/** Helpers de Origin compartilhados por CORS/CSRF (HTTP) e pelo handshake do WebSocket. */

/** Normaliza uma origem: minúsculas, sem barra final e sem espaços. */
export function normalizeOrigin(origin: string): string {
  return origin.trim().toLowerCase().replace(/\/+$/, "");
}

/** Interpreta uma lista CSV de origens (env) já normalizada; vazio quando não definida. */
export function parseOriginList(csv: string | undefined | null): string[] {
  if (!csv) return [];
  return csv.split(",").map(normalizeOrigin).filter(Boolean);
}

/** O host do Origin é o mesmo do header Host da requisição (same-host)? */
export function isSameHostOrigin(origin: string | undefined | null, host: string | undefined | null): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.trim().toLowerCase();
  } catch {
    return false;
  }
}
