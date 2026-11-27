import { describe, it, expect } from "vitest";
import { createHash } from "crypto";
import { noticeSha256 } from "./captacaoConsent.ts";

describe("noticeSha256", () => {
  it("sha256 hex do texto UTF-8 exato (mesmo valor do backfill SQL), sem normalização", () => {
    expect(noticeSha256("Ação")).toBe(createHash("sha256").update(Buffer.from("Ação", "utf8")).digest("hex"));
    expect(noticeSha256("Aviso")).toMatch(/^[a-f0-9]{64}$/);
    // espaços e quebras de linha mudam o hash: o texto aceito é o texto exato mostrado ao titular
    expect(noticeSha256("Aviso ")).not.toBe(noticeSha256("Aviso"));
    expect(noticeSha256("a\r\nb")).not.toBe(noticeSha256("a\nb"));
  });
});
