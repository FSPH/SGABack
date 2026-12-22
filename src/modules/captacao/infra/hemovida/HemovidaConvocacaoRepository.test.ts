import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { createPrismaMock } from "../../../../test/prismaMock.ts";

let prismaMock: any = createPrismaMock();
let unscopedMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock, dbUnscoped: () => unscopedMock }));

const { hemovidaConvocacaoRepository: repo } = await import("./HemovidaConvocacaoRepository.ts");
const { bloqueioContatoConsulta, LOTE_CHAVES_BLOQUEIO } = await import("./bloqueioContatoConsulta.ts");
const { PRAZO_RESPOSTA_HORAS } = await import("../../domain/convocacaoConversa.ts");
const { CHAVE_WHATSAPP_VERSAO } = await import("../../domain/telefone.ts");
const { runWithTenant } = await import("../../../../platform/tenant/tenantContext.ts");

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
  prismaMock.hemovidaBloqueioContato = { findMany: vi.fn(async () => []) };
  unscopedMock = createPrismaMock();
  unscopedMock.hemovidaConvocacaoConversa = { updateMany: vi.fn(async () => ({ count: 0 })), create: vi.fn(async () => ({ id: 1 })) };
});

describe("HemovidaConvocacaoRepository", () => {
  describe("criarLote", () => {
    const conv = {
      empresaOperadoraId: EMPRESA,
      tipoSanguineo: "A+",
      situacaoEstoque: "CRITICO" as const,
      quantidadeEstoque: 3,
      modo: "TODOS" as const,
      template: "t",
      criadoPorUserId: null,
      agendaId: 31,
    };
    const DESDE = new Date(NOW.getTime() - 7 * 86_400_000);
    const envio = (registro: string) => ({ registro, telefone: `55${registro}`, texto: "a", telefoneChave: `k:55${registro}` });

    it("convocação + envios na mesma transação; total = nº de envios", async () => {
      prismaMock.hemovidaConvocacao.create.mockResolvedValue({ id: 11 });
      prismaMock.hemovidaConvocacaoEnvio.createMany.mockResolvedValue({ count: 2 });
      const r = await repo.criarLote(
        conv,
        [
          { registro: "1", telefone: "551", texto: "a", telefoneChave: "k:551" },
          { registro: "2", telefone: "552", texto: "b", telefoneChave: null },
        ],
        DESDE,
      );
      expect(r).toEqual({ id: 11, emCooldown: [] });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.hemovidaConvocacao.create).toHaveBeenCalledWith({ data: { ...conv, totalDestinatarios: 2 }, select: { id: true } });
      expect(prismaMock.hemovidaConvocacaoEnvio.createMany).toHaveBeenCalledWith({
        data: [
          { convocacaoId: 11, empresaOperadoraId: EMPRESA, registro: "1", telefone: "551", telefoneChave: "k:551", texto: "a" },
          { convocacaoId: 11, empresaOperadoraId: EMPRESA, registro: "2", telefone: "552", telefoneChave: null, texto: "b" },
        ],
      });
    });

    it("advisory lock por doador (empresa + registros distintos) ANTES de reconferir o cooldown e gravar", async () => {
      const ordem: string[] = [];
      prismaMock.$executeRaw.mockImplementation(async () => ordem.push("lock"));
      prismaMock.hemovidaConvocacaoEnvio.findMany.mockImplementation(async () => (ordem.push("cooldown"), []));
      prismaMock.hemovidaConvocacao.create.mockImplementation(async () => (ordem.push("create"), { id: 11 }));
      await repo.criarLote(conv, [envio("2"), envio("1"), envio("2")], DESDE);
      expect(ordem).toEqual(["lock", "cooldown", "create"]);
      const [strings, ...values] = prismaMock.$executeRaw.mock.calls[0];
      const sql = Prisma.sql(strings, ...values);
      expect(sql.sql).toContain("tenant-ok:");
      expect(sql.sql).toContain("pg_advisory_xact_lock");
      expect(sql.sql).toMatch(/DISTINCT hashtext\(.*\) AS k .*ORDER BY k/);
      expect(sql.values).toEqual([7303, EMPRESA, ["2", "1"]]);
      expect(prismaMock.hemovidaConvocacaoEnvio.findMany).toHaveBeenCalledWith({
        where: {
          empresaOperadoraId: EMPRESA,
          tipo: "CONVOCACAO",
          registro: { in: ["2", "1"] },
          createdAt: { gte: DESDE },
          status: { in: ["PENDING", "SENDING", "SENT"] },
        },
        select: { registro: true },
        distinct: ["registro"],
      });
    });

    it("registro que entrou no cooldown depois da seleção sai do lote (emCooldown) e não ganha envio", async () => {
      prismaMock.hemovidaConvocacaoEnvio.findMany.mockResolvedValue([{ registro: "1" }]);
      prismaMock.hemovidaConvocacao.create.mockResolvedValue({ id: 12 });
      const r = await repo.criarLote(conv, [envio("1"), envio("2")], DESDE);
      expect(r).toEqual({ id: 12, emCooldown: ["1"] });
      expect(prismaMock.hemovidaConvocacao.create).toHaveBeenCalledWith({ data: { ...conv, totalDestinatarios: 1 }, select: { id: true } });
      expect(prismaMock.hemovidaConvocacaoEnvio.createMany.mock.calls[0][0].data.map((e: { registro: string }) => e.registro)).toEqual(["2"]);
    });

    it("todos já em cooldown => nada gravado e id null", async () => {
      prismaMock.hemovidaConvocacaoEnvio.findMany.mockResolvedValue([{ registro: "1" }]);
      expect(await repo.criarLote(conv, [envio("1")], DESDE)).toEqual({ id: null, emCooldown: ["1"] });
      expect(prismaMock.hemovidaConvocacao.create).not.toHaveBeenCalled();
      expect(prismaMock.hemovidaConvocacaoEnvio.createMany).not.toHaveBeenCalled();
    });

    /**
     * Simula o Postgres para duas requisições concorrentes: advisory lock por chave (fila de espera até o fim da transação) e
     * READ COMMITTED (o que uma transação grava só fica visível para a outra depois do commit). Cada etapa cede o event loop.
     */
    function bancoConcorrente() {
      const commitados: Array<{ empresaOperadoraId: number; registro: string; convocacaoId: number }> = [];
      const locks = new Map<string, Promise<void>>();
      let seq = 100;
      const ceder = () => new Promise<void>((r) => setTimeout(r, 0));
      prismaMock.$transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        const liberar: Array<() => void> = [];
        const pendentes: typeof commitados = [];
        const tx = {
          $executeRaw: async (_s: unknown, _ns: number, empresa: number, registros: string[]) => {
            for (const chave of registros.map((r) => `${empresa}:${r}`).sort()) {
              while (locks.has(chave)) await locks.get(chave);
              let solta!: () => void;
              locks.set(chave, new Promise<void>((r) => (solta = r)));
              liberar.push(() => (locks.delete(chave), solta()));
            }
          },
          hemovidaConvocacaoEnvio: {
            findMany: async ({ where }: any) => {
              await ceder();
              return commitados.filter((e) => e.empresaOperadoraId === where.empresaOperadoraId && where.registro.in.includes(e.registro));
            },
            createMany: async ({ data }: any) => {
              await ceder();
              pendentes.push(...data);
            },
          },
          hemovidaConvocacao: { create: async () => (await ceder(), { id: ++seq }) },
        };
        try {
          const r = await cb(tx);
          commitados.push(...pendentes);
          return r;
        } finally {
          liberar.forEach((f) => f());
        }
      });
      return commitados;
    }

    it("corrida: dois convites simultâneos para o MESMO doador geram um único envio (o segundo vê o cooldown dentro do lock)", async () => {
      const commitados = bancoConcorrente();
      const [a, b] = await Promise.all([repo.criarLote(conv, [envio("1")], DESDE), repo.criarLote(conv, [envio("1")], DESDE)]);
      expect(commitados.filter((e) => e.registro === "1")).toHaveLength(1);
      expect([a, b]).toEqual(expect.arrayContaining([{ id: 101, emCooldown: [] }, { id: null, emCooldown: ["1"] }]));
    });

    it("corrida com lotes sobrepostos: o doador comum recebe um só envio e os demais seguem", async () => {
      const commitados = bancoConcorrente();
      const [a, b] = await Promise.all([
        repo.criarLote(conv, [envio("1"), envio("2")], DESDE),
        repo.criarLote(conv, [envio("3"), envio("2")], DESDE),
      ]);
      expect(commitados.map((e) => e.registro).sort()).toEqual(["1", "2", "3"]);
      expect([a.emCooldown, b.emCooldown]).toEqual(expect.arrayContaining([[], ["2"]]));
    });

    it("corrida entre empresas diferentes para o mesmo registro: chaves distintas, ambas gravam", async () => {
      const commitados = bancoConcorrente();
      await Promise.all([repo.criarLote(conv, [envio("1")], DESDE), repo.criarLote({ ...conv, empresaOperadoraId: 9 }, [envio("1")], DESDE)]);
      expect(commitados.map((e) => e.empresaOperadoraId).sort()).toEqual([4, 9]);
    });
  });

  it("convocadosDesde: registros distintos com CONVOCACAO não falha desde a data, da empresa (respostas automáticas não contam)", async () => {
    prismaMock.hemovidaConvocacaoEnvio.findMany.mockResolvedValue([{ registro: "1" }, { registro: "2" }]);
    expect(await repo.convocadosDesde(EMPRESA, NOW)).toEqual(new Set(["1", "2"]));
    expect(prismaMock.hemovidaConvocacaoEnvio.findMany).toHaveBeenCalledWith({
      where: { empresaOperadoraId: EMPRESA, tipo: "CONVOCACAO", createdAt: { gte: NOW }, status: { in: ["PENDING", "SENDING", "SENT"] } },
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
    expect(r.data[0].contadores).toEqual({ PENDING: 0, SENDING: 0, SENT: 3, FAILED: 1, CANCELED: 0 });
    expect(r.data[1].contadores).toEqual({ PENDING: 2, SENDING: 0, SENT: 0, FAILED: 0, CANCELED: 0 });
    const args = prismaMock.hemovidaConvocacao.findMany.mock.calls[0][0];
    expect(args).toMatchObject({ where: { empresaOperadoraId: EMPRESA }, skip: 10, take: 10 });
    expect(args.select).not.toHaveProperty("template");
    // a agenda do link vai no resumo (só id e nome)
    expect(args.select.agenda).toEqual({ select: { id: true, name: true } });
  });

  it("listar: contadores contam SÓ os envios de CONVOCACAO (respostas automáticas fora) + contagem dos estados das conversas", async () => {
    prismaMock.hemovidaConvocacao.count.mockResolvedValue(1);
    prismaMock.hemovidaConvocacao.findMany.mockResolvedValue([{ id: 5, agenda: { id: 31, name: "Doação" } }]);
    prismaMock.hemovidaConvocacaoConversa.groupBy.mockResolvedValue([
      { convocacaoId: 5, estado: "CONFIRMADA", _count: { _all: 2 } },
      { convocacaoId: 5, estado: "BLOQUEADA", _count: { _all: 1 } },
      { convocacaoId: 5, estado: "DESCONHECIDO", _count: { _all: 9 } },
    ]);
    const r = await repo.listar(EMPRESA, 0, 20);
    expect(prismaMock.hemovidaConvocacaoEnvio.groupBy.mock.calls[0][0].where).toEqual({ convocacaoId: { in: [5] }, tipo: "CONVOCACAO" });
    expect(prismaMock.hemovidaConvocacaoConversa.groupBy.mock.calls[0][0]).toEqual({
      by: ["convocacaoId", "estado"],
      where: { convocacaoId: { in: [5] } },
      _count: { _all: true },
    });
    expect(r.data[0].agenda).toEqual({ id: 31, name: "Doação" });
    expect(r.data[0].respostas).toEqual({ AGUARDANDO_RESPOSTA: 0, CONFIRMADA: 2, RECUSADA: 0, BLOQUEADA: 1, EXPIRADA: 0, SUBSTITUIDA: 0 });
  });

  it("listar vazio: sem groupBy, 1 página", async () => {
    const r = await repo.listar(EMPRESA, 0, 20);
    expect(r).toEqual({ data: [], total: 0, page: 0, pageSize: 20, totalPages: 1 });
    expect(prismaMock.hemovidaConvocacaoEnvio.groupBy).not.toHaveBeenCalled();
  });

  it("detalhe: da empresa; envios SEM telefone/texto; contadores só de CONVOCACAO", async () => {
    const c = (status: string, conversa: string | null = null) => ({ tipo: "CONVOCACAO", status, conversaIniciada: conversa ? { estado: conversa } : null });
    prismaMock.hemovidaConvocacao.findFirst.mockResolvedValue({
      id: 5,
      envios: [c("SENT"), c("SENT"), c("PENDING"), c("CANCELED"), { tipo: "RESPOSTA_SIM", status: "SENT", conversaIniciada: null }],
    });
    const r = await repo.detalhe(5, EMPRESA);
    expect(r?.contadores).toEqual({ PENDING: 1, SENDING: 0, SENT: 2, FAILED: 0, CANCELED: 1 });
    const args = prismaMock.hemovidaConvocacao.findFirst.mock.calls[0][0];
    expect(args.where).toEqual({ id: 5, empresaOperadoraId: EMPRESA });
    expect(args.select.envios.select).not.toHaveProperty("telefone");
    expect(args.select.envios.select).not.toHaveProperty("texto");
  });

  it("detalhe: cada envio expõe o tipo; conversaEstado só no envio de CONVOCACAO; respostas contadas por estado (LGPD: só o estado)", async () => {
    prismaMock.hemovidaConvocacao.findFirst.mockResolvedValue({
      id: 5,
      agenda: { id: 31, name: "Doação" },
      envios: [
        { id: 1, registro: "R1", tipo: "CONVOCACAO", status: "SENT", conversaIniciada: { estado: "CONFIRMADA" } },
        { id: 2, registro: "R2", tipo: "CONVOCACAO", status: "SENT", conversaIniciada: { estado: "BLOQUEADA" } },
        { id: 3, registro: "R3", tipo: "CONVOCACAO", status: "PENDING", conversaIniciada: null },
        { id: 4, registro: "R1", tipo: "RESPOSTA_SIM", status: "SENT", conversaIniciada: null },
      ],
    });
    const r = await repo.detalhe(5, EMPRESA);
    expect(r?.agenda).toEqual({ id: 31, name: "Doação" });
    expect(r?.envios.map((e) => [e.id, e.tipo, e.conversaEstado])).toEqual([
      [1, "CONVOCACAO", "CONFIRMADA"],
      [2, "CONVOCACAO", "BLOQUEADA"],
      [3, "CONVOCACAO", null],
      [4, "RESPOSTA_SIM", null],
    ]);
    expect(r?.envios[0]).not.toHaveProperty("conversaIniciada");
    expect(r?.respostas).toMatchObject({ CONFIRMADA: 1, BLOQUEADA: 1, AGUARDANDO_RESPOSTA: 0 });
    expect(r?.contadores).toMatchObject({ SENT: 2, PENDING: 1 });
    // só o estado da conversa: nem o motivo do bloqueio nem nada que o doador escreveu
    const args = prismaMock.hemovidaConvocacao.findFirst.mock.calls[0][0];
    expect(args.select.envios.select.conversaIniciada).toEqual({ select: { estado: true } });
    expect(args.select.envios.select.tipo).toBe(true);
  });

  it("detalhe inexistente => null", async () => {
    expect(await repo.detalhe(5, EMPRESA)).toBeNull();
  });

  it("claim: UPDATE ... FOR UPDATE SKIP LOCKED filtrado pela empresa (UPDATE e subconsulta)", async () => {
    const staleBefore = new Date(NOW.getTime() - 300_000);
    await repo.claim(EMPRESA, { now: NOW, staleBefore, limit: 7, maxAttempts: 5, fila: "CONVOCACAO" });
    const { sql, values } = rawCall();
    expect(sql).toMatch(/UPDATE "hemovida_convocacao_envio"/);
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql.match(/"empresa_operadora_id" = \?/g)).toHaveLength(2);
    expect(values).toEqual([NOW, EMPRESA, EMPRESA, NOW, staleBefore, 5, 7]);
  });

  it("claim nunca reivindica SENT nem FAILED (não reenvia); SENDING só se preso E com tentativas sobrando", async () => {
    await repo.claim(EMPRESA, { now: NOW, staleBefore: NOW, limit: 1, maxAttempts: 5, fila: "CONVOCACAO" });
    const { sql } = rawCall();
    const where = sql.slice(sql.indexOf("WHERE"));
    expect(where).not.toMatch(/'SENT'|'FAILED'|'CANCELED'/);
    expect(where).toMatch(/"status" = 'PENDING' AND "next_attempt_at" <= \?/);
    expect(where).toMatch(/"status" = 'SENDING' AND "updated_at" < \? AND "attempts" < \?/);
    expect(sql).toMatch(/RETURNING e\."id", e\."registro", e\."tipo", e\."telefone", e\."telefone_chave" AS "telefoneChave", e\."texto", e\."attempts"/);
  });

  it("claim por fila: CONVOCACAO só tipo = CONVOCACAO; RESPOSTA só as respostas automáticas (tipo <> CONVOCACAO)", async () => {
    await repo.claim(EMPRESA, { now: NOW, staleBefore: NOW, limit: 1, maxAttempts: 5, fila: "CONVOCACAO" });
    await repo.claim(EMPRESA, { now: NOW, staleBefore: NOW, limit: 1, maxAttempts: 5, fila: "RESPOSTA" });
    const sub = (i: number) => rawCall(i).sql.slice(rawCall(i).sql.indexOf("SELECT"));
    expect(sub(0)).toMatch(/AND "tipo" = 'CONVOCACAO'\s+AND \(\("status"/);
    expect(sub(1)).toMatch(/AND "tipo" <> 'CONVOCACAO'\s+AND \(\("status"/);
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

  it("countSentOrSendingSince: enviados na janela + em envio, da empresa, SÓ da fila (respostas não contam no teto da convocação)", async () => {
    prismaMock.hemovidaConvocacaoEnvio.count.mockResolvedValue(4);
    expect(await repo.countSentOrSendingSince(EMPRESA, NOW, "CONVOCACAO")).toBe(4);
    expect(prismaMock.hemovidaConvocacaoEnvio.count).toHaveBeenCalledWith({
      where: { empresaOperadoraId: EMPRESA, tipo: "CONVOCACAO", OR: [{ status: "SENT", sentAt: { gte: NOW } }, { status: "SENDING" }] },
    });
    await repo.countSentOrSendingSince(EMPRESA, NOW, "RESPOSTA");
    expect(prismaMock.hemovidaConvocacaoEnvio.count).toHaveBeenLastCalledWith({
      where: { empresaOperadoraId: EMPRESA, tipo: { not: "CONVOCACAO" }, OR: [{ status: "SENT", sentAt: { gte: NOW } }, { status: "SENDING" }] },
    });
  });

  it("SENT, FAILED e CANCELED apagam telefone e texto (LGPD); retry mantém; tudo condicional a SENDING", async () => {
    unscopedMock.hemovidaConvocacaoEnvio.findFirst.mockResolvedValue({ tipo: "CONVOCACAO", telefoneChave: null, convocacaoId: 9, registro: "R1" });
    await runWithTenant(EMPRESA, () => repo.marcarEnviado(1, NOW));
    await repo.marcarFalha(2, "SEND_ERROR", NOW);
    await repo.marcarRetry(3, NOW, "SEND_ERROR", NOW);
    await repo.marcarCancelado(4, "CONTATO_BLOQUEADO", NOW);
    const [sent] = unscopedMock.hemovidaConvocacaoEnvio.updateMany.mock.calls.map((c: any[]) => c[0]);
    const [failed, retry, canceled] = prismaMock.hemovidaConvocacaoEnvio.updateMany.mock.calls.map((c: any[]) => c[0]);
    expect(sent).toEqual({
      where: { id: 1, empresaOperadoraId: EMPRESA, status: "SENDING" },
      data: { status: "SENT", sentAt: NOW, lastError: null, telefone: null, texto: null, updatedAt: NOW },
    });
    expect(failed).toEqual({ where: { id: 2, status: "SENDING" }, data: { status: "FAILED", lastError: "SEND_ERROR", telefone: null, texto: null, updatedAt: NOW } });
    expect(canceled).toEqual({ where: { id: 4, status: "SENDING" }, data: { status: "CANCELED", lastError: "CONTATO_BLOQUEADO", telefone: null, texto: null, updatedAt: NOW } });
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

describe("marcarEnviado: SENT da convocação abre a conversa (mesma transação, cross-empresa só para SUBSTITUIDA)", () => {
  const EMPRESA_A = 4;
  const EMPRESA_B = 8;
  const CHAVE = "hmac-do-telefone";
  const envioLido = (over: Record<string, unknown> = {}) => ({ tipo: "CONVOCACAO", telefoneChave: CHAVE, convocacaoId: 21, registro: "R7", ...over });

  /** Simula as conversas no banco (todas as empresas): o updateMany aplica o filtro de chave + estado aberto. */
  function comConversas(conversas: Array<{ id: number; empresaOperadoraId: number; telefoneChave: string; estado: string; permanencia: string | null }>) {
    unscopedMock.hemovidaConvocacaoConversa.updateMany.mockImplementation(async ({ where, data }: any) => {
      const abertas = conversas.filter(
        (c) =>
          c.telefoneChave === where.telefoneChave &&
          where.OR.some((o: any) => o.estado === c.estado && (o.permanencia === undefined || o.permanencia === c.permanencia)),
      );
      for (const c of abertas) Object.assign(c, { estado: data.estado, permanencia: data.permanencia });
      return { count: abertas.length };
    });
    unscopedMock.hemovidaConvocacaoConversa.create.mockImplementation(async ({ data }: any) => {
      conversas.push({ id: 100 + conversas.length, ...data });
      return { id: 100 + conversas.length };
    });
    return conversas;
  }

  it("substitui a conversa aberta do MESMO telefone em OUTRA empresa e abre a nova (AGUARDANDO_RESPOSTA, expira em 72h) da empresa do worker", async () => {
    const conversas = comConversas([
      { id: 1, empresaOperadoraId: EMPRESA_B, telefoneChave: CHAVE, estado: "AGUARDANDO_RESPOSTA", permanencia: null },
      { id: 2, empresaOperadoraId: EMPRESA_B, telefoneChave: "outro-telefone", estado: "AGUARDANDO_RESPOSTA", permanencia: null },
      { id: 3, empresaOperadoraId: EMPRESA_B, telefoneChave: CHAVE, estado: "CONFIRMADA", permanencia: null },
    ]);
    unscopedMock.hemovidaConvocacaoEnvio.findFirst.mockResolvedValue(envioLido());
    unscopedMock.hemovidaConvocacaoEnvio.updateMany.mockResolvedValue({ count: 1 });

    await runWithTenant(EMPRESA_A, () => repo.marcarEnviado(55, NOW));

    expect(unscopedMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(unscopedMock.hemovidaConvocacaoEnvio.findFirst).toHaveBeenCalledWith({
      where: { id: 55, empresaOperadoraId: EMPRESA_A, status: "SENDING" },
      select: { tipo: true, telefoneChave: true, convocacaoId: true, registro: true },
    });
    expect(conversas.map((c) => [c.id, c.estado])).toEqual([
      [1, "SUBSTITUIDA"],
      [2, "AGUARDANDO_RESPOSTA"],
      [3, "CONFIRMADA"],
      [103, "AGUARDANDO_RESPOSTA"],
    ]);
    expect(unscopedMock.hemovidaConvocacaoConversa.updateMany.mock.calls[0][0].data).toEqual({
      estado: "SUBSTITUIDA",
      permanencia: null,
      encerradaEm: NOW,
      updatedAt: NOW,
    });
    expect(unscopedMock.hemovidaConvocacaoConversa.create).toHaveBeenCalledWith({
      data: {
        empresaOperadoraId: EMPRESA_A,
        convocacaoId: 21,
        envioId: 55,
        registro: "R7",
        telefoneChave: CHAVE,
        chaveVersao: CHAVE_WHATSAPP_VERSAO,
        estado: "AGUARDANDO_RESPOSTA",
        permanencia: null,
        reformulacoes: 0,
        expiraEm: new Date(NOW.getTime() + PRAZO_RESPOSTA_HORAS * 3_600_000),
      },
      select: { id: true },
    });
    expect(PRAZO_RESPOSTA_HORAS).toBe(72);
  });

  it("RECUSADA/PENDENTE (pergunta de permanência em aberto) também é substituída", async () => {
    const conversas = comConversas([{ id: 1, empresaOperadoraId: EMPRESA_B, telefoneChave: CHAVE, estado: "RECUSADA", permanencia: "PENDENTE" }]);
    unscopedMock.hemovidaConvocacaoEnvio.findFirst.mockResolvedValue(envioLido());
    unscopedMock.hemovidaConvocacaoEnvio.updateMany.mockResolvedValue({ count: 1 });
    await runWithTenant(EMPRESA_A, () => repo.marcarEnviado(55, NOW));
    expect(conversas[0]).toMatchObject({ estado: "SUBSTITUIDA", permanencia: null });
  });

  it("serializa por telefone (advisory lock pela chave) antes de substituir/criar", async () => {
    unscopedMock.hemovidaConvocacaoEnvio.findFirst.mockResolvedValue(envioLido());
    unscopedMock.hemovidaConvocacaoEnvio.updateMany.mockResolvedValue({ count: 1 });
    await runWithTenant(EMPRESA_A, () => repo.marcarEnviado(55, NOW));
    const [strings, ...values] = unscopedMock.$executeRaw.mock.calls[0];
    expect(strings.join("?")).toMatch(/tenant-ok: .*pg_advisory_xact_lock\(\?::int, hashtext\(\?::text\)\)/);
    expect(values).toEqual([7302, CHAVE]);
  });

  it.each([
    ["resposta automática (tipo != CONVOCACAO)", envioLido({ tipo: "RESPOSTA_NAO" }), 1],
    ["convocação sem telefoneChave (sem HMAC / envio antigo)", envioLido({ telefoneChave: null }), 1],
    ["outro processo já finalizou (updateMany = 0)", envioLido(), 0],
  ])("%s: marca SENT e NÃO mexe em conversa", async (_l, envio, count) => {
    unscopedMock.hemovidaConvocacaoEnvio.findFirst.mockResolvedValue(envio);
    unscopedMock.hemovidaConvocacaoEnvio.updateMany.mockResolvedValue({ count });
    await runWithTenant(EMPRESA_A, () => repo.marcarEnviado(55, NOW));
    expect(unscopedMock.hemovidaConvocacaoEnvio.updateMany).toHaveBeenCalledTimes(1);
    expect(unscopedMock.$executeRaw).not.toHaveBeenCalled();
    expect(unscopedMock.hemovidaConvocacaoConversa.updateMany).not.toHaveBeenCalled();
    expect(unscopedMock.hemovidaConvocacaoConversa.create).not.toHaveBeenCalled();
  });

  it("envio que não está SENDING na empresa do contexto: nada é gravado", async () => {
    unscopedMock.hemovidaConvocacaoEnvio.findFirst.mockResolvedValue(null);
    await runWithTenant(EMPRESA_A, () => repo.marcarEnviado(55, NOW));
    expect(unscopedMock.hemovidaConvocacaoEnvio.updateMany).not.toHaveBeenCalled();
    expect(unscopedMock.hemovidaConvocacaoConversa.create).not.toHaveBeenCalled();
  });

  it("falha ao criar a conversa propaga (a transação desfaz o SENT; o worker loga e a linha é recuperada)", async () => {
    unscopedMock.hemovidaConvocacaoEnvio.findFirst.mockResolvedValue(envioLido());
    unscopedMock.hemovidaConvocacaoEnvio.updateMany.mockResolvedValue({ count: 1 });
    unscopedMock.hemovidaConvocacaoConversa.create.mockRejectedValue(new Error("P2002"));
    await expect(runWithTenant(EMPRESA_A, () => repo.marcarEnviado(55, NOW))).rejects.toThrow("P2002");
  });
});

describe("bloqueioContatoConsulta (tabela global de bloqueio)", () => {
  it("devolve só as chaves bloqueadas; lista vazia não consulta", async () => {
    prismaMock.hemovidaBloqueioContato.findMany.mockResolvedValue([{ telefoneChave: "b" }]);
    expect(await bloqueioContatoConsulta.bloqueadas(["a", "b", "b"])).toEqual(new Set(["b"]));
    expect(prismaMock.hemovidaBloqueioContato.findMany).toHaveBeenCalledWith({ where: { telefoneChave: { in: ["a", "b"] } }, select: { telefoneChave: true } });
    prismaMock.hemovidaBloqueioContato.findMany.mockClear();
    expect(await bloqueioContatoConsulta.bloqueadas([])).toEqual(new Set());
    expect(prismaMock.hemovidaBloqueioContato.findMany).not.toHaveBeenCalled();
  });

  it("consulta em lotes (milhares de chaves no modo TODOS)", async () => {
    const chaves = Array.from({ length: LOTE_CHAVES_BLOQUEIO + 1 }, (_, i) => `k${i}`);
    prismaMock.hemovidaBloqueioContato.findMany.mockResolvedValueOnce([{ telefoneChave: "k0" }]).mockResolvedValueOnce([{ telefoneChave: `k${LOTE_CHAVES_BLOQUEIO}` }]);
    expect(await bloqueioContatoConsulta.bloqueadas(chaves)).toEqual(new Set(["k0", `k${LOTE_CHAVES_BLOQUEIO}`]));
    const lotes = prismaMock.hemovidaBloqueioContato.findMany.mock.calls.map((c: any[]) => c[0].where.telefoneChave.in.length);
    expect(lotes).toEqual([LOTE_CHAVES_BLOQUEIO, 1]);
  });
});
