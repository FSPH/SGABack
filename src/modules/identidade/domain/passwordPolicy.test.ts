import { describe, expect, it } from "vitest";
import { passwordProblem } from "./passwordPolicy.ts";
import { DEFAULT_SLUG, normalizeEmail, normalizeSlug, parseEmail, parseSlug } from "./valueObjects.ts";

describe("passwordProblem", () => {
  it("exige ao menos 10 caracteres", () => {
    expect(passwordProblem("123456789")).toMatch(/10/);
    expect(passwordProblem("1234567890")).toBeNull();
  });
  it("recusa não-string, só espaços e acima de 128", () => {
    expect(passwordProblem(undefined)).not.toBeNull();
    expect(passwordProblem(" ".repeat(12))).not.toBeNull();
    expect(passwordProblem("a".repeat(129))).not.toBeNull();
    expect(passwordProblem("a".repeat(128))).toBeNull();
  });
});

describe("slug e e-mail", () => {
  it("slug: normaliza e valida", () => {
    expect(DEFAULT_SLUG).toBe("padrao");
    expect(normalizeSlug("  Hemo-Norte ")).toBe("hemo-norte");
    for (const bad of ["ab", "-abc", "abc-", "a b c", "ação", "", 5, null, "a".repeat(41)]) expect(normalizeSlug(bad)).toBeNull();
    expect(() => parseSlug("x")).toThrow();
    expect(parseSlug("padrao")).toBe("padrao");
  });

  it("e-mail: trim + minúsculas e formato", () => {
    expect(normalizeEmail("  Ana@Exemplo.COM ")).toBe("ana@exemplo.com");
    for (const bad of ["ana", "ana@", "@x.com", "a b@x.com", "", 1, undefined, `${"a".repeat(250)}@x.com`]) expect(normalizeEmail(bad)).toBeNull();
    expect(() => parseEmail("x")).toThrow();
    expect(parseEmail("a@b.co")).toBe("a@b.co");
  });
});
