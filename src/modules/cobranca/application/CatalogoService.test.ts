import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCobrancaHarness, FakeUnitOfWork, testRegistro, type CobrancaHarness } from "../../../test/cobrancaFakes.ts";
import { CatalogoService } from "./CatalogoService.ts";

let h: CobrancaHarness;
const svc = () => h.cobranca.services.catalogo;
const ATOR = 7;

beforeEach(() => {
  h = createCobrancaHarness();
});

const novo = (over: Record<string, unknown> = {}) => ({ code: "analytics", nome: "Analytics", permissionModules: ["analytics.ler"], ...over }) as Parameters<ReturnType<typeof svc>["criar"]>[1];

describe("CatalogoService.criar", () => {
  it("cria o módulo (code e nome normalizados), com defaults, e audita ator/ação na mesma operação", async () => {
    const m = await svc().criar(ATOR, novo({ code: " analytics ", nome: "  Analytics  ", descricao: "  ", motivo: "novo produto" }));
    expect(m).toMatchObject({ code: "analytics", nome: "Analytics", descricao: null, ativo: true, ordem: 0, permissionModules: ["analytics.ler"] });
    expect(h.store.audit).toEqual([
      expect.objectContaining({ empresaId: null, actorUserId: ATOR, action: "modulo.criado", motivo: "novo produto", details: expect.objectContaining({ code: "analytics" }) }),
    ]);
  });

  it.each(["Analytics", "1abc", "a", "com-hifen", ""])("code inválido (%j) => 400 INVALID_CODE", async (code) => {
    await expect(svc().criar(ATOR, novo({ code }))).rejects.toMatchObject({ kind: "validation", code: "INVALID_CODE" });
  });

  it.each(["identidade", "cobranca", "nucleo"])("code reservado do Núcleo (%s) => 422", async (code) => {
    await expect(svc().criar(ATOR, novo({ code }))).rejects.toMatchObject({ kind: "invalid", code: "RESERVED_CODE" });
  });

  it("code repetido => 409 e nada é auditado", async () => {
    await svc().criar(ATOR, novo());
    await expect(svc().criar(ATOR, novo())).rejects.toMatchObject({ kind: "conflict", code: "MODULO_CODE_IN_USE" });
    expect(h.store.audit).toHaveLength(1);
  });

  it("chaves de permissão: inexistente, do Núcleo e platformOnly => 422 com os problemas", async () => {
    const e = await svc().criar(ATOR, novo({ permissionModules: ["nao.existe", "usuarios.ler", "plataforma.cobranca.gerir"] })).catch((x) => x);
    expect(e).toMatchObject({ kind: "invalid", code: "INVALID_PERMISSION_KEYS" });
    expect(e.message).toContain("nao.existe");
    expect(e.message).toContain("Núcleo");
    expect(e.message).toContain("plataforma");
    expect(h.store.modulos).toHaveLength(0);
  });

  it("valida nome (2..80), descrição (<=500) e ordem (0..9999)", async () => {
    await expect(svc().criar(ATOR, novo({ nome: "x" }))).rejects.toMatchObject({ code: "INVALID_NAME" });
    await expect(svc().criar(ATOR, novo({ nome: "x".repeat(81) }))).rejects.toMatchObject({ code: "INVALID_NAME" });
    await expect(svc().criar(ATOR, novo({ descricao: "d".repeat(501) }))).rejects.toMatchObject({ code: "INVALID_DESCRIPTION" });
    await expect(svc().criar(ATOR, novo({ ordem: -1 }))).rejects.toMatchObject({ code: "INVALID_ORDER" });
    await expect(svc().criar(ATOR, novo({ ordem: 10_000 }))).rejects.toMatchObject({ code: "INVALID_ORDER" });
    await expect(svc().criar(ATOR, novo({ ordem: 1.5 }))).rejects.toMatchObject({ code: "INVALID_ORDER" });
  });
});

describe("CatalogoService.atualizar / listar / obter", () => {
  it("atualiza só os campos informados (code é imutável), audita antes/depois", async () => {
    const m = await svc().criar(ATOR, novo({ ordem: 5 }));
    const r = await svc().atualizar(ATOR, m.id, { nome: "Analytics Pro", ativo: false, descricao: "Indicadores" });
    expect(r).toMatchObject({ code: "analytics", nome: "Analytics Pro", ativo: false, descricao: "Indicadores", ordem: 5 });
    expect(h.store.audit.at(-1)).toMatchObject({
      action: "modulo.atualizado", actorUserId: ATOR, empresaId: null,
      details: { moduloId: m.id, campos: ["nome", "descricao", "ativo"], antes: { nome: "Analytics", ativo: true, descricao: null }, depois: { nome: "Analytics Pro", ativo: false, descricao: "Indicadores" } },
    });
  });

  it("troca as chaves (validadas) e a ordem", async () => {
    const m = await svc().criar(ATOR, novo());
    expect(await svc().atualizar(ATOR, m.id, { permissionModules: ["analytics.exportar"], ordem: 3 })).toMatchObject({ permissionModules: ["analytics.exportar"], ordem: 3 });
    await expect(svc().atualizar(ATOR, m.id, { permissionModules: ["usuarios.ler"] })).rejects.toMatchObject({ code: "INVALID_PERMISSION_KEYS" });
  });

  it("corpo vazio => 400; módulo inexistente => 404 (sem auditar)", async () => {
    const m = await svc().criar(ATOR, novo());
    await expect(svc().atualizar(ATOR, m.id, {})).rejects.toMatchObject({ kind: "validation" });
    await expect(svc().atualizar(ATOR, 999, { nome: "Novo nome" })).rejects.toMatchObject({ kind: "not_found" });
    expect(h.store.audit).toHaveLength(1);
  });

  it("listar ordena por ordem e traz o preço atual; obter 404", async () => {
    const b = await svc().criar(ATOR, novo({ code: "bbb", ordem: 2 }));
    const a = await svc().criar(ATOR, novo({ code: "aaa", ordem: 1 }));
    await svc().novoPreco(ATOR, a.id, { amountCents: 9900, motivo: "tabela 2027" });
    const lista = await svc().listar();
    expect(lista.map((m) => m.code)).toEqual(["aaa", "bbb"]);
    expect(lista[0].precoAtual).toMatchObject({ amountCents: 9900, isCurrent: true });
    expect(lista[1].precoAtual).toBeNull();
    expect((await svc().obter(b.id)).code).toBe("bbb");
    await expect(svc().obter(404)).rejects.toMatchObject({ kind: "not_found" });
  });
});

describe("CatalogoService.novoPreco (versionado e imutável)", () => {
  it("primeira versão e nova versão: a anterior perde is_current, continua no histórico e nada dela é reescrito", async () => {
    const m = await svc().criar(ATOR, novo());
    const v1 = await svc().novoPreco(ATOR, m.id, { amountCents: 9900, motivo: "lançamento" });
    const v2 = await svc().novoPreco(ATOR, m.id, { amountCents: 12900, motivo: "reajuste anual" });
    expect(v2).toMatchObject({ amountCents: 12900, isCurrent: true, currency: "brl", interval: "month", createdBy: ATOR, motivo: "reajuste anual" });
    const hist = await svc().listarPrecos(m.id);
    expect(hist.map((p) => [p.id, p.amountCents, p.isCurrent])).toEqual([[v2.id, 12900, true], [v1.id, 9900, false]]);
    expect(hist.filter((p) => p.isCurrent)).toHaveLength(1);
    expect(h.store.audit.at(-1)).toMatchObject({ action: "preco.criado", motivo: "reajuste anual", details: { de: 9900, para: 12900, precoId: v2.id } });
  });

  it("preço igual ao corrente => 409 PRECO_IGUAL", async () => {
    const m = await svc().criar(ATOR, novo());
    await svc().novoPreco(ATOR, m.id, { amountCents: 9900, motivo: "lançamento" });
    await expect(svc().novoPreco(ATOR, m.id, { amountCents: 9900, motivo: "de novo" })).rejects.toMatchObject({ kind: "conflict", code: "PRECO_IGUAL" });
    expect(await svc().listarPrecos(m.id)).toHaveLength(1);
  });

  it.each([0, -1, 9.9, 100_000_000])("centavos inválidos (%s) => 400 INVALID_PRICE", async (amountCents) => {
    const m = await svc().criar(ATOR, novo());
    await expect(svc().novoPreco(ATOR, m.id, { amountCents, motivo: "teste" })).rejects.toMatchObject({ kind: "validation", code: "INVALID_PRICE" });
  });

  it.each([null, "", "  ", "ab", "x".repeat(301)])("motivo obrigatório (%j) => 400 MOTIVO_REQUIRED", async (motivo) => {
    const m = await svc().criar(ATOR, novo());
    await expect(svc().novoPreco(ATOR, m.id, { amountCents: 9900, motivo })).rejects.toMatchObject({ code: "MOTIVO_REQUIRED" });
  });

  it("módulo inexistente => 404; histórico de módulo inexistente => 404", async () => {
    await expect(svc().novoPreco(ATOR, 5, { amountCents: 100, motivo: "teste" })).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().listarPrecos(5)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("falha na auditoria desfaz a nova versão e a aposentadoria da anterior (mesma transação)", async () => {
    const m = await svc().criar(ATOR, novo());
    await svc().novoPreco(ATOR, m.id, { amountCents: 9900, motivo: "lançamento" });
    const uow = new FakeUnitOfWork(h.store);
    vi.spyOn(uow, "repos", "get").mockReturnValue({ ...h.uow.repos, auditoria: { record: async () => { throw new Error("falha ao auditar"); } } });
    const comFalha = new CatalogoService(uow, testRegistro);
    await expect(comFalha.novoPreco(ATOR, m.id, { amountCents: 12900, motivo: "reajuste" })).rejects.toThrow("falha ao auditar");
    expect((await svc().listarPrecos(m.id)).map((p) => [p.amountCents, p.isCurrent])).toEqual([[9900, true]]);
  });

  it("corrida: outra versão corrente já inserida => 409 PRECO_CONCORRENTE (índice parcial único)", async () => {
    const m = await svc().criar(ATOR, novo());
    await expect(h.uow.repos.catalogo.criarPreco({ moduloId: m.id, amountCents: 100, motivo: "a", createdBy: null })).resolves.toBeDefined();
    await expect(h.uow.repos.catalogo.criarPreco({ moduloId: m.id, amountCents: 200, motivo: "b", createdBy: null })).rejects.toMatchObject({ code: "PRECO_CONCORRENTE" });
  });
});
