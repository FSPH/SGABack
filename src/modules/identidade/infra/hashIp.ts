import { createHmac } from "node:crypto";

/** HMAC-SHA256 do IP (nunca o IP em claro na auditoria/sessões), com chave derivada do segredo do JWT. Sem IP => null. */
export function createIpHasher(secret: () => string): (ip: string | null) => string | null {
  return (ip) => {
    if (!ip) return null;
    const key = createHmac("sha256", secret()).update("sga-ip-hash").digest();
    return createHmac("sha256", key).update(ip).digest("hex").slice(0, 32);
  };
}
