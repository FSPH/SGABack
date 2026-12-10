import { describe, expect, it } from "vitest";
import { SignJWT, decodeJwt, decodeProtectedHeader } from "jose";
import { FakeClock, TEST_JWT_SECRET } from "../../../test/identidadeFakes.ts";
import { JWT_AUDIENCE, JWT_ISSUER, JoseTokenService } from "./JoseTokenService.ts";

const clock = new FakeClock();
const svc = new JoseTokenService({ secret: () => TEST_JWT_SECRET, accessTtlSec: 900, clock });
const claims = { sub: 7, emp: 3, sid: "11111111-1111-4111-8111-111111111111", ver: 2 };
const key = new TextEncoder().encode(TEST_JWT_SECRET);

describe("JoseTokenService (access)", () => {
  it("assina HS256 com iss/aud fixos, exp de 15 min e SEM permissões", async () => {
    const { token, expiresAt } = await svc.signAccess(claims);
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: "HS256" });
    const payload = decodeJwt(token);
    expect(payload).toMatchObject({ iss: JWT_ISSUER, aud: JWT_AUDIENCE, sub: "7", emp: 3, sid: claims.sid, ver: 2 });
    expect(Object.keys(payload).sort()).toEqual(["aud", "emp", "exp", "iat", "iss", "sid", "sub", "ver"]);
    expect(expiresAt.getTime() - clock.now().getTime()).toBe(900_000);
    expect(await svc.verifyAccess(token)).toEqual(claims);
  });

  it("emp nulo (super-admin) é preservado", async () => {
    const { token } = await svc.signAccess({ ...claims, emp: null });
    expect(await svc.verifyAccess(token)).toEqual({ ...claims, emp: null });
  });

  it("expirado, adulterado e segredo diferente => null", async () => {
    const { token } = await svc.signAccess(claims);
    const later = new FakeClock(new Date(clock.now().getTime() + 901_000));
    expect(await new JoseTokenService({ secret: () => TEST_JWT_SECRET, accessTtlSec: 900, clock: later }).verifyAccess(token)).toBeNull();
    expect(await svc.verifyAccess(`${token}x`)).toBeNull();
    expect(await svc.verifyAccess("lixo")).toBeNull();
    expect(await new JoseTokenService({ secret: () => "outro-segredo-com-mais-de-32-bytes-aqui!!", accessTtlSec: 900, clock }).verifyAccess(token)).toBeNull();
  });

  it("rejeita alg diferente (none/HS512), iss/aud errados e claims malformados", async () => {
    const now = Math.floor(clock.now().getTime() / 1000);
    const forge = (alg: string, over: { iss?: string; aud?: string; payload?: Record<string, unknown>; sub?: string } = {}) =>
      new SignJWT({ emp: 1, sid: "s", ver: 0, ...over.payload })
        .setProtectedHeader({ alg })
        .setSubject(over.sub ?? "1").setIssuer(over.iss ?? JWT_ISSUER).setAudience(over.aud ?? JWT_AUDIENCE)
        .setIssuedAt(now).setExpirationTime(now + 600).sign(key);
    expect(await svc.verifyAccess(await forge("HS256"))).not.toBeNull();
    expect(await svc.verifyAccess(await forge("HS512"))).toBeNull();
    expect(await svc.verifyAccess(await forge("HS256", { iss: "outro" }))).toBeNull();
    expect(await svc.verifyAccess(await forge("HS256", { aud: "outro" }))).toBeNull();
    expect(await svc.verifyAccess(await forge("HS256", { sub: "abc" }))).toBeNull();
    expect(await svc.verifyAccess(await forge("HS256", { payload: { emp: "1" } }))).toBeNull();
    expect(await svc.verifyAccess(await forge("HS256", { payload: { ver: -1 } }))).toBeNull();
    expect(await svc.verifyAccess(await forge("HS256", { payload: { sid: "" } }))).toBeNull();
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "1", iss: JWT_ISSUER, aud: JWT_AUDIENCE, emp: 1, sid: "s", ver: 0, exp: now + 600 })).toString("base64url")}.`;
    expect(await svc.verifyAccess(none)).toBeNull();
  });
});

describe("JoseTokenService (refresh)", () => {
  it("opaco de 32 bytes; hash SHA-256 hex determinístico; tokens distintos", () => {
    const a = svc.newRefreshToken();
    const b = svc.newRefreshToken();
    expect(Buffer.from(a.token, "base64url")).toHaveLength(32);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(svc.hashRefreshToken(a.token));
    expect(a.token).not.toBe(b.token);
    expect(a.hash).not.toBe(a.token);
  });

  it("family id é UUID", () => {
    expect(svc.newFamilyId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
