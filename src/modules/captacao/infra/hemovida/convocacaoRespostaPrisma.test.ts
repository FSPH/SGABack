import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

/** tx fake: os delegates usados + $queryRaw com as chamadas guardadas. */
function criarTx() {
  return {
    $queryRaw: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
    hemovidaConvocacaoConversa: { update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) },
    hemovidaWhatsappInbox: { findUnique: vi.fn(async (): Promise<unknown> => null) },
    hemovidaConvocacaoEnvio: { create: vi.fn(async () => ({ id: 1 })), updateMany: vi.fn(async () => ({ count: 2 })) },
    hemovidaBloqueioContato: { createMany: vi.fn(async () => ({ count: 1 })) },
  };
}

let tx = criarTx();
const unscoped = { $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)) };
vi.mock("../../../../platform/db/prisma.ts", () => ({
  db: () => {
    throw new Error("o webhook não usa db() escopado");
  },
  dbUnscoped: () => unscoped,
}));

const { repositoriosResposta, unidadeDeTrabalhoResposta } = await import("./convocacaoRespostaPrisma.ts");

const sqlDe = (call: unknown[]) => {
  const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
  return Prisma.sql(strings, ...values);
};

const AGORA = new Date("2026-12-21T12:00:00.000Z");
const linha = {
  id: 10, empresaOperadoraId: 2, convocacaoId: 5, registro: "R1", agendaId: null, estado: "RECUSADA", permanencia: "PENDENTE",
  reformulacoes: 1, expiraEm: AGORA, respondidaEm: null, encerradaEm: null,
};

beforeEach(() => {
  tx = criarTx();
  unscoped.$transaction.mockClear();
});

describe("convocacaoRespostaPrisma", () => {
  it("transacao: uma $transaction do client SEM tenant, repositórios presos ao tx", async () => {
    const r = await unidadeDeTrabalhoResposta.transacao(async (repos) => {
      await repos.envios.enfileirar({
        empresaOperadoraId: 2, convocacaoId: 5, registro: "R1", tipo: "RESPOSTA_NAO", telefone: "557999998888", telefoneChave: "k",
        conversaId: 10, origemInboundId: 3n, texto: "t",
      });
      return "ok";
    });
    expect(r).toBe("ok");
    expect(unscoped.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.hemovidaConvocacaoEnvio.create).toHaveBeenCalledWith({
      data: {
        empresaOperadoraId: 2, convocacaoId: 5, registro: "R1", tipo: "RESPOSTA_NAO", telefone: "557999998888", telefoneChave: "k",
        conversaId: 10, origemInboundId: 3n, texto: "t",
      },
      select: { id: true },
    });
  });

  it("buscarAberta: pelas chaves, só estados abertos, travada (FOR UPDATE); mapeia para o domínio", async () => {
    tx.$queryRaw.mockResolvedValueOnce([linha]);
    const c = await repositoriosResposta(tx as never).conversas.buscarAberta(["k1", "k2"]);
    expect(c).toEqual({
      id: 10, empresaOperadoraId: 2, convocacaoId: 5, registro: "R1", agendaId: null, respondidaEm: null, encerradaEm: null,
      conversa: { estado: "RECUSADA", permanencia: "PENDENTE", reformulacoes: 1, expiraEm: AGORA },
    });
    const q = sqlDe(tx.$queryRaw.mock.calls[0]);
    expect(q.sql).toContain('"telefone_chave" = ANY(');
    expect(q.sql).toContain("'AGUARDANDO_RESPOSTA'");
    expect(q.sql).toContain("FOR UPDATE OF c");
    expect(q.values).toEqual([["k1", "k2"]]);
  });

  it("buscarAberta/buscarRecente sem chaves não consultam; sem linha => null", async () => {
    const repos = repositoriosResposta(tx as never);
    expect(await repos.conversas.buscarAberta([])).toBeNull();
    expect(await repos.conversas.buscarRecente([], AGORA)).toBeNull();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(await repos.conversas.buscarAberta(["k"])).toBeNull();
  });

  it("buscarRecente: qualquer estado, desde a data, a mais recente", async () => {
    tx.$queryRaw.mockResolvedValueOnce([{ ...linha, estado: "CONFIRMADA", permanencia: null }]);
    const c = await repositoriosResposta(tx as never).conversas.buscarRecente(["k"], AGORA);
    expect(c?.conversa.estado).toBe("CONFIRMADA");
    const q = sqlDe(tx.$queryRaw.mock.calls[0]);
    expect(q.sql).toContain('c."created_at" >=');
    expect(q.sql).not.toContain("'AGUARDANDO_RESPOSTA'");
    expect(q.sql).toContain('ORDER BY c."created_at" DESC');
    expect(q.values).toEqual([["k"], AGORA]);
  });

  it("salvar: grava estado/permanência/reformulações/datas da conversa pelo id", async () => {
    await repositoriosResposta(tx as never).conversas.salvar(10, {
      conversa: { estado: "BLOQUEADA", permanencia: null, reformulacoes: 1, expiraEm: AGORA },
      respondidaEm: AGORA, encerradaEm: AGORA, agora: AGORA,
    });
    expect(tx.hemovidaConvocacaoConversa.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { estado: "BLOQUEADA", permanencia: null, reformulacoes: 1, respondidaEm: AGORA, encerradaEm: AGORA, updatedAt: AGORA },
    });
  });

  it("gravarLink: só o hash do token + validade, na conversa da empresa dela (nada do token em claro)", async () => {
    const expiraEm = new Date("2026-12-28T12:00:00.000Z");
    await repositoriosResposta(tx as never).conversas.gravarLink({ id: 10, empresaOperadoraId: 2 }, { tokenHash: "abc123", expiraEm });
    expect(tx.hemovidaConvocacaoConversa.updateMany).toHaveBeenCalledWith({
      where: { id: 10, empresaOperadoraId: 2 },
      data: { linkTokenHash: "abc123", linkExpiraEm: expiraEm },
    });
  });

  it("inbox: jaProcessada pelo hash; registrar com ON CONFLICT DO NOTHING (corrida => null)", async () => {
    const repos = repositoriosResposta(tx as never);
    expect(await repos.inbox.jaProcessada("h")).toBe(false);
    tx.hemovidaWhatsappInbox.findUnique.mockResolvedValueOnce({ id: 1n });
    expect(await repos.inbox.jaProcessada("h")).toBe(true);
    expect(tx.hemovidaWhatsappInbox.findUnique).toHaveBeenCalledWith({ where: { mensagemHash: "h" }, select: { id: true } });

    tx.$queryRaw.mockResolvedValueOnce([{ id: 7n }]);
    expect(await repos.inbox.registrar("h", "PROCESSADO", AGORA)).toBe(7n);
    const q = sqlDe(tx.$queryRaw.mock.calls[0]);
    expect(q.sql).toContain('ON CONFLICT ("mensagem_hash") DO NOTHING');
    expect(q.values).toEqual(["h", "PROCESSADO", AGORA]);
    tx.$queryRaw.mockResolvedValueOnce([]);
    expect(await repos.inbox.registrar("h", "IGNORADO", AGORA)).toBeNull();
  });

  it("bloquear: idempotente (skipDuplicates); true só quando o bloqueio é novo", async () => {
    const repos = repositoriosResposta(tx as never);
    expect(await repos.bloqueios.bloquear("k", 1, "PARAR")).toBe(true);
    expect(tx.hemovidaBloqueioContato.createMany).toHaveBeenCalledWith({ data: [{ telefoneChave: "k", chaveVersao: 1, motivo: "PARAR" }], skipDuplicates: true });
    tx.hemovidaBloqueioContato.createMany.mockResolvedValueOnce({ count: 0 });
    expect(await repos.bloqueios.bloquear("k", 1, "PARAR")).toBe(false);
  });

  it("cancelarPendentes: só PENDING da chave (todas as empresas), CANCELED e sem telefone/texto", async () => {
    await repositoriosResposta(tx as never).bloqueios.cancelarPendentes("k");
    expect(tx.hemovidaConvocacaoEnvio.updateMany).toHaveBeenCalledWith({
      where: { telefoneChave: "k", status: "PENDING" },
      data: { status: "CANCELED", lastError: "CONTATO_BLOQUEADO", telefone: null, texto: null },
    });
  });

  it("revogarLinks: conversas da chave (todas as empresas) com link ativo perdem hash e validade; nada mais da conversa muda", async () => {
    await repositoriosResposta(tx as never).bloqueios.revogarLinks("k");
    expect(tx.hemovidaConvocacaoConversa.updateMany).toHaveBeenCalledWith({
      where: { telefoneChave: "k", linkTokenHash: { not: null } },
      data: { linkTokenHash: null, linkExpiraEm: null },
    });
  });
});
