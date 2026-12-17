import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { hemovidaConvocacaoRepository: repo } = await import("./HemovidaConvocacaoRepository.ts");

const NOW = new Date("2026-12-17T12:00:00.000Z");
const EMPRESA = 4;

/** SQL (placeholders) + valores de uma chamada do tag `$queryRaw`. */
function rawCall(i = 0) {
  const [strings, ...values] = prismaMock.$queryRaw.mock.calls[i];
  const q = Prisma.sql(strings, ...values);
  return { sql: q.sql, values: q.values };
}

beforeEach(() => {
  prismaMock = createPrismaMock();
  prismaMock.$queryRaw = vi.fn(async () => []);
});

describe("HemovidaConvocacaoRepository", () => {
  it("criarLote: convocação + envios na mesma transação; total = nº de envios", async () => {
    prismaMock.hemovidaConvocacao.create.mockResolvedValue({ id: 11 });
    prismaMock.hemovidaConvocacaoEnvio.createMany.mockResolvedValue({ count: 2 });
    const conv = {
      empresaOperadoraId: EMPRESA,
      tipoSanguineo: "A+",
      situacaoEstoque: "CRITICO" as const,
      quantidadeEstoque: 3,
      modo: "TODOS" as const,
      template: "t",
      criadoPorUserId: null,
    };
    const r = await repo.criarLote(conv, [
      { registro: "1", telefone: "551", texto: "a" },
      { registro: "2", telefone: "552", texto: "b" },
    ]);
    expect(r).toEqual({ id: 11 });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.hemovidaConvocacao.create).toHaveBeenCalledWith({ data: { ...conv, totalDestinatarios: 2 }, select: { id: true } });
    expect(prismaMock.hemovidaConvocacaoEnvio.createMany).toHaveBeenCalledWith({
      data: [
        { convocacaoId: 11, empresaOperadoraId: EMPRESA, registro: "1", telefone: "551", texto: "a" },
        { convocacaoId: 11, empresaOperadoraId: EMPRESA, registro: "2", telefone: "552", texto: "b" },
      ],
    });
  });

  it("convocadosDesde: registros distintos não falhos desde a data, da empresa", async () => {
    prismaMock.hemovidaConvocacaoEnvio.findMany.mockResolvedValue([{ registro: "1" }, { registro: "2" }]);
    expect(await repo.convocadosDesde(EMPRESA, NOW)).toEqual(new Set(["1", "2"]));
    expect(prismaMock.hemovidaConvocacaoEnvio.findMany).toHaveBeenCalledWith({
      where: { empresaOperadoraId: EMPRESA, createdAt: { gte: NOW }, status: { in: ["PENDING", "SENDING", "SENT"] } },
      select: { registro: true },
      distinct: ["registro"],
    });
  });

  it("listar: paginado, mais recentes primeiro, com contadores por status", async () => {
    prismaMock.hemovidaConvocacao.count.mockResolvedValue(21);
    prismaMock.hemovidaConvocacao.findMany.mockResolvedValue([{ id: 5 }, { id: 6 }]);
    prismaMock.hemovidaConvocacaoEnvio.groupBy.mockResolvedValue([
      { convocacaoId: 5, status: "SENT", _count: { _all: 3 } },
      { convocacaoId: 5, status: "FAILED", _count: { _all: 1 } },
      { convocacaoId: 6, status: "PENDING", _count: { _all: 2 } },
    ]);
    const r = await repo.listar(EMPRESA, 1, 10);
    expect(r.total).toBe(21);
    expect(r.totalPages).toBe(3);
    expect(r.page).toBe(1);
    expect(r.data[0].contadores).toEqual({ PENDING: 0, SENDING: 0, SENT: 3, FAILED: 1 });
    expect(r.data[1].contadores).toEqual({ PENDING: 2, SENDING: 0, SENT: 0, FAILED: 0 });
    const args = prismaMock.hemovidaConvocacao.findMany.mock.calls[0][0];
    expect(args).toMatchObject({ where: { empresaOperadoraId: EMPRESA }, skip: 10, take: 10 });
    expect(args.select).not.toHaveProperty("template");
  });

  it("listar vazio: sem groupBy, 1 página", async () => {
    const r = await repo.listar(EMPRESA, 0, 20);
    expect(r).toEqual({ data: [], total: 0, page: 0, pageSize: 20, totalPages: 1 });
    expect(prismaMock.hemovidaConvocacaoEnvio.groupBy).not.toHaveBeenCalled();
  });

  it("detalhe: da empresa; envios SEM telefone/texto; contadores", async () => {
    prismaMock.hemovidaConvocacao.findFirst.mockResolvedValue({
      id: 5,
      envios: [{ status: "SENT" }, { status: "SENT" }, { status: "PENDING" }],
    });
    const r = await repo.detalhe(5, EMPRESA);
    expect(r?.contadores).toEqual({ PENDING: 1, SENDING: 0, SENT: 2, FAILED: 0 });
    const args = prismaMock.hemovidaConvocacao.findFirst.mock.calls[0][0];
    expect(args.where).toEqual({ id: 5, empresaOperadoraId: EMPRESA });
    expect(args.select.envios.select).not.toHaveProperty("telefone");
    expect(args.select.envios.select).not.toHaveProperty("texto");
  });

  it("detalhe inexistente => null", async () => {
    expect(await repo.detalhe(5, EMPRESA)).toBeNull();
  });

  it("claim: UPDATE ... FOR UPDATE SKIP LOCKED filtrado pela empresa (UPDATE e subconsulta)", async () => {
    const staleBefore = new Date(NOW.getTime() - 300_000);
    await repo.claim(EMPRESA, { now: NOW, staleBefore, limit: 7, maxAttempts: 5 });
    const { sql, values } = rawCall();
    expect(sql).toMatch(/UPDATE "hemovida_convocacao_envio"/);
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql.match(/"empresa_operadora_id" = \?/g)).toHaveLength(2);
    expect(values).toEqual([NOW, EMPRESA, EMPRESA, NOW, staleBefore, 5, 7]);
  });

  it("claim nunca reivindica SENT nem FAILED (não reenvia); SENDING só se preso E com tentativas sobrando", async () => {
    await repo.claim(EMPRESA, { now: NOW, staleBefore: NOW, limit: 1, maxAttempts: 5 });
    const { sql } = rawCall();
    const where = sql.slice(sql.indexOf("WHERE"));
    expect(where).not.toMatch(/'SENT'|'FAILED'/);
    expect(where).toMatch(/"status" = 'PENDING' AND "next_attempt_at" <= \?/);
    expect(where).toMatch(/"status" = 'SENDING' AND "updated_at" < \? AND "attempts" < \?/);
    expect(sql).toMatch(/RETURNING e\."id", e\."registro", e\."telefone", e\."texto", e\."attempts"/);
  });

  it("marcarRetry: volta a PENDING com o próximo horário e o código do erro, mantendo o conteúdo", async () => {
    const next = new Date(NOW.getTime() + 60_000);
    await repo.marcarRetry(3, next, "SEND_ERROR", NOW);
    expect(prismaMock.hemovidaConvocacaoEnvio.updateMany).toHaveBeenCalledWith({
      where: { id: 3, status: "SENDING" },
      data: { status: "PENDING", nextAttemptAt: next, lastError: "SEND_ERROR", updatedAt: NOW },
    });
  });

  it("convocadosDesde: nenhum envio na janela => conjunto vazio", async () => {
    expect(await repo.convocadosDesde(EMPRESA, NOW)).toEqual(new Set());
  });

  it("countSentOrSendingSince: enviados na janela + em envio, da empresa", async () => {
    prismaMock.hemovidaConvocacaoEnvio.count.mockResolvedValue(4);
    expect(await repo.countSentOrSendingSince(EMPRESA, NOW)).toBe(4);
    expect(prismaMock.hemovidaConvocacaoEnvio.count).toHaveBeenCalledWith({
      where: { empresaOperadoraId: EMPRESA, OR: [{ status: "SENT", sentAt: { gte: NOW } }, { status: "SENDING" }] },
    });
  });

  it("SENT e FAILED apagam telefone e texto (LGPD); retry mantém; tudo condicional a SENDING", async () => {
    await repo.marcarEnviado(1, NOW);
    await repo.marcarFalha(2, "SEND_ERROR", NOW);
    await repo.marcarRetry(3, NOW, "SEND_ERROR", NOW);
    const [sent, failed, retry] = prismaMock.hemovidaConvocacaoEnvio.updateMany.mock.calls.map((c: any[]) => c[0]);
    expect(sent).toEqual({ where: { id: 1, status: "SENDING" }, data: { status: "SENT", sentAt: NOW, lastError: null, telefone: null, texto: null, updatedAt: NOW } });
    expect(failed).toEqual({ where: { id: 2, status: "SENDING" }, data: { status: "FAILED", lastError: "SEND_ERROR", telefone: null, texto: null, updatedAt: NOW } });
    expect(retry.where).toEqual({ id: 3, status: "SENDING" });
    expect(retry.data).not.toHaveProperty("telefone");
  });

  it("failExhaustedStale: SENDING preso esgotado => FAILED sem conteúdo", async () => {
    prismaMock.hemovidaConvocacaoEnvio.updateMany.mockResolvedValue({ count: 2 });
    expect(await repo.failExhaustedStale(EMPRESA, NOW, 5, NOW)).toBe(2);
    expect(prismaMock.hemovidaConvocacaoEnvio.updateMany).toHaveBeenCalledWith({
      where: { empresaOperadoraId: EMPRESA, status: "SENDING", updatedAt: { lt: NOW }, attempts: { gte: 5 } },
      data: { status: "FAILED", lastError: "STALE_SENDING", telefone: null, texto: null, updatedAt: NOW },
    });
  });
});
