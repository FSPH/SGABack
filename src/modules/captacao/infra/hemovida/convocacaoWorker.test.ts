import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaimOpts, ConvocacaoRepository, EnvioReivindicado } from "../../application/hemovidaConvocacaoPorts.ts";
import { filaDoEnvio, type FilaEnvio } from "../../domain/convocacaoConversa.ts";
import { fakeHasher } from "../../../../test/convocacaoRespostaFakes.ts";

const empresasAtivas = vi.hoisted(() => ({ ids: [1] as number[] }));
vi.mock("../../../../platform/db/prisma.ts", () => ({
  db: () => ({}),
  dbUnscoped: () => ({ empresaOperadora: { findMany: async () => empresasAtivas.ids.map((id) => ({ id })) } }),
}));

const {
  BACKOFF_MINUTES,
  ERRO_CONTATO_BLOQUEADO,
  MAX_ATTEMPTS,
  POLL_INTERVAL_MS,
  STALE_SENDING_MS,
  idleConvocacaoWorker,
  nextAttemptAfter,
  processConvocacoes,
  startConvocacaoWorker,
} = await import("./convocacaoWorker.ts");
const { runWithTenant } = await import("../../../../platform/tenant/tenantContext.ts");

const NOW = new Date("2026-12-17T12:00:00.000Z");
const clock = () => NOW;
const MIN = 60_000;
const EMPRESA = 3;

const envio = (over: Partial<EnvioReivindicado> = {}): EnvioReivindicado => ({
  id: 1,
  registro: "100",
  tipo: "CONVOCACAO",
  telefone: "5579999990000",
  telefoneChave: null,
  texto: "Olá, Ana!",
  attempts: 1,
  ...over,
});

/**
 * `rows`: o claim devolve as da fila pedida (respeitando o limit); `used`: envios na janela da fila CONVOCACAO; `usedResposta`: da
 * fila de respostas.
 */
function fakeRepo(rows: EnvioReivindicado[] = [], used = 0, usedResposta = 0) {
  return {
    criarLote: vi.fn(),
    convocadosDesde: vi.fn(),
    listar: vi.fn(),
    detalhe: vi.fn(),
    claim: vi.fn(async (_empresaId: number, opts: ClaimOpts) => rows.filter((r) => filaDoEnvio(r.tipo) === opts.fila).slice(0, opts.limit)),
    countSentOrSendingSince: vi.fn(async (_empresaId: number, _since: Date, fila: FilaEnvio) => (fila === "CONVOCACAO" ? used : usedResposta)),
    failExhaustedStale: vi.fn(async () => 0),
    marcarEnviado: vi.fn(async () => {}),
    marcarRetry: vi.fn(async () => {}),
    marcarFalha: vi.fn(async () => {}),
    marcarCancelado: vi.fn(async () => {}),
  } satisfies ConvocacaoRepository;
}

/** Claims feitos para uma fila. */
const claimsDa = (repo: ReturnType<typeof fakeRepo>, fila: FilaEnvio) => repo.claim.mock.calls.filter((c) => c[1].fila === fila);

const transportOk = () => ({ send: vi.fn(async () => {}) });
const inTenant = <T>(fn: () => Promise<T>) => runWithTenant(EMPRESA, fn);

beforeEach(() => {
  empresasAtivas.ids = [1];
  // Padrão dos testes antigos: sem chave HMAC (o hasher real não gera chaves de busca); os de bloqueio injetam fakes.
  vi.stubEnv("HEMOVIDA_CONTATO_HMAC_KEY", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await idleConvocacaoWorker();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("nextAttemptAfter", () => {
  it("backoff 1/5/15/60 e null quando esgota", () => {
    BACKOFF_MINUTES.forEach((m, i) => expect(nextAttemptAfter(i + 1, NOW)).toEqual(new Date(NOW.getTime() + m * MIN)));
    expect(nextAttemptAfter(MAX_ATTEMPTS, NOW)).toBeNull();
  });

  it("bordas: 0 tentativas usa o 1º degrau; acima do máximo continua null", () => {
    expect(nextAttemptAfter(0, NOW)).toEqual(new Date(NOW.getTime() + BACKOFF_MINUTES[0] * MIN));
    expect(nextAttemptAfter(MAX_ATTEMPTS + 3, NOW)).toBeNull();
  });
});

describe("processConvocacoes", () => {
  it("sem transporte não faz nada", async () => {
    const repo = fakeRepo([envio()]);
    expect(await inTenant(() => processConvocacoes({ transport: null, repo }))).toEqual({ sent: 0, retried: 0, failed: 0, canceled: 0 });
    expect(repo.claim).not.toHaveBeenCalled();
  });

  it("envia, marca SENT e registra o contato; pausa entre mensagens (não antes da primeira)", async () => {
    const repo = fakeRepo([envio(), envio({ id: 2, registro: "200" })]);
    const transport = transportOk();
    const registrarContato = vi.fn(async () => {});
    const sleep = vi.fn(async () => {});
    const r = await inTenant(() =>
      processConvocacoes({ transport, repo, registrarContato, clock, sleep, hourlyCap: 0, intervaloMs: 2000 }),
    );
    expect(r).toEqual({ sent: 2, retried: 0, failed: 0, canceled: 0 });
    expect(transport.send).toHaveBeenNthCalledWith(1, { to: "5579999990000", text: "Olá, Ana!" });
    expect(repo.marcarEnviado).toHaveBeenCalledWith(1, NOW);
    expect(registrarContato).toHaveBeenCalledWith("100", EMPRESA);
    expect(registrarContato).toHaveBeenCalledWith("200", EMPRESA);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2000);
    // 1º a fila de respostas (vazia aqui), depois a convocação com o que sobrou do lote.
    const staleBefore = new Date(NOW.getTime() - STALE_SENDING_MS);
    expect(repo.claim.mock.calls).toEqual([
      [EMPRESA, { now: NOW, staleBefore, limit: 10, maxAttempts: MAX_ATTEMPTS, fila: "RESPOSTA" }],
      [EMPRESA, { now: NOW, staleBefore, limit: 10, maxAttempts: MAX_ATTEMPTS, fila: "CONVOCACAO" }],
    ]);
    expect(repo.failExhaustedStale).toHaveBeenCalledWith(EMPRESA, new Date(NOW.getTime() - STALE_SENDING_MS), MAX_ATTEMPTS, NOW);
  });

  it("intervalo 0 não pausa", async () => {
    const sleep = vi.fn(async () => {});
    await inTenant(() =>
      processConvocacoes({ transport: transportOk(), repo: fakeRepo([envio(), envio({ id: 2 })]), registrarContato: vi.fn(async () => {}), clock, sleep, hourlyCap: 0, intervaloMs: 0 }),
    );
    expect(sleep).not.toHaveBeenCalled();
  });

  it("falha no envio => retry com backoff e só o código do erro (nunca a mensagem da API)", async () => {
    const repo = fakeRepo([envio({ attempts: 2 })]);
    const transport = { send: vi.fn(async () => { throw new Error("Evolution API erro 500: número 5579999990000 inválido"); }) };
    const r = await inTenant(() => processConvocacoes({ transport, repo, clock, sleep: async () => {}, hourlyCap: 0 }));
    expect(r).toEqual({ sent: 0, retried: 1, failed: 0, canceled: 0 });
    expect(repo.marcarRetry).toHaveBeenCalledWith(1, new Date(NOW.getTime() + 5 * MIN), "SEND_ERROR", NOW);
    expect(JSON.stringify(repo.marcarRetry.mock.calls)).not.toContain("5579999990000");
  });

  it("falha na última tentativa => FAILED", async () => {
    const repo = fakeRepo([envio({ attempts: MAX_ATTEMPTS })]);
    const transport = { send: vi.fn(async () => { throw Object.assign(new Error("x"), { code: "ETIMEDOUT" }); }) };
    const r = await inTenant(() => processConvocacoes({ transport, repo, clock, sleep: async () => {}, hourlyCap: 0 }));
    expect(r.failed).toBe(1);
    expect(repo.marcarFalha).toHaveBeenCalledWith(1, "ETIMEDOUT", NOW);
  });

  it("sem telefone/texto => FAILED MISSING_CONTENT sem enviar", async () => {
    const repo = fakeRepo([envio({ telefone: null })]);
    const transport = transportOk();
    const r = await inTenant(() => processConvocacoes({ transport, repo, clock, hourlyCap: 0 }));
    expect(r.failed).toBe(1);
    expect(transport.send).not.toHaveBeenCalled();
    expect(repo.marcarFalha).toHaveBeenCalledWith(1, "MISSING_CONTENT", NOW);
  });

  it("falha ao registrar contato não desfaz o envio", async () => {
    const repo = fakeRepo([envio()]);
    const r = await inTenant(() =>
      processConvocacoes({ transport: transportOk(), repo, clock, hourlyCap: 0, registrarContato: async () => { throw new Error("db"); } }),
    );
    expect(r.sent).toBe(1);
    expect(repo.marcarEnviado).toHaveBeenCalled();
  });

  it("falha ao gravar o resultado: conta nada e segue (a linha fica SENDING e é recuperada)", async () => {
    const repo = fakeRepo([envio(), envio({ id: 2 })]);
    repo.marcarEnviado.mockRejectedValueOnce(new Error("db"));
    const r = await inTenant(() =>
      processConvocacoes({ transport: transportOk(), repo, clock, sleep: async () => {}, hourlyCap: 0, registrarContato: async () => {} }),
    );
    expect(r.sent).toBe(1);
  });

  it("teto por hora: esgotado => não reivindica; parcial => limita o lote", async () => {
    const cheio = fakeRepo([envio()], 60);
    expect(await inTenant(() => processConvocacoes({ transport: transportOk(), repo: cheio, clock, hourlyCap: 60 }))).toEqual({ sent: 0, retried: 0, failed: 0, canceled: 0 });
    expect(claimsDa(cheio, "CONVOCACAO")).toEqual([]);
    expect(cheio.countSentOrSendingSince).toHaveBeenCalledWith(EMPRESA, new Date(NOW.getTime() - 60 * MIN), "CONVOCACAO");

    const parcial = fakeRepo([], 57);
    await inTenant(() => processConvocacoes({ transport: transportOk(), repo: parcial, clock, hourlyCap: 60 }));
    expect(claimsDa(parcial, "CONVOCACAO")[0][1].limit).toBe(3);
  });

  it.each(BACKOFF_MINUTES.map((m, i) => [i + 1, m] as const))(
    "backoff pelo worker: falha na tentativa %i => PENDING de novo em %i min (sem FAILED, sem contato)",
    async (attempts, minutos) => {
      const repo = fakeRepo([envio({ attempts })]);
      const registrarContato = vi.fn(async () => {});
      const transport = { send: vi.fn(async () => { throw new Error("x"); }) };
      const r = await inTenant(() => processConvocacoes({ transport, repo, registrarContato, clock, hourlyCap: 0 }));
      expect(r).toEqual({ sent: 0, retried: 1, failed: 0, canceled: 0 });
      expect(repo.marcarRetry).toHaveBeenCalledWith(1, new Date(NOW.getTime() + minutos * MIN), "SEND_ERROR", NOW);
      expect(repo.marcarFalha).not.toHaveBeenCalled();
      expect(repo.marcarEnviado).not.toHaveBeenCalled();
      expect(registrarContato).not.toHaveBeenCalled();
    },
  );

  it("FAILED final: sem retry, sem contato, e o lastError/log nunca levam o telefone", async () => {
    const repo = fakeRepo([envio({ attempts: MAX_ATTEMPTS })]);
    const registrarContato = vi.fn(async () => {});
    const transport = { send: vi.fn(async () => { throw new Error("número 5579999990000 não existe no WhatsApp"); }) };
    const r = await inTenant(() => processConvocacoes({ transport, repo, registrarContato, clock, hourlyCap: 0 }));
    expect(r).toEqual({ sent: 0, retried: 0, failed: 1, canceled: 0 });
    expect(repo.marcarFalha).toHaveBeenCalledWith(1, "SEND_ERROR", NOW);
    expect(repo.marcarRetry).not.toHaveBeenCalled();
    expect(registrarContato).not.toHaveBeenCalled();
    const logs = JSON.stringify([vi.mocked(console.warn).mock.calls, vi.mocked(console.error).mock.calls]);
    expect(logs).not.toContain("5579999990000");
    expect(logs).not.toContain("Olá, Ana");
  });

  it("sucesso: só marca SENT (nada de retry/falha); o resto do lote segue após um retry", async () => {
    const repo = fakeRepo([envio({ id: 1 }), envio({ id: 2, registro: "200" })]);
    const transport = { send: vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(undefined) };
    const r = await inTenant(() =>
      processConvocacoes({ transport, repo, registrarContato: vi.fn(async () => {}), clock, sleep: async () => {}, hourlyCap: 0 }),
    );
    expect(r).toEqual({ sent: 1, retried: 1, failed: 0, canceled: 0 });
    expect(repo.marcarRetry).toHaveBeenCalledTimes(1);
    expect(repo.marcarRetry).toHaveBeenCalledWith(1, expect.any(Date), "SEND_ERROR", NOW);
    expect(repo.marcarEnviado).toHaveBeenCalledTimes(1);
    expect(repo.marcarEnviado).toHaveBeenCalledWith(2, NOW);
    expect(repo.marcarFalha).not.toHaveBeenCalled();
  });

  it("não reenvia: só envia o que o claim devolveu (SENT/FAILED nunca são reivindicados)", async () => {
    const repo = fakeRepo([]);
    const transport = transportOk();
    expect(await inTenant(() => processConvocacoes({ transport, repo, clock, hourlyCap: 0 }))).toEqual({ sent: 0, retried: 0, failed: 0, canceled: 0 });
    expect(transport.send).not.toHaveBeenCalled();
    expect(repo.marcarEnviado).not.toHaveBeenCalled();
  });

  it("texto ausente também => FAILED MISSING_CONTENT sem enviar", async () => {
    const repo = fakeRepo([envio({ texto: null })]);
    const transport = transportOk();
    await inTenant(() => processConvocacoes({ transport, repo, clock, hourlyCap: 0 }));
    expect(transport.send).not.toHaveBeenCalled();
    expect(repo.marcarFalha).toHaveBeenCalledWith(1, "MISSING_CONTENT", NOW);
  });

  it("isolamento: a rodada usa SÓ a empresa do contexto em todas as chamadas do repositório", async () => {
    const repo = fakeRepo([envio()]);
    await inTenant(() => processConvocacoes({ transport: transportOk(), repo, registrarContato: vi.fn(async () => {}), clock, hourlyCap: 60 }));
    expect(repo.failExhaustedStale).toHaveBeenCalledWith(EMPRESA, expect.any(Date), MAX_ATTEMPTS, NOW);
    expect(repo.countSentOrSendingSince.mock.calls[0][0]).toBe(EMPRESA);
    expect(repo.claim.mock.calls[0][0]).toBe(EMPRESA);
  });

  it("SENDING presos esgotados contam como falha", async () => {
    const repo = fakeRepo();
    repo.failExhaustedStale.mockResolvedValue(2);
    expect((await inTenant(() => processConvocacoes({ transport: transportOk(), repo, clock, hourlyCap: 0 }))).failed).toBe(2);
  });
});

describe("processConvocacoes: bloqueio do contato antes do envio", () => {
  const TEL = "5579999990000";
  const comBloqueio = (chaves: string[]) => ({ bloqueadas: vi.fn(async (cs: readonly string[]) => new Set(cs.filter((c) => chaves.includes(c)))) });

  it("bloqueado entre o enfileiramento e o claim (chave gravada no envio) => CANCELED CONTATO_BLOQUEADO, sem enviar nem registrar contato", async () => {
    const repo = fakeRepo([envio({ telefoneChave: "k:gravada" })]);
    const transport = transportOk();
    const registrarContato = vi.fn(async () => {});
    const bloqueios = comBloqueio(["k:gravada"]);
    const r = await inTenant(() => processConvocacoes({ transport, repo, registrarContato, bloqueios, hasher: fakeHasher, clock, hourlyCap: 0 }));
    expect(r).toEqual({ sent: 0, retried: 0, failed: 0, canceled: 1 });
    expect(transport.send).not.toHaveBeenCalled();
    expect(repo.marcarCancelado).toHaveBeenCalledWith(1, ERRO_CONTATO_BLOQUEADO, NOW);
    expect(ERRO_CONTATO_BLOQUEADO).toBe("CONTATO_BLOQUEADO");
    expect(repo.marcarEnviado).not.toHaveBeenCalled();
    expect(registrarContato).not.toHaveBeenCalled();
    // chave gravada + chaves de busca do telefone (atual e anterior da rotação)
    expect([...bloqueios.bloqueadas.mock.calls[0][0]].sort()).toEqual([`k:${TEL}`, "k:gravada", `old:${TEL}`].sort());
  });

  it("envio antigo sem chave gravada: a chave é calculada do telefone (inclusive a anterior da rotação)", async () => {
    const repo = fakeRepo([envio({ telefoneChave: null })]);
    const transport = transportOk();
    const r = await inTenant(() => processConvocacoes({ transport, repo, bloqueios: comBloqueio([`old:${TEL}`]), hasher: fakeHasher, clock, hourlyCap: 0 }));
    expect(r.canceled).toBe(1);
    expect(transport.send).not.toHaveBeenCalled();
  });

  it("não bloqueado: envia normalmente; o resto do lote segue depois de um cancelado", async () => {
    const repo = fakeRepo([envio({ id: 1, telefoneChave: "k:a" }), envio({ id: 2, registro: "200", telefoneChave: "k:b" })]);
    const transport = transportOk();
    const r = await inTenant(() =>
      processConvocacoes({ transport, repo, registrarContato: vi.fn(async () => {}), bloqueios: comBloqueio(["k:a"]), hasher: { ...fakeHasher, configurado: () => false }, clock, sleep: async () => {}, hourlyCap: 0 }),
    );
    expect(r).toEqual({ sent: 1, retried: 0, failed: 0, canceled: 1 });
    expect(repo.marcarCancelado).toHaveBeenCalledWith(1, "CONTATO_BLOQUEADO", NOW);
    expect(repo.marcarEnviado).toHaveBeenCalledWith(2, NOW);
  });

  it("sem chave nenhuma (sem HMAC e sem chave gravada): não consulta o bloqueio e envia", async () => {
    const repo = fakeRepo([envio()]);
    const bloqueios = comBloqueio([]);
    const r = await inTenant(() => processConvocacoes({ transport: transportOk(), repo, registrarContato: vi.fn(async () => {}), bloqueios, hasher: { ...fakeHasher, configurado: () => false }, clock, hourlyCap: 0 }));
    expect(r.sent).toBe(1);
    expect(bloqueios.bloqueadas).not.toHaveBeenCalled();
  });

  it("CONFIRMA_BLOQUEIO chega a quem pediu para parar (não é barrado pelo próprio bloqueio)", async () => {
    const repo = fakeRepo([envio({ tipo: "CONFIRMA_BLOQUEIO", telefoneChave: "k:x" })]);
    const transport = transportOk();
    const bloqueios = comBloqueio(["k:x"]);
    const r = await inTenant(() => processConvocacoes({ transport, repo, bloqueios, hasher: fakeHasher, clock, hourlyCap: 0 }));
    expect(r.sent).toBe(1);
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(bloqueios.bloqueadas).not.toHaveBeenCalled();
  });

  it("outra resposta automática para contato bloqueado também é cancelada", async () => {
    const repo = fakeRepo([envio({ tipo: "RESPOSTA_NAO", telefoneChave: "k:x" })]);
    const r = await inTenant(() => processConvocacoes({ transport: transportOk(), repo, bloqueios: comBloqueio(["k:x"]), hasher: fakeHasher, clock, hourlyCap: 0 }));
    expect(r.canceled).toBe(1);
  });

  it("falha ao consultar o bloqueio: não envia (fica SENDING e é recuperado), log só com o código", async () => {
    const repo = fakeRepo([envio({ telefoneChave: "k:x" })]);
    const transport = transportOk();
    const bloqueios = { bloqueadas: vi.fn(async () => { throw Object.assign(new Error(`tel ${TEL}`), { code: "ECONNRESET" }); }) };
    const r = await inTenant(() => processConvocacoes({ transport, repo, bloqueios, hasher: fakeHasher, clock, hourlyCap: 0 }));
    expect(r).toEqual({ sent: 0, retried: 0, failed: 0, canceled: 0 });
    expect(transport.send).not.toHaveBeenCalled();
    expect([repo.marcarEnviado, repo.marcarFalha, repo.marcarRetry, repo.marcarCancelado].map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0]);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(TEL);
  });
});

describe("processConvocacoes: respostas automáticas x convocação (filas, tetos e contato)", () => {
  const resposta = (id: number, over: Partial<EnvioReivindicado> = {}) => envio({ id, tipo: "RESPOSTA_SIM", registro: `R${id}`, ...over });

  it("resposta automática enviada: marca SENT mas NÃO registra contato (só a convocação registra)", async () => {
    const repo = fakeRepo([resposta(7), envio({ id: 8, registro: "800" })]);
    const registrarContato = vi.fn(async () => {});
    const r = await inTenant(() => processConvocacoes({ transport: transportOk(), repo, registrarContato, clock, sleep: async () => {}, hourlyCap: 0, respostaHourlyCap: 0 }));
    expect(r.sent).toBe(2);
    expect(repo.marcarEnviado).toHaveBeenCalledWith(7, NOW);
    expect(repo.marcarEnviado).toHaveBeenCalledWith(8, NOW);
    expect(registrarContato.mock.calls).toEqual([["800", EMPRESA]]);
  });

  it("prioridade: respostas são reivindicadas e enviadas ANTES da convocação, com pausa entre todas as mensagens", async () => {
    const repo = fakeRepo([envio({ id: 1, telefone: "5579000000001" }), resposta(2, { telefone: "5579000000002" })]);
    const transport = transportOk();
    const sleep = vi.fn(async () => {});
    await inTenant(() => processConvocacoes({ transport, repo, registrarContato: vi.fn(async () => {}), clock, sleep, hourlyCap: 0, respostaHourlyCap: 0, intervaloMs: 500 }));
    expect(repo.claim.mock.calls.map((c) => c[1].fila)).toEqual(["RESPOSTA", "CONVOCACAO"]);
    expect(transport.send.mock.calls.map((c) => (c as unknown as [{ to: string }])[0].to)).toEqual(["5579000000002", "5579000000001"]);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("as filas dividem o lote da rodada: respostas que lotam o lote deixam a convocação para a próxima rodada", async () => {
    const repo = fakeRepo([...Array.from({ length: 3 }, (_, i) => resposta(i + 1)), envio({ id: 99 })]);
    await inTenant(() => processConvocacoes({ transport: transportOk(), repo, clock, sleep: async () => {}, hourlyCap: 0, respostaHourlyCap: 0, limit: 3 }));
    expect(claimsDa(repo, "CONVOCACAO")).toEqual([]);

    const sobra = fakeRepo([resposta(1), envio({ id: 99 })]);
    await inTenant(() => processConvocacoes({ transport: transportOk(), repo: sobra, registrarContato: vi.fn(async () => {}), clock, sleep: async () => {}, hourlyCap: 0, respostaHourlyCap: 0, limit: 3 }));
    expect(claimsDa(sobra, "CONVOCACAO")[0][1].limit).toBe(2);
  });

  it("teto da convocação esgotado NÃO segura as respostas (cada fila conta só o seu tipo)", async () => {
    const repo = fakeRepo([resposta(1), envio({ id: 2 })], 60, 0);
    const r = await inTenant(() => processConvocacoes({ transport: transportOk(), repo, clock, hourlyCap: 60, respostaHourlyCap: 300 }));
    expect(r.sent).toBe(1);
    expect(repo.marcarEnviado).toHaveBeenCalledWith(1, NOW);
    expect(claimsDa(repo, "CONVOCACAO")).toEqual([]);
    expect(repo.countSentOrSendingSince).toHaveBeenCalledWith(EMPRESA, new Date(NOW.getTime() - 60 * MIN), "RESPOSTA");
    expect(repo.countSentOrSendingSince).toHaveBeenCalledWith(EMPRESA, new Date(NOW.getTime() - 60 * MIN), "CONVOCACAO");
  });

  it("teto anti-loop das respostas: esgotado pausa SÓ a fila de respostas (a convocação segue) e avisa no log", async () => {
    const repo = fakeRepo([resposta(1), envio({ id: 2 })], 0, 300);
    const r = await inTenant(() =>
      processConvocacoes({ transport: transportOk(), repo, registrarContato: vi.fn(async () => {}), clock: () => new Date(NOW.getTime() + 7 * 24 * 60 * MIN), hourlyCap: 60, respostaHourlyCap: 300 }),
    );
    expect(r.sent).toBe(1);
    expect(claimsDa(repo, "RESPOSTA")).toEqual([]);
    expect(claimsDa(repo, "CONVOCACAO")).toHaveLength(1);
    expect(vi.mocked(console.warn).mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/teto de 300 mensagens\/hora \(respostas automáticas\) atingido/));
  });

  it("teto parcial das respostas limita o claim delas", async () => {
    const repo = fakeRepo([], 0, 298);
    await inTenant(() => processConvocacoes({ transport: transportOk(), repo, clock, hourlyCap: 0, respostaHourlyCap: 300 }));
    expect(claimsDa(repo, "RESPOSTA")[0][1].limit).toBe(2);
  });
});

describe("startConvocacaoWorker", () => {
  it("sem transporte não agenda nada", async () => {
    const repo = fakeRepo();
    const h = startConvocacaoWorker({ transport: null, repo });
    await h.stop();
    expect(repo.claim).not.toHaveBeenCalled();
  });

  it("roda uma vez por empresa ativa (no contexto dela) e de novo a cada intervalo", async () => {
    vi.useFakeTimers();
    empresasAtivas.ids = [1, 2];
    const repo = fakeRepo();
    const h = startConvocacaoWorker({ transport: transportOk(), repo, hourlyCap: 0 });
    await vi.advanceTimersByTimeAsync(0);
    await idleConvocacaoWorker();
    // Uma rodada por empresa = um claim por fila (respostas e convocação).
    expect(repo.claim.mock.calls.map((c) => c[0])).toEqual([1, 1, 2, 2]);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    await idleConvocacaoWorker();
    expect(repo.claim).toHaveBeenCalledTimes(8);
    await h.stop();
  });

  it("falha numa empresa não impede as demais", async () => {
    empresasAtivas.ids = [1, 2];
    const repo = fakeRepo();
    repo.failExhaustedStale.mockRejectedValueOnce(new Error("boom"));
    const h = startConvocacaoWorker({ transport: transportOk(), repo, hourlyCap: 0 });
    await idleConvocacaoWorker();
    await h.stop();
    expect(repo.claim.mock.calls.map((c) => c[0])).toEqual([2, 2]);
  });
});
