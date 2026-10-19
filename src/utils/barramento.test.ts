import { describe, it, expect, vi, afterEach } from "vitest";
import { getTokenFromCookie, getBarramentoBaseUrl, requestBarramentoValidation, isValidToken, fetchBarramento } from "./barramento.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("barramento helpers", () => {
  it("getTokenFromCookie extrai auth_token e tolera ausência", () => {
    expect(getTokenFromCookie("a=1; auth_token=abc; b=2")).toBe("abc");
    expect(getTokenFromCookie("a=1")).toBeUndefined();
    expect(getTokenFromCookie(null)).toBeUndefined();
    expect(getTokenFromCookie("auth_token=")).toBeUndefined();
  });

  it("getBarramentoBaseUrl remove barra final", () => {
    process.env.URL_AUTH_BARRAMENTO = "http://x.local//";
    expect(getBarramentoBaseUrl()).toBe("http://x.local");
    delete process.env.URL_AUTH_BARRAMENTO;
    expect(getBarramentoBaseUrl()).toBeUndefined();
  });

  it("requestBarramentoValidation chama /auth/validar com o cookie e headers extras", async () => {
    process.env.URL_AUTH_BARRAMENTO = "http://x.local";
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);

    await requestBarramentoValidation("tok", { "x-request-id": "1" });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://x.local/auth/validar",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Cookie: "auth_token=tok", "x-request-id": "1" }),
      })
    );
  });

  it("requestBarramentoValidation lança quando a URL não está configurada", async () => {
    delete process.env.URL_AUTH_BARRAMENTO;
    await expect(requestBarramentoValidation("tok")).rejects.toThrow();
  });

  it("isValidToken rejeita caracteres que permitiriam injeção no header Cookie", () => {
    expect(isValidToken("a.b-c_d~e+f/g=")).toBe(true);
    expect(isValidToken("abc; admin=1")).toBe(false);
    expect(isValidToken("abc\r\nX: y")).toBe(false);
    expect(isValidToken("")).toBe(false);
    expect(isValidToken(undefined)).toBe(false);
  });

  it("fetchBarramento envia signal de timeout e recusa token inválido sem chamar fetch", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);

    await fetchBarramento("http://x.local/a", "tok");
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);

    await expect(fetchBarramento("http://x.local/a", "bad;tok")).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
