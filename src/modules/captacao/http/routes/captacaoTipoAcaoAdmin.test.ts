import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, tipoAcaoRow } from "../../../../test/captacaoFixtures.ts";

// Admin dos tipos de ação (rotas + service + domínio). Auth simulada aqui; RBAC real em captacaoTipoAcaoAdmin.rbac.test.ts.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({
  default: async (c: any, next: any) => {
    c.set("user", { id: 42 });
    await next();
  },
}));
vi.mock("../../../../platform/auth/requireAdmin.ts", () => ({ default: async (_c: any, next: any) => next() }));
vi.mock("../captacaoAuth.ts", () => ({
  requireCaptacao: async (_c: any, next: any) => next(),
  requireCaptacaoByLevel: () => async (c: any, next: any) => {
    c.set("captacaoLevel", "gestao");
    await next();
  },
}));
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const service = await import("../../application/captacaoTipoAcaoAdmin.ts");

const BASE = "/api/admin/captacao";

function call(method: string, path: string, body?: unknown) {
  const a = new Hono();
  a.route(BASE, captacaoAdmin);
  a.onError(errorHandler);
  return a.request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);
const lastUpdate = () => prismaMock.captacaoTipoAcao.update.mock.calls.at(-1)[0].data;
const prismaErr = (code: string, message = "x") => Object.assign(new Error(message), { code });

beforeEach(() => {
  prismaMock = createPrismaMock();
  vi.spyOn(console, "error").mockImplementation(() => {});
  prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(tipoAcaoRow());
  prismaMock.captacaoTipoAcao.findMany.mockResolvedValue([]);
  prismaMock.captacaoTipoAcao.create.mockImplementation(async ({ data }: any) => ({ ...tipoAcaoRow(), id: 9, ...data, _count: { campanhas: 0 } }));
  prismaMock.captacaoTipoAcao.update.mockImplementation(async ({ data }: any) => ({ ...tipoAcaoRow(), ...data }));
  prismaMock.captacaoCampanha.count.mockResolvedValue(0);
});

afterEach(() => vi.restoreAllMocks());

describe("GET /tipos-acao", () => {
  it("lista todos (inclusive inativos) com campaignCount, ordenados por nome", async () => {
    prismaMock.captacaoTipoAcao.findMany.mockResolvedValue([
      tipoAcaoRow({ id: 1, nome: "Campanha online", nomeKey: "campanha online", _count: { campanhas: 3 } }),
      tipoAcaoRow({ id: 2, ativo: false }),
    ]);
    const res = await call("GET", "/tipos-acao");
    expect(res.status).toBe(200);
    const args = prismaMock.captacaoTipoAcao.findMany.mock.calls[0][0];
    expect(args.where).toBeUndefined();
    expect(args.orderBy).toEqual([{ nomeKey: "asc" }, { id: "asc" }]);
    const body = await res.json();
    expect(body.total).toBe(2);
    expect(body.items[0]).toEqual({
      id: 1,
      nome: "Campanha online",
      descricao: tipoAcaoRow().descricao,
      ativo: true,
      campaignCount: 3,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
    expect(body.items[1]).toMatchObject({ ativo: false, campaignCount: 0 });
    expect(body.items[0]).not.toHaveProperty("nomeKey");
  });
});

describe("POST /tipos-acao", () => {
  it("201: grava a chave normalizada, ativo por padrão, e audita só o id", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(null);
    const res = await call("POST", "/tipos-acao", { nome: "  Feira   de SAÚDE ", descricao: "Parceria com a prefeitura" });
    expect(res.status).toBe(201);
    expect(prismaMock.captacaoTipoAcao.create.mock.calls[0][0].data).toEqual({
      nome: "Feira de SAÚDE",
      nomeKey: "feira de saude",
      descricao: "Parceria com a prefeitura",
      ativo: true,
    });
    expect(await res.json()).toMatchObject({ id: 9, nome: "Feira de SAÚDE", ativo: true, campaignCount: 0 });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "CREATE_ACTION_TYPE", userId: 42, details: { actionTypeId: 9 } })]);
    expect(JSON.stringify(auditRows())).not.toMatch(/Feira|prefeitura/);
  });

  it("descrição em branco vira null; só o nome é obrigatório", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(null);
    expect((await call("POST", "/tipos-acao", { nome: "Novo tipo", descricao: "   " })).status).toBe(201);
    expect(prismaMock.captacaoTipoAcao.create.mock.calls[0][0].data.descricao).toBeNull();
  });

  it("409 ACTION_TYPE_CONFLICT com o existente quando o nome (sem acento/caixa/espaços) já existe", async () => {
    const res = await call("POST", "/tipos-acao", { nome: "MUTIRÃO " });
    expect(prismaMock.captacaoTipoAcao.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { empresaOperadoraId_nomeKey: { empresaOperadoraId: 1, nomeKey: "mutirao" } } }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "ACTION_TYPE_CONFLICT", fields: { nome: expect.any(String) }, existing: { id: 2, nome: "Mutirão" } });
    expect(prismaMock.captacaoTipoAcao.create).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("corrida pega pelo UNIQUE (P2002) => 409 com o existente, sem vazar o erro do driver", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValueOnce(null).mockResolvedValue(tipoAcaoRow({ id: 5, nome: "Feira", nomeKey: "feira" }));
    prismaMock.captacaoTipoAcao.create.mockRejectedValue(prismaErr("P2002", "Unique constraint failed on nome_key"));
    const res = await call("POST", "/tipos-acao", { nome: "Feira" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "ACTION_TYPE_CONFLICT", existing: { id: 5 } });
  });

  it("P2002 sem o existente relido relança o erro original (500)", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(null);
    prismaMock.captacaoTipoAcao.create.mockRejectedValue(prismaErr("P2002"));
    expect((await call("POST", "/tipos-acao", { nome: "Feira" })).status).toBe(500);
  });

  it("400 para nome ausente/curto/longo, campo desconhecido (id, nomeKey) e descrição acima do limite", async () => {
    for (const body of [{}, { nome: "a" }, { nome: "x".repeat(61) }, { nome: "Ok", id: 1 }, { nome: "Ok", nomeKey: "ok" }, { nome: "Ok", descricao: "x".repeat(301) }, { nome: "Ok", ativo: "sim" }]) {
      expect((await call("POST", "/tipos-acao", body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
    expect(prismaMock.captacaoTipoAcao.create).not.toHaveBeenCalled();
  });

  it("auditoria é fail-closed: sem trilha, a transação cai e a resposta é 500", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(null);
    prismaMock.captacaoAuditLog.createMany.mockRejectedValue(new Error("db down"));
    expect((await call("POST", "/tipos-acao", { nome: "Novo tipo" })).status).toBe(500);
  });
});

describe("PATCH /tipos-acao/:id", () => {
  it("renomear: regrava a chave, audita UPDATE_ACTION_TYPE só com NOMES dos campos", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockImplementation(async ({ where }: any) => (where.id === 2 ? tipoAcaoRow() : null));
    const res = await call("PATCH", "/tipos-acao/2", { nome: "Mutirão de verão", descricao: null });
    expect(res.status).toBe(200);
    expect(lastUpdate()).toEqual({ nome: "Mutirão de verão", nomeKey: "mutirao de verao", descricao: null });
    expect(auditRows()).toEqual([
      expect.objectContaining({ action: "UPDATE_ACTION_TYPE", userId: 42, details: { actionTypeId: 2, fields: ["descricao", "nome"] } }),
    ]);
    expect(JSON.stringify(auditRows())).not.toMatch(/verão/);
  });

  it("desativar e reativar: audita SET_ACTION_TYPE_ACTIVE (id + active), sem UPDATE quando só o ativo muda", async () => {
    const res = await call("PATCH", "/tipos-acao/2", { ativo: false });
    expect(res.status).toBe(200);
    expect(lastUpdate()).toEqual({ ativo: false });
    expect(await res.json()).toMatchObject({ id: 2, ativo: false });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "SET_ACTION_TYPE_ACTIVE", details: { actionTypeId: 2, active: false } })]);

    prismaMock.captacaoAuditLog.createMany.mockClear();
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(tipoAcaoRow({ ativo: false }));
    await call("PATCH", "/tipos-acao/2", { ativo: true });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "SET_ACTION_TYPE_ACTIVE", details: { actionTypeId: 2, active: true } })]);
  });

  it("nome + ativo juntos geram as duas auditorias", async () => {
    await call("PATCH", "/tipos-acao/2", { nome: "Outro nome", ativo: false });
    expect(auditRows().map((r: any) => r.action)).toEqual(["UPDATE_ACTION_TYPE", "SET_ACTION_TYPE_ACTIVE"]);
  });

  it("corpo vazio ou sem mudança (mesmo ativo, mesma chave de nome) é no-op: não grava nem audita", async () => {
    expect((await call("PATCH", "/tipos-acao/2", {})).status).toBe(200);
    expect((await call("PATCH", "/tipos-acao/2", { ativo: true })).status).toBe(200);
    expect(prismaMock.captacaoTipoAcao.update).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("mudar só a caixa/acento do próprio nome não conflita consigo mesmo", async () => {
    const res = await call("PATCH", "/tipos-acao/2", { nome: "MUTIRÃO" });
    expect(res.status).toBe(200);
    expect(lastUpdate()).toMatchObject({ nome: "MUTIRÃO", nomeKey: "mutirao" });
  });

  it("409 ACTION_TYPE_CONFLICT ao renomear para o nome de OUTRO tipo", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 2 ? tipoAcaoRow() : where.empresaOperadoraId_nomeKey?.nomeKey === "campanha online" ? tipoAcaoRow({ id: 3, nome: "Campanha online", nomeKey: "campanha online" }) : null,
    );
    const res = await call("PATCH", "/tipos-acao/2", { nome: "Campanha Online" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "ACTION_TYPE_CONFLICT", existing: { id: 3 } });
    expect(prismaMock.captacaoTipoAcao.update).not.toHaveBeenCalled();
  });

  it("404 para tipo inexistente (antes e durante a gravação) e 400 para corpo inválido/id inválido", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(null);
    expect((await call("PATCH", "/tipos-acao/77", { ativo: false })).status).toBe(404);
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(tipoAcaoRow());
    prismaMock.captacaoTipoAcao.update.mockRejectedValue(prismaErr("P2025"));
    expect((await call("PATCH", "/tipos-acao/2", { ativo: false })).status).toBe(404);
    expect((await call("PATCH", "/tipos-acao/2", { nome: "a" })).status).toBe(400);
    expect((await call("PATCH", "/tipos-acao/2", { nomeKey: "x" })).status).toBe(400);
    expect((await call("PATCH", "/tipos-acao/abc", { ativo: false })).status).toBe(400);
  });

  it("corrida pega pelo UNIQUE (P2002) => 409", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 2 ? tipoAcaoRow() : where.empresaOperadoraId_nomeKey ? (prismaMock.raced ? tipoAcaoRow({ id: 3, nomeKey: "feira" }) : null) : null,
    );
    prismaMock.captacaoTipoAcao.update.mockImplementation(async () => {
      prismaMock.raced = true;
      throw prismaErr("P2002");
    });
    expect((await call("PATCH", "/tipos-acao/2", { nome: "Feira" })).status).toBe(409);
  });
});

describe("DELETE /tipos-acao/:id", () => {
  it("sem campanhas: exclui e audita DELETE_ACTION_TYPE só com o id", async () => {
    const res = await call("DELETE", "/tipos-acao/2");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(prismaMock.captacaoTipoAcao.delete).toHaveBeenCalledWith({ where: { id: 2 } });
    expect(auditRows()).toEqual([expect.objectContaining({ action: "DELETE_ACTION_TYPE", userId: 42, details: { actionTypeId: 2 } })]);
  });

  it("em uso: 409 TYPE_IN_USE com a contagem, sem excluir nem auditar", async () => {
    prismaMock.captacaoCampanha.count.mockResolvedValue(4);
    const res = await call("DELETE", "/tipos-acao/2");
    expect(prismaMock.captacaoCampanha.count).toHaveBeenCalledWith({ where: { actionTypeId: 2 } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "TYPE_IN_USE", campaignCount: 4 });
    expect(prismaMock.captacaoTipoAcao.delete).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("campanha criada entre a contagem e o DELETE (FK RESTRICT, P2003) => 409 TYPE_IN_USE", async () => {
    prismaMock.captacaoCampanha.count.mockResolvedValueOnce(0).mockResolvedValue(1);
    prismaMock.captacaoTipoAcao.delete.mockRejectedValue(prismaErr("P2003"));
    const res = await call("DELETE", "/tipos-acao/2");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "TYPE_IN_USE", campaignCount: 1 });
  });

  it("404 (inexistente ou apagado no meio) e 400 para id inválido; outros erros propagam", async () => {
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(null);
    expect((await call("DELETE", "/tipos-acao/77")).status).toBe(404);
    prismaMock.captacaoTipoAcao.findUnique.mockResolvedValue(tipoAcaoRow());
    prismaMock.captacaoTipoAcao.delete.mockRejectedValue(prismaErr("P2025"));
    expect((await call("DELETE", "/tipos-acao/2")).status).toBe(404);
    expect((await call("DELETE", "/tipos-acao/0")).status).toBe(400);
    prismaMock.captacaoTipoAcao.delete.mockRejectedValue(new Error("boom"));
    expect((await call("DELETE", "/tipos-acao/2")).status).toBe(500);
  });
});

describe("authz em duas camadas: o service também recusa o nível atendimento", () => {
  const attendance = { userId: 5, now: NOW, level: "atendimento" as const };

  it("403 MANAGEMENT_ONLY em todas as operações, sem tocar no banco", async () => {
    const ops: Array<() => Promise<unknown>> = [
      () => service.listActionTypes(attendance),
      () => service.createActionType({ nome: "Novo" }, attendance),
      () => service.updateActionType(2, { ativo: false }, attendance),
      () => service.deleteActionType(2, attendance),
    ];
    for (const op of ops) await expect(op()).rejects.toMatchObject({ status: 403, code: "MANAGEMENT_ONLY" });
    expect(prismaMock.captacaoTipoAcao.findMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoTipoAcao.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});
