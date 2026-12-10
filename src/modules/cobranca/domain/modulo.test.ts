import { describe, expect, it } from "vitest";
import { CODES_RESERVADOS, MODULO_CODE_PATTERN, problemasDasChaves } from "./modulo.ts";
import { TEST_REGISTRO } from "../../../test/cobrancaFakes.ts";

describe("problemasDasChaves", () => {
  it("aceita chaves de módulos de negócio", () => {
    expect(problemasDasChaves(["app.acessar", "analytics.ler"], TEST_REGISTRO)).toEqual([]);
    expect(problemasDasChaves([], TEST_REGISTRO)).toEqual([]);
  });

  it("acusa inexistente, Núcleo (identidade/cobranca), platformOnly e repetida", () => {
    const p = problemasDasChaves(["nao.existe", "usuarios.ler", "assinatura.ler", "plataforma.empresas.gerir", "app.acessar", "app.acessar"], TEST_REGISTRO);
    expect(p).toEqual([
      "nao.existe: não existe no catálogo de permissões",
      "usuarios.ler: pertence ao Núcleo (sempre livre)",
      "assinatura.ler: pertence ao Núcleo (sempre livre)",
      "plataforma.empresas.gerir: permissão só de plataforma",
      "app.acessar: repetida",
    ]);
  });
});

describe("code do módulo", () => {
  it.each(["chamada", "analytics", "mod_2", "ab"])("aceita %s", (c) => expect(MODULO_CODE_PATTERN.test(c)).toBe(true));
  it.each(["A", "a", "1abc", "com-hifen", "Chamada", "x".repeat(41), ""])("rejeita %j", (c) => expect(MODULO_CODE_PATTERN.test(c)).toBe(false));
  it("reserva o Núcleo", () => expect(CODES_RESERVADOS).toEqual(["identidade", "cobranca", "nucleo"]));
});
