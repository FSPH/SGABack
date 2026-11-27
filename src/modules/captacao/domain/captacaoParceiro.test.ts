import { describe, it, expect } from "vitest";
import { LIMITS } from "./captacao.ts";
import {
  PartnerInputSchema,
  PartnerListQuerySchema,
  PartnerUpdateSchema,
  isValidCnpj,
  normalizePartnerName,
} from "./captacaoParceiro.ts";

const VALID_CNPJ = "11222333000181";

describe("normalizePartnerName (chave de unicidade do nome)", () => {
  it("remove acentos, caixa e espaços repetidos/pontas", () => {
    expect(normalizePartnerName("  Hospital  SÃO   Lucas ")).toBe("hospital sao lucas");
    expect(normalizePartnerName("Associação Atlética Ção")).toBe("associacao atletica cao");
    expect(normalizePartnerName("hospital sao lucas")).toBe(normalizePartnerName("HOSPITAL SÃO LUCAS"));
    expect(normalizePartnerName("A\tB\nC")).toBe("a b c");
  });

  it("nunca é maior que o nome (cabe no CHECK name_key)", () => {
    const name = "É".repeat(LIMITS.partner.name.max);
    expect(normalizePartnerName(name).length).toBeLessThanOrEqual(LIMITS.partner.nameKeyMax);
  });
});

describe("isValidCnpj", () => {
  it("aceita CNPJ com dígitos verificadores corretos, com ou sem máscara", () => {
    expect(isValidCnpj(VALID_CNPJ)).toBe(true);
    expect(isValidCnpj("11.222.333/0001-81")).toBe(true);
    expect(isValidCnpj("04.252.011/0001-10")).toBe(true);
  });

  it("recusa tamanho errado, dígitos repetidos e dígito verificador errado", () => {
    expect(isValidCnpj("1122233300018")).toBe(false);
    expect(isValidCnpj("112223330001811")).toBe(false);
    expect(isValidCnpj("00000000000000")).toBe(false);
    expect(isValidCnpj("11111111111111")).toBe(false);
    expect(isValidCnpj("11222333000180")).toBe(false);
    expect(isValidCnpj("11222333000191")).toBe(false);
    expect(isValidCnpj("")).toBe(false);
  });
});

describe("PartnerInputSchema (strict)", () => {
  it("só name é obrigatório; ganha active=true e normaliza espaços do nome", () => {
    const r = PartnerInputSchema.parse({ name: "  Hospital   São Lucas " });
    expect(r.name).toBe("Hospital São Lucas");
    expect(r.active).toBe(true);
    expect(PartnerInputSchema.safeParse({}).success).toBe(false);
  });

  it("nome: 2..120 caracteres", () => {
    expect(PartnerInputSchema.safeParse({ name: "A" }).success).toBe(false);
    expect(PartnerInputSchema.safeParse({ name: "AB" }).success).toBe(true);
    expect(PartnerInputSchema.safeParse({ name: "x".repeat(120) }).success).toBe(true);
    expect(PartnerInputSchema.safeParse({ name: "x".repeat(121) }).success).toBe(false);
  });

  it("campo desconhecido e os que o servidor define (id, nameKey, createdBy) são recusados", () => {
    for (const extra of [{ foo: 1 }, { id: 1 }, { nameKey: "x" }, { createdBy: 1 }, { campaignCount: 0 }]) {
      expect(PartnerInputSchema.safeParse({ name: "Parceiro", ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
  });

  it("CNPJ: só dígitos gravados, dígitos verificadores validados; em branco vira null", () => {
    expect(PartnerInputSchema.parse({ name: "P1", cnpj: "11.222.333/0001-81" }).cnpj).toBe(VALID_CNPJ);
    expect(PartnerInputSchema.parse({ name: "P1", cnpj: "  " }).cnpj).toBeNull();
    for (const cnpj of ["11.222.333/0001-80", "abc", "123", "11111111111111"]) {
      const r = PartnerInputSchema.safeParse({ name: "P1", cnpj });
      expect(r.success, cnpj).toBe(false);
      expect(!r.success && r.error.issues[0].message).toBe("CNPJ inválido");
    }
  });

  it("logo só https, sem credenciais, gravado normalizado", () => {
    const url = (logoUrl: string) => PartnerInputSchema.safeParse({ name: "P1", logoUrl }).success;
    expect(url("https://cdn.example/logo.png")).toBe(true);
    for (const bad of ["http://cdn.example/a.png", "javascript:alert(1)", "https://u:p@x.example/a", "https:x.example"]) expect(url(bad), bad).toBe(false);
    expect(PartnerInputSchema.parse({ name: "P1", logoUrl: "HTTPS://CDN.Example/Logo.png" }).logoUrl).toBe("https://cdn.example/Logo.png");
  });

  it("coordenador opcional: nome 2..120, e-mail minúsculo válido, telefone válido; em branco vira null", () => {
    const r = PartnerInputSchema.parse({
      name: "P1",
      coordinatorName: " Ana Souza ",
      coordinatorEmail: " ANA@Example.COM ",
      coordinatorPhone: "(11) 99999-0000",
    });
    expect(r).toMatchObject({ coordinatorName: "Ana Souza", coordinatorEmail: "ana@example.com", coordinatorPhone: "(11) 99999-0000" });
    expect(PartnerInputSchema.parse({ name: "P1", coordinatorName: "  ", coordinatorEmail: "", coordinatorPhone: "" })).toMatchObject({
      coordinatorName: null,
      coordinatorEmail: null,
      coordinatorPhone: null,
    });
    expect(PartnerInputSchema.safeParse({ name: "P1", coordinatorName: "A" }).success).toBe(false);
    expect(PartnerInputSchema.safeParse({ name: "P1", coordinatorName: "x".repeat(121) }).success).toBe(false);
    expect(PartnerInputSchema.safeParse({ name: "P1", coordinatorEmail: "x" }).success).toBe(false);
    expect(PartnerInputSchema.safeParse({ name: "P1", coordinatorPhone: "abc" }).success).toBe(false);
  });

  it("endereço com as mesmas regras da campanha: UF 2 letras, CEP 8 dígitos sem máscara, limites de tamanho", () => {
    const r = PartnerInputSchema.parse({ name: "P1", state: "sp", zip: "01310-100", city: "  ", addressComplement: " Sala 2 " });
    expect(r).toMatchObject({ state: "SP", zip: "01310100", city: null, addressComplement: "Sala 2" });
    expect(PartnerInputSchema.safeParse({ name: "P1", state: "SPP" }).success).toBe(false);
    expect(PartnerInputSchema.safeParse({ name: "P1", zip: "123" }).success).toBe(false);
    const P = LIMITS.partner;
    for (const f of ["addressLine", "addressNumber", "addressComplement", "district", "city"] as const) {
      expect(PartnerInputSchema.safeParse({ name: "P1", [f]: "x".repeat(P[f]) }).success, f).toBe(true);
      expect(PartnerInputSchema.safeParse({ name: "P1", [f]: "x".repeat(P[f] + 1) }).success, f).toBe(false);
    }
  });
});

describe("PartnerUpdateSchema (parcial)", () => {
  it("campo ausente não muda, null limpa opcionais e active é aceito", () => {
    expect(PartnerUpdateSchema.parse({})).toEqual({});
    expect(PartnerUpdateSchema.parse({ cnpj: null, active: false })).toEqual({ cnpj: null, active: false });
    expect(PartnerUpdateSchema.safeParse({ name: "A" }).success).toBe(false);
    expect(PartnerUpdateSchema.safeParse({ nameKey: "x" }).success).toBe(false);
    expect(PartnerUpdateSchema.safeParse({ active: "yes" }).success).toBe(false);
  });
});

describe("PartnerListQuerySchema", () => {
  it("defaults de paginação, active como boolean e q aparada", () => {
    expect(PartnerListQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(PartnerListQuerySchema.parse({ q: "  sao ", active: "false", page: "2", limit: "50" })).toEqual({ q: "sao", active: false, page: 2, limit: 50 });
    expect(PartnerListQuerySchema.parse({ active: "true" }).active).toBe(true);
  });

  it("recusa parâmetro desconhecido, active inválido, q curta e limit acima do máximo", () => {
    expect(PartnerListQuerySchema.safeParse({ foo: "1" }).success).toBe(false);
    expect(PartnerListQuerySchema.safeParse({ active: "maybe" }).success).toBe(false);
    expect(PartnerListQuerySchema.safeParse({ q: "a" }).success).toBe(false);
    expect(PartnerListQuerySchema.safeParse({ limit: String(LIMITS.partner.pageMax + 1) }).success).toBe(false);
  });
});
