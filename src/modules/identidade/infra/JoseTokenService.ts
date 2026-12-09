import { createHash, randomBytes, randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type { AccessClaims, Clock, TokenService } from "../application/ports.ts";

export const JWT_ISSUER = "sga";
export const JWT_AUDIENCE = "sga-web";
const ALG = "HS256";

export interface JoseTokenOptions {
  /** Lido a cada uso (valida no boot em assertAuthConfig; no modo barramento nunca é chamado). */
  readonly secret: () => string;
  readonly accessTtlSec: number;
  readonly clock: Clock;
}

/**
 * Access token JWT HS256 (iss/aud fixos, alg fixado na verificação, claims sub/emp/sid/ver, SEM permissões) e refresh opaco de
 * 32 bytes (só o SHA-256 vai ao banco).
 */
export class JoseTokenService implements TokenService {
  constructor(private readonly opts: JoseTokenOptions) {}

  private key(): Uint8Array {
    return new TextEncoder().encode(this.opts.secret());
  }

  async signAccess(claims: AccessClaims): Promise<{ token: string; expiresAt: Date }> {
    const now = Math.floor(this.opts.clock.now().getTime() / 1000);
    const exp = now + this.opts.accessTtlSec;
    const token = await new SignJWT({ emp: claims.emp, sid: claims.sid, ver: claims.ver })
      .setProtectedHeader({ alg: ALG })
      .setSubject(String(claims.sub))
      .setIssuer(JWT_ISSUER)
      .setAudience(JWT_AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .sign(this.key());
    return { token, expiresAt: new Date(exp * 1000) };
  }

  async verifyAccess(token: string): Promise<AccessClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.key(), {
        algorithms: [ALG],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        currentDate: this.opts.clock.now(),
      });
      const sub = Number(payload.sub);
      const { emp, sid, ver } = payload as Record<string, unknown>;
      const empOk = emp === null || (typeof emp === "number" && Number.isInteger(emp) && emp > 0);
      if (!Number.isInteger(sub) || sub <= 0 || !empOk || typeof sid !== "string" || sid.length === 0 || typeof ver !== "number" || !Number.isInteger(ver) || ver < 0) {
        return null;
      }
      return { sub, emp: emp as number | null, sid, ver };
    } catch {
      return null;
    }
  }

  newRefreshToken(): { token: string; hash: string } {
    const token = randomBytes(32).toString("base64url");
    return { token, hash: this.hashRefreshToken(token) };
  }

  hashRefreshToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  newFamilyId(): string {
    return randomUUID();
  }
}
