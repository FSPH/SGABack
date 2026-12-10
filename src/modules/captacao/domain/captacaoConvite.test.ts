import { describe, it, expect } from "vitest";
import { CLOSED_AUDIENCE, inviteShortUrl, inviteUrl, isClosedAudience, nextInviteRotation } from "./captacaoConvite.ts";

describe("captacaoConvite (domínio)", () => {
  it("isClosedAudience: só FECHADO_PARCEIRO; ausente/nulo/ABERTO não", () => {
    expect(isClosedAudience({ audienceKind: CLOSED_AUDIENCE })).toBe(true);
    for (const c of [{ audienceKind: "ABERTO" }, { audienceKind: null }, {}, null, undefined]) expect(isClosedAudience(c)).toBe(false);
  });

  it("URLs: <origem>/convite/<slug>?c=<token> e <origem>/c/<código>", () => {
    expect(inviteUrl("https://s.example", "nv-2026", "tok_en-1")).toBe("https://s.example/convite/nv-2026?c=tok_en-1");
    expect(inviteShortUrl("https://s.example", "ABCD2345")).toBe("https://s.example/c/ABCD2345");
  });

  it("nextInviteRotation: usa 'agora'; nunca repete nem volta atrás (estritamente crescente)", () => {
    const now = new Date("2026-11-02T12:00:00.000Z");
    expect(nextInviteRotation(now, null)).toEqual(now);
    expect(nextInviteRotation(now, new Date("2026-11-01T00:00:00Z"))).toEqual(now);
    expect(nextInviteRotation(now, now).getTime()).toBe(now.getTime() + 1);
    expect(nextInviteRotation(now, new Date(now.getTime() + 5_000)).getTime()).toBe(now.getTime() + 5_001);
  });
});
