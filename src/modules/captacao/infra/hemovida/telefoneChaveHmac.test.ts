import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ContatoHmacNaoConfiguradoError } from "../../application/convocacaoConversaPorts.ts";
import { CHAVE_WHATSAPP_VERSAO } from "../../domain/telefone.ts";
import { createTelefoneChaveHmac } from "./telefoneChaveHmac.ts";

const env = (over: Record<string, string> = {}) => ({ HEMOVIDA_CONTATO_HMAC_KEY: "chave-atual", ...over }) as NodeJS.ProcessEnv;
const esperado = (key: string, canonica: string) => createHmac("sha256", key).update(canonica).digest("hex");

describe("telefoneChaveHmac", () => {
  it("HMAC-SHA256 da forma canônica (com e sem o nono dígito dão a MESMA chave); versão do algoritmo", () => {
    const h = createTelefoneChaveHmac(env());
    const com9 = h.calcularChave("5579999998888");
    expect(com9).toEqual({ chave: esperado("chave-atual", "557999998888"), versao: CHAVE_WHATSAPP_VERSAO });
    expect(h.calcularChave("557999998888")).toEqual(com9);
    expect(h.calcularChave("(79) 99999-8888")).toEqual(com9);
    expect(com9!.chave).not.toContain("99998888");
  });

  it("número que não normaliza => null / sem chaves de busca", () => {
    const h = createTelefoneChaveHmac(env());
    expect(h.calcularChave("123")).toBeNull();
    expect(h.chavesBusca("123")).toEqual([]);
  });

  it("rotação: busca com a atual e a anterior; chave nova sempre com a atual", () => {
    const h = createTelefoneChaveHmac(env({ HEMOVIDA_CONTATO_HMAC_KEY_ANTERIOR: "chave-velha" }));
    expect(h.chavesBusca("5579999998888")).toEqual([esperado("chave-atual", "557999998888"), esperado("chave-velha", "557999998888")]);
    expect(h.calcularChave("5579999998888")!.chave).toBe(esperado("chave-atual", "557999998888"));
    expect(createTelefoneChaveHmac(env({ HEMOVIDA_CONTATO_HMAC_KEY_ANTERIOR: "chave-atual" })).chavesBusca("5579999998888")).toHaveLength(1);
  });

  it("não reusa CAPTACAO_PEPPER: sem HEMOVIDA_CONTATO_HMAC_KEY => não configurado e erro específico", () => {
    const h = createTelefoneChaveHmac({ CAPTACAO_PEPPER: "pepper", HEMOVIDA_CONTATO_HMAC_KEY: "  " } as NodeJS.ProcessEnv);
    expect(h.configurado()).toBe(false);
    expect(() => h.calcularChave("5579999998888")).toThrow(ContatoHmacNaoConfiguradoError);
    expect(() => h.chavesBusca("5579999998888")).toThrow(ContatoHmacNaoConfiguradoError);
    expect(createTelefoneChaveHmac(env()).configurado()).toBe(true);
  });
});
