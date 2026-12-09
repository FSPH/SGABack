import { describe, expect, it } from "vitest";
import { Argon2PasswordHasher } from "./Argon2PasswordHasher.ts";

describe("Argon2PasswordHasher", () => {
  const hasher = new Argon2PasswordHasher();

  it("gera argon2id com salt (hashes diferentes) e verifica", async () => {
    const a = await hasher.hash("uma-senha-longa-1");
    const b = await hasher.hash("uma-senha-longa-1");
    expect(a).toMatch(/^\$argon2id\$/);
    expect(a).not.toBe(b);
    expect(await hasher.verify(a, "uma-senha-longa-1")).toBe(true);
    expect(await hasher.verify(a, "outra-senha-qualquer")).toBe(false);
  });

  it("hash malformado => false (nunca lança)", async () => {
    expect(await hasher.verify("nao-eh-um-hash", "x")).toBe(false);
    expect(await hasher.verify("", "x")).toBe(false);
  });
});
