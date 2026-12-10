import { describe, expect, it } from "vitest";
import { effectivePermissions, expandImplications, impliedKeys, type CatalogEntry } from "./effectivePermissions.ts";

const CATALOG: CatalogEntry[] = [
  "app.acessar", "cadastros.salas.ler", "cadastros.salas.escrever", "cadastros.unidades.ler", "cadastros.unidades.escrever",
  "captacao.atendimento", "captacao.agendas.gerir", "captacao.doadores.gerir", "analytics.ler", "analytics.metas.gerir",
  "usuarios.ler", "usuarios.gerir",
].map((key) => ({ key })).concat([{ key: "plataforma.empresas.gerir", platformOnly: true } as CatalogEntry]);
const ALL = CATALOG.filter((c) => !c.platformOnly).map((c) => c.key);
const KEYS = new Set(CATALOG.map((c) => c.key));

const eff = (over: Partial<Parameters<typeof effectivePermissions>[0]> = {}) =>
  effectivePermissions({ catalog: CATALOG, rolePermissions: [], grants: [], denies: [], teto: ALL, isEmpresaAdmin: false, ...over });

describe("implicações", () => {
  it("escrever/gerir implica ler quando a chave .ler existe no catálogo", () => {
    expect(impliedKeys("cadastros.salas.escrever", KEYS)).toEqual(["cadastros.salas.ler"]);
    expect(impliedKeys("usuarios.gerir", KEYS)).toEqual(["usuarios.ler"]);
    expect(impliedKeys("analytics.metas.gerir", KEYS)).toEqual([]); // analytics.metas.ler não existe
    expect(impliedKeys("cadastros.salas.ler", KEYS)).toEqual([]);
  });

  it("captacao.*.gerir implica captacao.atendimento (e só ela)", () => {
    expect(impliedKeys("captacao.agendas.gerir", KEYS)).toEqual(["captacao.atendimento"]);
    expect(impliedKeys("captacao.atendimento", KEYS)).toEqual([]);
    expect(impliedKeys("usuarios.gerir", KEYS)).not.toContain("captacao.atendimento");
  });

  it("expandImplications é o fecho", () => {
    expect([...expandImplications(["captacao.doadores.gerir"], KEYS)].sort()).toEqual(["captacao.atendimento", "captacao.doadores.gerir"]);
  });
});

describe("effectivePermissions", () => {
  it("união de papéis e grants, com implicações", () => {
    expect([...eff({ rolePermissions: ["cadastros.salas.escrever"], grants: ["analytics.ler"] })].sort()).toEqual(["analytics.ler", "cadastros.salas.escrever", "cadastros.salas.ler"]);
  });

  it("deny remove a chave", () => {
    expect(eff({ rolePermissions: ["analytics.ler", "app.acessar"], denies: ["analytics.ler"] }).has("analytics.ler")).toBe(false);
  });

  it("negar .ler derruba .escrever/.gerir que o implicam", () => {
    const r = eff({ rolePermissions: ["cadastros.salas.escrever"], denies: ["cadastros.salas.ler"] });
    expect(r.has("cadastros.salas.ler")).toBe(false);
    expect(r.has("cadastros.salas.escrever")).toBe(false);
  });

  it("negar captacao.atendimento derruba captacao.*.gerir", () => {
    const r = eff({ rolePermissions: ["captacao.agendas.gerir"], denies: ["captacao.atendimento"] });
    expect(r.size).toBe(0);
  });

  it("negar escrever mantém o ler", () => {
    const r = eff({ rolePermissions: ["cadastros.salas.escrever"], denies: ["cadastros.salas.escrever"] });
    expect([...r]).toEqual(["cadastros.salas.ler"]);
  });

  it("interseção com o teto da empresa (e o teto também é fechado por implicação)", () => {
    expect([...eff({ rolePermissions: ["analytics.ler", "app.acessar"], teto: ["app.acessar"] })]).toEqual(["app.acessar"]);
    const r = eff({ rolePermissions: ["cadastros.salas.escrever"], teto: ["cadastros.salas.escrever"] });
    expect([...r].sort()).toEqual(["cadastros.salas.escrever", "cadastros.salas.ler"]);
  });

  it("teto vazio => nada (fail-closed)", () => {
    expect(eff({ rolePermissions: ALL, teto: [] }).size).toBe(0);
    expect(eff({ isEmpresaAdmin: true, teto: [] }).size).toBe(0);
  });

  it("chave fora do catálogo é ignorada e platformOnly nunca entra", () => {
    const r = eff({ rolePermissions: ["inexistente.x", "plataforma.empresas.gerir", "app.acessar"], teto: [...ALL, "plataforma.empresas.gerir"] });
    expect([...r]).toEqual(["app.acessar"]);
    expect(eff({ isEmpresaAdmin: true, teto: [...ALL, "plataforma.empresas.gerir"] }).has("plataforma.empresas.gerir")).toBe(false);
  });

  it("administrador da empresa: todo o catálogo dentro do teto, ainda sujeito a denies", () => {
    const todos = eff({ isEmpresaAdmin: true });
    expect([...todos].sort()).toEqual([...ALL].sort());
    const restrito = eff({ isEmpresaAdmin: true, teto: ["app.acessar", "usuarios.gerir"], denies: ["app.acessar"] });
    expect([...restrito].sort()).toEqual(["usuarios.gerir", "usuarios.ler"]);
  });
});

describe("ceilingExempt (ex.: assinatura.*)", () => {
  const CAT: CatalogEntry[] = [...CATALOG, { key: "assinatura.ler", ceilingExempt: true }, { key: "assinatura.gerir", ceilingExempt: true }, { key: "plataforma.x.gerir", platformOnly: true, ceilingExempt: true } as CatalogEntry];

  it("alcançável mesmo com teto antigo (sem a chave); chaves comuns continuam limitadas pelo teto", () => {
    const e = effectivePermissions({ catalog: CAT, rolePermissions: [], grants: ["assinatura.gerir", "analytics.ler"], denies: [], teto: ["app.acessar"], isEmpresaAdmin: false });
    expect([...e].sort()).toEqual(["assinatura.gerir", "assinatura.ler"]);
  });

  it("admin da empresa recebe assinatura.* com teto vazio; platformOnly nunca entra; deny ainda vale", () => {
    const adm = effectivePermissions({ catalog: CAT, rolePermissions: [], grants: [], denies: [], teto: [], isEmpresaAdmin: true });
    expect([...adm].sort()).toEqual(["assinatura.gerir", "assinatura.ler"]);
    const sem = effectivePermissions({ catalog: CAT, rolePermissions: [], grants: [], denies: ["assinatura.gerir"], teto: [], isEmpresaAdmin: true });
    expect([...sem]).toEqual(["assinatura.ler"]);
  });
});
