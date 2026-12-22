/**
 * Espelho de doadores contra Postgres REAL: transação de substituição (staging/upsert por hash/delete), advisory lock transacional,
 * pré-filtros do SQL e o lease do estado do sync. DESTRUTIVO para as tabelas do espelho (apaga e recria o conteúdo delas): só roda com
 * HEMOVIDA_TEST_DATABASE_URL apontando para um banco DESCARTÁVEL já migrado (nunca o banco de desenvolvimento); sem a variável é ignorado.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { paraRegistroEspelho, type RegistroEspelho } from "../../domain/hemovidaDoador.ts";

const PG_URL = process.env.HEMOVIDA_TEST_DATABASE_URL;

const reg = (registro: string, over: Partial<Parameters<typeof paraRegistroEspelho>[0]> = {}): RegistroEspelho =>
  paraRegistroEspelho({
    registro, nome: `DOADOR ${registro}`, dtNasc: "1990-05-10", celular: "79999887766", tipoSanguineo: "O+",
    doacoes: 2, doacoes365: 1, ultimaDoacao: "2026-10-01", proximaDoacao: "2026-12-20", ...over,
  }, "79");

describe.skipIf(!PG_URL)("espelho de doadores (Postgres real)", () => {
  let repo: typeof import("./HemovidaDoadorEspelhoRepository.ts");
  let sync: typeof import("./HemovidaDoadorSyncRepository.ts")["hemovidaDoadorSyncRepository"];
  let prisma: import("@prisma/client").PrismaClient;
  const T0 = new Date("2026-12-21T12:00:00Z");

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL;
    repo = await import("./HemovidaDoadorEspelhoRepository.ts");
    sync = (await import("./HemovidaDoadorSyncRepository.ts")).hemovidaDoadorSyncRepository;
    prisma = (await import("../../../../platform/db/prisma.ts")).getPrisma(PG_URL);
  });

  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "hemovida_doador_espelho"`;
    await prisma.$executeRaw`DELETE FROM "hemovida_doador_sync_execucao"`;
    await prisma.$executeRaw`UPDATE "hemovida_doador_sync_estado" SET "lease_ate" = NULL, "execucao_atual_id" = NULL,
      "ultimo_sucesso_em" = NULL, "ultimo_status" = NULL, "ultimo_erro_codigo" = NULL, "total_registros" = 0,
      "falhas_consecutivas" = 0, "ultimo_sync_manual_em" = NULL WHERE "id" = 1`;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("substituirTudo: insere, depois só reescreve o que mudou (hash), remove ausentes e mantém inalterados", async () => {
    const r1 = await repo.hemovidaDoadorEspelhoRepository.substituirTudo([reg("1"), reg("2"), reg("3")], T0);
    expect(r1).toEqual({ inseridos: 3, atualizados: 0, removidos: 0, inalterados: 0 });

    const t1 = new Date(T0.getTime() + 60_000);
    const r2 = await repo.hemovidaDoadorEspelhoRepository.substituirTudo([reg("1"), reg("2", { nome: "NOVO NOME" }), reg("4")], t1);
    expect(r2).toEqual({ inseridos: 1, atualizados: 1, removidos: 1, inalterados: 1 });

    const linhas = await prisma.hemovidaDoadorEspelho.findMany({ orderBy: { registro: "asc" } });
    expect(linhas.map((l) => [l.registro, l.nome])).toEqual([["1", "DOADOR 1"], ["2", "NOVO NOME"], ["4", "DOADOR 4"]]);
    // linha inalterada não foi reescrita (atualizado_em antigo); a alterada e a nova têm o instante da 2a rodada
    expect(linhas[0].atualizadoEm.toISOString()).toBe(T0.toISOString());
    expect(linhas[1].atualizadoEm.toISOString()).toBe(t1.toISOString());
    expect(linhas[0].conteudoHash).toBe(repo.conteudoHash(reg("1")));
    expect(await repo.hemovidaDoadorEspelhoRepository.contar()).toBe(3);
  });

  it("lotes maiores que o staging (unnest em lotes) e datas/nulos preservados na leitura", async () => {
    const muitos = Array.from({ length: repo.LOTE_STAGING + 7 }, (_, i) => reg(String(i + 1), i === 0 ? { dtNasc: null, proximaDoacao: null, ultimaDoacao: null } : {}));
    const r = await repo.hemovidaDoadorEspelhoRepository.substituirTudo(muitos, T0);
    expect(r.inseridos).toBe(repo.LOTE_STAGING + 7);
    const [primeiro] = await repo.hemovidaDoadorEspelhoRepository.listar({ registros: ["1"] });
    expect(primeiro).toMatchObject({ registro: "1", dtNasc: null, proximaDoacao: null, ultimaDoacao: null });
    const [segundo] = await repo.hemovidaDoadorEspelhoRepository.listar({ registros: ["2"] });
    const { cpfHash: _cpf, maeMascarada: _mae, ...esperado } = reg("2"); // eslint-disable-line @typescript-eslint/no-unused-vars
    expect(segundo).toEqual(esperado); // a listagem da tela/convocação não carrega cpf_hash nem mae_mascarada
  });

  it("aptidão: grava cpf_hash e mãe mascarada (nulos ok), busca por nascimento exato e atualiza quando mudam", async () => {
    const repoE = repo.hemovidaDoadorEspelhoRepository;
    await repoE.substituirTudo([
      reg("1", { cpfHash: "h1", maeMascarada: "A** D* C****" }),
      reg("2", { cpfHash: "" }),
      reg("3", { dtNasc: "1991-01-01", cpfHash: "h3" }),
    ], T0);
    const achados = await repo.buscarCandidatosPorNascimento("1990-05-10");
    expect(achados.map((c) => [c.registro, c.cpfHash, c.maeMascarada])).toEqual([["1", "h1", "A** D* C****"], ["2", "", null]]);
    expect(achados[0]).toMatchObject({ nome: "DOADOR 1", dtNasc: "1990-05-10", proximaDoacao: "2026-12-20" });
    expect(await repo.buscarCandidatosPorNascimento("2000-01-01")).toEqual([]);

    const r = await repoE.substituirTudo([
      reg("1", { cpfHash: "h1-novo", maeMascarada: "A** D* C****" }), reg("2", { cpfHash: "" }), reg("3", { dtNasc: "1991-01-01", cpfHash: "h3" }),
    ], new Date(T0.getTime() + 1000));
    expect(r).toEqual({ inseridos: 0, atualizados: 1, removidos: 0, inalterados: 2 });
    expect((await repo.buscarCandidatosPorNascimento("1990-05-10"))[0].cpfHash).toBe("h1-novo");
  });

  it("listar: ordem estável por registro (independe da ordem de inserção/física das linhas)", async () => {
    await repo.hemovidaDoadorEspelhoRepository.substituirTudo([reg("30"), reg("4"), reg("200"), reg("1")], T0);
    // reescreve uma linha (vai para o fim da heap) e confere que a ordem não muda
    await repo.hemovidaDoadorEspelhoRepository.substituirTudo([reg("30"), reg("4", { nome: "OUTRO" }), reg("200"), reg("1")], T0);
    const ordem = (await repo.hemovidaDoadorEspelhoRepository.listar({})).map((r) => r.registro);
    expect(ordem).toEqual(["1", "200", "30", "4"]);
    expect((await repo.hemovidaDoadorEspelhoRepository.listar({ tipos: ["O+"] })).map((r) => r.registro)).toEqual(ordem);
  });

  it("advisory lock ocupado por outra transação => EspelhoOcupadoError (sem gravar nada)", async () => {
    const { EspelhoOcupadoError } = await import("../../application/hemovidaDoadoresPorts.ts");
    let liberar!: () => void;
    const segurando = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${repo.ESPELHO_LOCK_KEY}::bigint)`;
      await new Promise<void>((resolve) => (liberar = resolve));
    }, { timeout: 20_000 });
    await new Promise((r) => setTimeout(r, 200));
    await expect(repo.hemovidaDoadorEspelhoRepository.substituirTudo([reg("1")], T0)).rejects.toBeInstanceOf(EspelhoOcupadoError);
    liberar();
    await segurando;
    expect(await repo.hemovidaDoadorEspelhoRepository.contar()).toBe(0);
  });

  it("listar: pré-filtros de tipo, faixa de próxima doação (com/sem data), busca ILIKE escapada, ddd e sempreIncluir", async () => {
    await repo.hemovidaDoadorEspelhoRepository.substituirTudo([
      reg("1", { nome: "ANA 100%", tipoSanguineo: "A+", proximaDoacao: "2026-12-10" }),
      reg("2", { nome: "BIA", tipoSanguineo: "O-", proximaDoacao: "2026-12-25", celular: "75981234567" }),
      reg("3", { nome: "CAIO", tipoSanguineo: "O-", proximaDoacao: null }),
      reg("4", { nome: "ANAX", tipoSanguineo: "B+", proximaDoacao: "2027-03-01" }),
    ], T0);
    const ids = async (f: Parameters<typeof repo.hemovidaDoadorEspelhoRepository.listar>[0]) =>
      (await repo.hemovidaDoadorEspelhoRepository.listar(f)).map((r) => r.registro).sort();

    expect(await ids({})).toEqual(["1", "2", "3", "4"]);
    expect(await ids({ tipos: ["O-"] })).toEqual(["2", "3"]);
    expect(await ids({ proximaAte: "2026-12-20", semProxima: false })).toEqual(["1"]);
    expect(await ids({ proximaApos: "2026-12-20", proximaAte: "2026-12-27", semProxima: false })).toEqual(["2"]);
    expect(await ids({ proximaApos: "2026-12-27", semProxima: true })).toEqual(["3", "4"]);
    expect(await ids({ busca: "ana" })).toEqual(["1", "4"]);
    expect(await ids({ busca: "100%" })).toEqual(["1"]);
    expect(await ids({ busca: "a_a" })).toEqual([]);
    expect(await ids({ ddd: "75" })).toEqual(["2"]);
    expect(await ids({ ddd: "7" })).toEqual(["1", "2", "3", "4"]);
    expect(await ids({ busca: "bia", ddd: "79" })).toEqual([]);
    expect(await ids({ busca: "zzz", sempreIncluir: ["3"] })).toEqual(["3"]);
    expect(await ids({ registros: [] })).toEqual([]);
  });

  it("lease: concede uma vez, recusa enquanto válido, cooldown manual entre réplicas; finalizar libera e atualiza o frescor", async () => {
    const leaseAte = new Date(T0.getTime() + 600_000);
    const a = await sync.adquirirLease({ origem: "MANUAL", agora: T0, leaseAte, manualAntesDe: new Date(T0.getTime() - 300_000), userId: null, empresaId: null });
    expect(a).not.toBeNull();
    expect(await sync.adquirirLease({ origem: "AGENDADO", agora: new Date(T0.getTime() + 1000), leaseAte })).toBeNull();

    await sync.finalizar(a!.execucaoId, { status: "SUCESSO", agora: new Date(T0.getTime() + 2000), duracaoMs: 2000, contadores: { unicos: 5, inseridos: 5 }, erroCodigo: null, totalRegistros: 5 });
    const e1 = await sync.ler();
    expect(e1).toMatchObject({ leaseAte: null, ultimoStatus: "SUCESSO", totalRegistros: 5, falhasConsecutivas: 0, ultimoErroCodigo: null });
    expect(e1.ultimoSucessoEm?.toISOString()).toBe(new Date(T0.getTime() + 2000).toISOString());
    expect(e1.ultimoSyncManualEm?.toISOString()).toBe(T0.toISOString());

    // manual dentro do cooldown: recusado mesmo com o lease livre; agendado passa
    const t2 = new Date(T0.getTime() + 60_000);
    expect(await sync.adquirirLease({ origem: "MANUAL", agora: t2, leaseAte: new Date(t2.getTime() + 600_000), manualAntesDe: new Date(t2.getTime() - 300_000) })).toBeNull();
    const b = await sync.adquirirLease({ origem: "AGENDADO", agora: t2, leaseAte: new Date(t2.getTime() + 600_000) });
    await sync.finalizar(b!.execucaoId, { status: "FALHA", agora: t2, duracaoMs: 10, contadores: {}, erroCodigo: "ETIMEOUT" });
    const e2 = await sync.ler();
    expect(e2).toMatchObject({ ultimoStatus: "FALHA", ultimoErroCodigo: "ETIMEOUT", falhasConsecutivas: 1, totalRegistros: 5 });
    expect(e2.ultimoSucessoEm?.toISOString()).toBe(new Date(T0.getTime() + 2000).toISOString());

    const execs = await prisma.hemovidaDoadorSyncExecucao.findMany({ orderBy: { id: "asc" } });
    expect(execs.map((x) => [x.origem, x.status, x.erroCodigo])).toEqual([["MANUAL", "SUCESSO", null], ["AGENDADO", "FALHA", "ETIMEOUT"]]);
  });

  it("lease vencido (processo morto): outra rodada assume, a execução órfã vira ABORTADO e o fim atrasado da antiga não pisa no estado", async () => {
    const velho = await sync.adquirirLease({ origem: "AGENDADO", agora: T0, leaseAte: new Date(T0.getTime() + 1000) });
    const t1 = new Date(T0.getTime() + 5000);
    const novo = await sync.adquirirLease({ origem: "AGENDADO", agora: t1, leaseAte: new Date(t1.getTime() + 600_000) });
    expect(novo).not.toBeNull();
    const orfa = await prisma.hemovidaDoadorSyncExecucao.findUnique({ where: { id: velho!.execucaoId } });
    expect(orfa).toMatchObject({ status: "ABORTADO", erroCodigo: "LEASE_EXPIRADO" });

    await sync.finalizar(velho!.execucaoId, { status: "SUCESSO", agora: t1, duracaoMs: 1, contadores: {}, erroCodigo: null, totalRegistros: 99 });
    const e = await sync.ler();
    expect(e.ultimoSucessoEm).toBeNull();
    expect(e.leaseAte?.toISOString()).toBe(new Date(t1.getTime() + 600_000).toISOString());
  });

  it("limparExecucoes apaga só as antigas já finalizadas", async () => {
    const a = await sync.adquirirLease({ origem: "CLI", agora: T0, leaseAte: new Date(T0.getTime() + 1000) });
    await sync.finalizar(a!.execucaoId, { status: "SUCESSO", agora: T0, duracaoMs: 1, contadores: {}, erroCodigo: null, totalRegistros: 0 });
    const t1 = new Date(T0.getTime() + 10_000);
    await sync.adquirirLease({ origem: "AGENDADO", agora: t1, leaseAte: new Date(t1.getTime() + 600_000) });
    expect(await sync.limparExecucoes(new Date(T0.getTime() + 20_000))).toBe(1);
    expect(await prisma.hemovidaDoadorSyncExecucao.count()).toBe(1);
  });
});
