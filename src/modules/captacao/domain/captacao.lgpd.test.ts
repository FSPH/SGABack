import { describe, it, expect } from "vitest";
import {
  DonorNameSchema,
  LIMITS,
  PersonSearchSchema,
  buildDonorSchema,
  hasPrivacyNotice,
  privacyNoticeError,
  zodFieldErrors,
} from "./captacao.ts";

describe("privacyNoticeError (agenda ACTIVE exige aviso, avaliado no estado final)", () => {
  it("só ACTIVE é cobrada; vazio/curto => mensagem; >= mínimo ok", () => {
    expect(LIMITS.privacyNoticeMin).toBe(200);
    expect(privacyNoticeError("DRAFT", null)).toBeNull();
    expect(privacyNoticeError("INACTIVE", "curto")).toBeNull();
    expect(privacyNoticeError("ACTIVE", null)).toMatch(/exige o aviso/);
    expect(privacyNoticeError("ACTIVE", "   ")).toMatch(/exige o aviso/);
    expect(privacyNoticeError("ACTIVE", "a".repeat(199))).toMatch(/200 caracteres/);
    // espaços nas pontas não contam
    expect(privacyNoticeError("ACTIVE", ` ${"a".repeat(199)} `)).toMatch(/200 caracteres/);
    expect(privacyNoticeError("ACTIVE", "a".repeat(200))).toBeNull();
  });

  it("hasPrivacyNotice: presente e não vazio", () => {
    expect(hasPrivacyNotice(null)).toBe(false);
    expect(hasPrivacyNotice(undefined)).toBe(false);
    expect(hasPrivacyNotice("  ")).toBe(false);
    expect(hasPrivacyNotice("x")).toBe(true);
  });
});

describe("DonorNameSchema (nome vai no e-mail: sem URL/e-mail/dígitos)", () => {
  it("aceita letras Unicode com acentos/marcas, espaço, apóstrofo, ponto e hífen", () => {
    for (const ok of ["Maria Silva", "José D'Ávila-Souza Jr.", "Ana Lúcia d’Oliveira", "Zoë Ñúñez", "Nguyễn Văn An", "Jo"]) {
      expect(DonorNameSchema.safeParse(ok).success, ok).toBe(true);
    }
    expect(DonorNameSchema.parse("  Maria  ")).toBe("Maria");
  });

  it("rejeita dígitos, '/', ':', '@', só pontuação, < 2 ou > 120", () => {
    for (const bad of [
      "Maria 2",
      "acesse http://golpe.example",
      "www.golpe.example/pix",
      "Maria: clique",
      "maria@example.com",
      "..",
      "- '",
      "M",
      "a".repeat(121),
      "<b>Maria</b>",
    ]) {
      expect(DonorNameSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("buildDonorSchema usa a regra do nome (400 em donor.name)", () => {
    const r = buildDonorSchema({}).safeParse({ name: "Ganhe R$ 100 em https://x.y", email: "a@b.co" });
    expect(r.success).toBe(false);
    if (!r.success) expect(Object.keys(zodFieldErrors(r.error))).toEqual(["name"]);
  });
});

describe("PersonSearchSchema (busca por titular no admin)", () => {
  it("CPF válido (normalizado em dígitos) OU e-mail (minúsculo); nunca os dois nem nenhum", () => {
    expect(PersonSearchSchema.parse({ cpf: "123.456.789-09" })).toEqual({ cpf: "12345678909" });
    expect(PersonSearchSchema.parse({ email: " Maria@Example.com " })).toEqual({ email: "maria@example.com" });
    expect(PersonSearchSchema.safeParse({}).success).toBe(false);
    expect(PersonSearchSchema.safeParse({ cpf: "12345678909", email: "a@b.co" }).success).toBe(false);
    expect(PersonSearchSchema.safeParse({ cpf: "11111111111" }).success).toBe(false);
    expect(PersonSearchSchema.safeParse({ email: "x" }).success).toBe(false);
    expect(PersonSearchSchema.safeParse({ cpf: "12345678909", nome: "x" }).success).toBe(false);
  });
});
