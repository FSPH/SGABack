import { describe, expect, it } from "vitest";
import { assertCanGrant, assertValidCeiling, type CeilingContext } from "./privilegeCeiling.ts";
import { IdentidadeError } from "./errors.ts";

const CATALOG = [
  { key: "app.acessar" }, { key: "cadastros.salas.ler" }, { key: "cadastros.salas.escrever" }, { key: "usuarios.gerir" }, { key: "usuarios.ler" },
  { key: "plataforma.empresas.gerir", platformOnly: true },
];

const ctx = (over: Partial<CeilingContext> = {}): CeilingContext => ({
  catalog: CATALOG,
  teto: ["app.acessar", "cadastros.salas.escrever", "usuarios.gerir"],
  actorPermissions: new Set(["app.acessar", "cadastros.salas.escrever", "cadastros.salas.ler"]),
  actorIsSuperAdmin: false,
  ...over,
});

const catchErr = (fn: () => void): IdentidadeError => {
  try {
    fn();
  } catch (e) {
    return e as IdentidadeError;
  }
  throw new Error("não lançou");
};

describe("assertCanGrant", () => {
  it("concede o que o ator tem e está no teto", () => {
    expect(() => assertCanGrant(["app.acessar", "cadastros.salas.ler"], ctx())).not.toThrow();
  });

  it("chave fora do catálogo => 422 (invalid)", () => {
    const e = catchErr(() => assertCanGrant(["nao.existe"], ctx()));
    expect(e).toMatchObject({ kind: "invalid", code: "UNKNOWN_PERMISSION" });
  });

  it("platformOnly nunca é atribuível (nem pelo super-admin) => 403", () => {
    for (const actorIsSuperAdmin of [false, true]) {
      const e = catchErr(() => assertCanGrant(["plataforma.empresas.gerir"], ctx({ actorIsSuperAdmin, teto: ["plataforma.empresas.gerir"] })));
      expect(e).toMatchObject({ kind: "forbidden", code: "PLATFORM_ONLY_PERMISSION" });
    }
  });

  it("fora do teto => 403 OUTSIDE_CEILING (mesmo para o super-admin)", () => {
    expect(catchErr(() => assertCanGrant(["usuarios.ler"], ctx({ teto: ["app.acessar"], actorPermissions: new Set(["usuarios.ler"]) })))).toMatchObject({ code: "OUTSIDE_CEILING" });
    expect(catchErr(() => assertCanGrant(["usuarios.gerir"], ctx({ teto: ["app.acessar"], actorIsSuperAdmin: true })))).toMatchObject({ code: "OUTSIDE_CEILING" });
  });

  it("ator que não possui a chave => 403 PRIVILEGE_ESCALATION", () => {
    expect(catchErr(() => assertCanGrant(["usuarios.gerir"], ctx()))).toMatchObject({ kind: "forbidden", code: "PRIVILEGE_ESCALATION" });
  });

  it("teto com .escrever cobre o .ler implicado", () => {
    expect(() => assertCanGrant(["cadastros.salas.ler"], ctx({ teto: ["cadastros.salas.escrever"] }))).not.toThrow();
  });

  it("super-admin concede qualquer chave do catálogo dentro do teto, sem precisar 'possuir'", () => {
    expect(() => assertCanGrant(["usuarios.gerir"], ctx({ actorIsSuperAdmin: true, actorPermissions: new Set() }))).not.toThrow();
  });

  it("lista vazia é válida", () => {
    expect(() => assertCanGrant([], ctx())).not.toThrow();
  });
});

describe("assertValidCeiling", () => {
  it("aceita só catálogo não-platformOnly, deduplica e ordena", () => {
    expect(assertValidCeiling(["usuarios.ler", "app.acessar", "usuarios.ler"], CATALOG)).toEqual(["app.acessar", "usuarios.ler"]);
    expect(assertValidCeiling([], CATALOG)).toEqual([]);
  });

  it("rejeita desconhecida e platformOnly (422)", () => {
    expect(catchErr(() => assertValidCeiling(["x.y"], CATALOG))).toMatchObject({ kind: "invalid", code: "INVALID_CEILING" });
    expect(catchErr(() => assertValidCeiling(["plataforma.empresas.gerir"], CATALOG))).toMatchObject({ code: "INVALID_CEILING" });
  });
});

describe("ceilingExempt na concessão", () => {
  it("papel pode receber chave isenta de teto mesmo fora do teto da empresa; chave comum continua negada", () => {
    const c = ctx({ catalog: [...CATALOG, { key: "assinatura.gerir", ceilingExempt: true }, { key: "analytics.ler" }], actorPermissions: new Set(["assinatura.gerir", "analytics.ler"]) });
    expect(() => assertCanGrant(["assinatura.gerir"], c)).not.toThrow();
    expect(() => assertCanGrant(["analytics.ler"], c)).toThrow();
  });
});
