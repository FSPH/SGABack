import { describe, it, expect } from "vitest";
import { normalizeOrigin, parseOriginList, isSameHostOrigin } from "./origin.ts";

describe("origin helpers", () => {
  it("normaliza (minúsculas, sem barra final) e parseia CSV", () => {
    expect(normalizeOrigin(" HTTPS://App.Exemplo.com/ ")).toBe("https://app.exemplo.com");
    expect(parseOriginList("https://A.com/, ,https://b.com")).toEqual(["https://a.com", "https://b.com"]);
    expect(parseOriginList(undefined)).toEqual([]);
  });

  it("isSameHostOrigin compara o host (com porta) e tolera lixo", () => {
    expect(isSameHostOrigin("http://localhost:3001", "localhost:3001")).toBe(true);
    expect(isSameHostOrigin("https://API.x.com", "api.x.com")).toBe(true);
    expect(isSameHostOrigin("https://evil.com", "api.x.com")).toBe(false);
    expect(isSameHostOrigin("null", "api.x.com")).toBe(false);
    expect(isSameHostOrigin(undefined, "api.x.com")).toBe(false);
    expect(isSameHostOrigin("https://a.com", undefined)).toBe(false);
  });
});
