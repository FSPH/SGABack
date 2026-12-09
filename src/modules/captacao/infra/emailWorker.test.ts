import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Prisma } from "@prisma/client";
import { createPrismaMock } from "../../../test/prismaMock.ts";

let prismaMock: any = createPrismaMock();
/** Empresas ativas que forEachEmpresa percorre (dbUnscoped): cada varredura roda uma vez por empresa. */
const empresasAtivas = vi.hoisted(() => ({ ids: [1] as number[] }));
vi.mock("../../../platform/db/prisma.ts", () => ({
  db: () => prismaMock,
  dbUnscoped: () => ({ empresaOperadora: { findMany: async () => empresasAtivas.ids.map((id) => ({ id })) } }),
}));

const {
  BACKOFF_MINUTES,
  IMMEDIATE_HEADROOM,
  MAX_ATTEMPTS,
  POLL_INTERVAL_MS,
  STALE_SENDING_MS,
  idleEmailWorker,
  nextAttemptAfter,
  notifyEmailQueued,
  processOutbox,
  startEmailWorker,
} = await import("./emailWorker.ts");
const { setTransport } = await import("../../../platform/mail/mailer.ts");
const { TenantContextError, currentEmpresaId, runUnscoped, runWithTenant } = await import("../../../platform/tenant/tenantContext.ts");

const NOW = new Date("2026-11-02T12:00:00.000Z");
const clock = () => NOW;
const MIN = 60_000;

const claimed = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  toEmail: "maria@example.com",
  subject: "Agendamento confirmado",
  textBody: "texto com link e token",
  htmlBody: "<p>html</p>",
  attempts: 1,
  ...overrides,
});

/** SQL (placeholders "?") + valores de uma chamada do tag `$queryRaw`, com os Prisma.sql aninhados resolvidos. */
function rawCall(i = 0) {
  const [strings, ...values] = prismaMock.$queryRaw.mock.calls[i];
  const q = Prisma.sql(strings, ...values);
  return { sql: q.sql, values: q.values };
}

beforeEach(() => {
  prismaMock = createPrismaMock();
  // count 0: nenhum SENDING preso esgotado (failExhaustedStale) por padrão
  prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.$queryRaw.mockResolvedValue([]);
  empresasAtivas.ids = [1];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await idleEmailWorker();
  setTransport(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("nextAttemptAfter (backoff 1/5/15/60 min, 5 tentativas)", () => {
  it("espera crescente e esgota na 5ª", () => {
    expect(BACKOFF_MINUTES).toEqual([1, 5, 15, 60]);
    expect(MAX_ATTEMPTS).toBe(5);
    const delays = [1, 2, 3, 4].map((n) => (nextAttemptAfter(n, NOW)!.getTime() - NOW.getTime()) / MIN);
    expect(delays).toEqual([1, 5, 15, 60]);
    expect(nextAttemptAfter(5, NOW)).toBeNull();
    expect(nextAttemptAfter(6, NOW)).toBeNull();
  });
});

describe("processOutbox", () => {
  it("sem mailer configurado não toca no banco", async () => {
    expect(await processOutbox({ transport: null })).toEqual({ sent: 0, retried: 0, failed: 0 });
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.updateMany).not.toHaveBeenCalled();
  });

  it("claim atômico: UPDATE ... FOR UPDATE SKIP LOCKED, PENDING vencidos + SENDING presos > 5 min", async () => {
    const transport = { send: vi.fn(async () => {}) };
    await processOutbox({ transport, clock });
    const { sql, values } = rawCall();
    expect(sql).toMatch(/UPDATE "captacao_email_outbox"/);
    expect(sql).toMatch(/SET "status" = 'SENDING', "attempts" = o\."attempts" \+ 1/);
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql).toMatch(/"status" = 'PENDING' AND "next_attempt_at" <= \?/);
    expect(sql).toMatch(/"status" = 'SENDING' AND "updated_at" < \? AND "attempts" < \?/);
    expect(values).toContainEqual(NOW);
    expect(values).toContainEqual(new Date(NOW.getTime() - STALE_SENDING_MS));
    expect(values).toContain(MAX_ATTEMPTS);
    // SENDING preso que já esgotou => FAILED, antes do claim
    expect(prismaMock.captacaoEmailOutbox.updateMany.mock.calls[0][0]).toEqual({
      where: { status: "SENDING", updatedAt: { lt: new Date(NOW.getTime() - STALE_SENDING_MS) }, attempts: { gte: MAX_ATTEMPTS } },
      data: { status: "FAILED", lastError: "STALE_SENDING", updatedAt: NOW },
    });
  });

  it("e-mail de código do doador (sem agendamento): é entregue ao destinatário cadastrado e o corpo com o código é apagado no SENT", async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      claimed({ id: 77, subject: "Seu código de verificação", textBody: "Seu código para recuperar os seus dados de doador: 123456", htmlBody: "<p>123456</p>" }),
    ]);
    const transport = { send: vi.fn(async () => {}) };
    expect(await processOutbox({ transport, clock })).toMatchObject({ sent: 1 });
    expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({ to: "maria@example.com", text: expect.stringContaining("123456") }));
    const sent = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.at(-1)[0];
    expect(sent.where).toEqual({ id: 77, status: "SENDING" });
    expect(sent.data).toMatchObject({ status: "SENT", subject: null, textBody: null, htmlBody: null });
    // O claim não depende de agendamento (sem JOIN): linha com agendamento_id NULL também é reivindicada.
    expect(rawCall().sql).not.toMatch(/captacao_agendamentos|JOIN/i);
  });

  it("envia e marca SENT apagando o corpo (que contém o token); condicional a SENDING", async () => {
    prismaMock.$queryRaw.mockResolvedValue([claimed()]);
    const transport = { send: vi.fn(async () => {}) };
    expect(await processOutbox({ transport, clock })).toMatchObject({ sent: 1 });
    expect(transport.send).toHaveBeenCalledWith({
      to: "maria@example.com",
      subject: "Agendamento confirmado",
      text: "texto com link e token",
      html: "<p>html</p>",
    });
    const sent = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.at(-1)[0];
    expect(sent.where).toEqual({ id: 1, status: "SENDING" });
    expect(sent.data).toMatchObject({ status: "SENT", sentAt: NOW, subject: null, textBody: null, htmlBody: null, lastError: null });
  });

  it("falha de SMTP: volta a PENDING com backoff e lastError só com código (sem PII)", async () => {
    prismaMock.$queryRaw.mockResolvedValue([claimed({ attempts: 2 })]);
    const transport = {
      send: vi.fn(async () => {
        throw Object.assign(new Error("550 mailbox maria@example.com unavailable"), { code: "EENVELOPE", responseCode: 550 });
      }),
    };
    expect(await processOutbox({ transport, clock })).toMatchObject({ retried: 1, sent: 0 });
    const retry = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.at(-1)[0];
    expect(retry.where).toEqual({ id: 1, status: "SENDING" });
    expect(retry.data).toEqual({ status: "PENDING", nextAttemptAt: new Date(NOW.getTime() + 5 * MIN), lastError: "EENVELOPE 550", updatedAt: NOW });
    const logged = (console.warn as any).mock.calls.flat().join(" ");
    expect(logged).not.toContain("maria@");
    // O worker nunca toca no agendamento
    expect(prismaMock.captacaoAgendamento.update).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.delete).not.toHaveBeenCalled();
  });

  it("erro sem código conhecido vira SEND_ERROR (mensagem nunca é gravada)", async () => {
    prismaMock.$queryRaw.mockResolvedValue([claimed()]);
    const transport = { send: vi.fn(async () => Promise.reject(new Error("falhou para maria@example.com"))) };
    await processOutbox({ transport, clock });
    expect(prismaMock.captacaoEmailOutbox.updateMany.mock.calls.at(-1)[0].data.lastError).toBe("SEND_ERROR");
  });

  it("5ª tentativa falhou => FAILED (limite)", async () => {
    prismaMock.$queryRaw.mockResolvedValue([claimed({ attempts: MAX_ATTEMPTS })]);
    const transport = { send: vi.fn(async () => Promise.reject(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))) };
    expect(await processOutbox({ transport, clock })).toMatchObject({ failed: 1, retried: 0 });
    const failed = prismaMock.captacaoEmailOutbox.updateMany.mock.calls.at(-1)[0];
    expect(failed).toEqual({ where: { id: 1, status: "SENDING" }, data: { status: "FAILED", lastError: "ETIMEDOUT", updatedAt: NOW } });
  });

  it("conteúdo apagado (retenção): FAILED MISSING_CONTENT sem chamar o SMTP", async () => {
    prismaMock.$queryRaw.mockResolvedValue([claimed({ htmlBody: null, toEmail: null })]);
    const transport = { send: vi.fn(async () => {}) };
    expect(await processOutbox({ transport, clock })).toMatchObject({ failed: 1 });
    expect(transport.send).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.updateMany.mock.calls.at(-1)[0].data.lastError).toBe("MISSING_CONTENT");
  });

  it("falha ao gravar o resultado não derruba a rodada (a linha fica SENDING e é recuperada depois)", async () => {
    prismaMock.$queryRaw.mockResolvedValue([claimed({ id: 1 }), claimed({ id: 2 })]);
    prismaMock.captacaoEmailOutbox.updateMany
      .mockResolvedValueOnce({ count: 0 }) // failExhaustedStale
      .mockRejectedValueOnce(Object.assign(new Error("db down"), { code: "P1001" }))
      .mockResolvedValue({ count: 1 });
    const transport = { send: vi.fn(async () => {}) };
    expect(await processOutbox({ transport, clock })).toEqual({ sent: 1, retried: 0, failed: 0 });
    expect(transport.send).toHaveBeenCalledTimes(2);
    expect((console.error as any).mock.calls.flat().join(" ")).toContain("id=1: P1001");
  });

  it("dois workers concorrentes: cada e-mail é enviado exatamente uma vez", async () => {
    // Banco em memória: o claim é atômico (como UPDATE ... FOR UPDATE SKIP LOCKED: linha travada é pulada).
    const rows = Array.from({ length: 7 }, (_, i) => ({ ...claimed({ id: i + 1, attempts: 0 }), status: "PENDING" }));
    prismaMock.$queryRaw.mockImplementation(async () => {
      await new Promise((r) => setImmediate(r));
      const batch = rows.filter((r) => r.status === "PENDING").slice(0, 3);
      for (const r of batch) {
        r.status = "SENDING";
        r.attempts++;
      }
      return batch.map((r) => ({ ...r }));
    });
    prismaMock.captacaoEmailOutbox.updateMany.mockImplementation(async ({ where, data }: any) => {
      const r = rows.find((x) => x.id === where.id && (!where.status || x.status === where.status));
      if (r && typeof where.status === "string") Object.assign(r, { status: data.status });
      return { count: r ? 1 : 0 };
    });
    const transport = {
      send: vi.fn(async (_m: { to: string }) => {
        await new Promise((r) => setImmediate(r));
      }),
    };
    const worker = async () => {
      let total = 0;
      for (;;) {
        const before = transport.send.mock.calls.length;
        const r = await processOutbox({ transport, clock, limit: 3 });
        total += r.sent;
        if (transport.send.mock.calls.length === before) return total;
      }
    };
    const [a, b] = await Promise.all([worker(), worker()]);
    expect(a + b).toBe(7);
    expect(transport.send).toHaveBeenCalledTimes(7);
    expect(rows.every((r) => r.status === "SENT" && r.attempts === 1)).toBe(true);
  });
});

describe("notifyEmailQueued (tentativa imediata pós-commit)", () => {
  it("sem id não faz nada", async () => {
    setTransport({ send: vi.fn(async () => {}) });
    notifyEmailQueued(null);
    notifyEmailQueued(undefined);
    await idleEmailWorker();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it("reivindica só aquele id e envia; sem recuperar presos (isso é da varredura)", async () => {
    const transport = { send: vi.fn(async () => {}) };
    setTransport(transport);
    prismaMock.$queryRaw.mockResolvedValue([claimed({ id: 42 })]);
    notifyEmailQueued(42);
    await idleEmailWorker();
    const { sql, values } = rawCall();
    expect(sql).toMatch(/AND "id" = \?/);
    expect(values).toContain(42);
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoEmailOutbox.updateMany.mock.calls.map((c: any) => c[0].data.status)).toEqual(["SENT"]);
  });

  it("nunca lança: erro de banco vai para o log (sem PII)", async () => {
    setTransport({ send: vi.fn(async () => {}) });
    prismaMock.$queryRaw.mockRejectedValue(Object.assign(new Error("conexão com maria@example.com"), { code: "P1001" }));
    expect(() => notifyEmailQueued(7)).not.toThrow();
    await idleEmailWorker();
    const logged = (console.error as any).mock.calls.flat().join(" ");
    expect(logged).toContain("outbox id=7: P1001");
    expect(logged).not.toContain("maria@");
  });

  it("mailer desabilitado: não consulta o banco", async () => {
    setTransport(null);
    notifyEmailQueued(7);
    await idleEmailWorker();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });
});

describe("startEmailWorker", () => {
  it("sem mailer: não agenda nada", async () => {
    setTransport(null);
    const spy = vi.spyOn(globalThis, "setInterval");
    const handle = startEmailWorker();
    expect(spy).not.toHaveBeenCalled();
    await handle.stop();
  });

  it("roda já no start e a cada 30 s com timer unref; rodadas não se sobrepõem; stop limpa", async () => {
    vi.useFakeTimers();
    setTransport({ send: vi.fn(async () => {}) });
    let release: () => void = () => {};
    prismaMock.captacaoEmailOutbox.updateMany.mockImplementation(
      () => new Promise((r) => { release = () => r({ count: 0 }); }),
    );
    const unref = vi.fn();
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
      const t = realSetInterval(fn, ms);
      (t as any).unref = unref;
      return t;
    }) as any);

    const handle = startEmailWorker();
    expect(globalThis.setInterval).toHaveBeenCalledWith(expect.any(Function), POLL_INTERVAL_MS);
    expect(unref).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0); // forEachEmpresa lista as empresas antes de rodar a rodada
    expect(prismaMock.captacaoEmailOutbox.updateMany).toHaveBeenCalledTimes(1);

    // Primeira rodada ainda presa: o tick seguinte é ignorado
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(prismaMock.captacaoEmailOutbox.updateMany).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(prismaMock.captacaoEmailOutbox.updateMany).toHaveBeenCalledTimes(2);
    release();

    await handle.stop();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(prismaMock.captacaoEmailOutbox.updateMany).toHaveBeenCalledTimes(2);
  });

  it("erro na varredura vai para o log e o loop continua", async () => {
    vi.useFakeTimers();
    setTransport({ send: vi.fn(async () => {}) });
    prismaMock.captacaoEmailOutbox.updateMany.mockRejectedValue(Object.assign(new Error("x"), { code: "P1001" }));
    const handle = startEmailWorker(1000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(prismaMock.captacaoEmailOutbox.updateMany).toHaveBeenCalledTimes(2);
    expect((console.error as any).mock.calls.flat().join(" ")).toContain("falha na varredura da empresa 1: P1001");
    await handle.stop();
  });

  it("POR EMPRESA: uma rodada por empresa ativa, cada uma no próprio contexto de tenant; falha numa não impede as outras", async () => {
    vi.useFakeTimers();
    setTransport({ send: vi.fn(async () => {}) });
    empresasAtivas.ids = [3, 5, 8];
    const seen: number[] = [];
    prismaMock.captacaoEmailOutbox.updateMany.mockImplementation(async () => {
      seen.push(currentEmpresaId());
      if (currentEmpresaId() === 5) throw Object.assign(new Error("x"), { code: "P1001" });
      return { count: 0 };
    });
    const handle = startEmailWorker(60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([3, 5, 8]);
    const erros = (console.error as any).mock.calls.flat().join(" ");
    expect(erros).toContain("falha na varredura da empresa 5: P1001");
    expect(erros).not.toContain("empresa 3");
    expect(erros).not.toContain("empresa 8");
    await handle.stop();
  });
});

describe("circuit breaker global por hora (CAPTACAO_EMAIL_MAX_PER_HOUR)", () => {
  const transport = () => ({ send: vi.fn(async () => {}) });

  it("conta SENT na última hora + SENDING (todas as instâncias, no banco)", async () => {
    prismaMock.captacaoEmailOutbox.count.mockResolvedValue(0);
    await processOutbox({ transport: transport(), clock, hourlyCap: 10 });
    expect(prismaMock.captacaoEmailOutbox.count.mock.calls[0][0]).toEqual({
      where: { OR: [{ status: "SENT", sentAt: { gte: new Date(NOW.getTime() - 60 * MIN) } }, { status: "SENDING" }] },
    });
  });

  it("teto atingido: não reivindica nada (PENDING esperam) e avisa no máximo 1x por hora", async () => {
    prismaMock.captacaoEmailOutbox.count.mockResolvedValue(10);
    const t = transport();
    expect(await processOutbox({ transport: t, clock, hourlyCap: 10 })).toEqual({ sent: 0, retried: 0, failed: 0 });
    await processOutbox({ transport: t, clock, hourlyCap: 10 });
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    const warns = (console.warn as any).mock.calls.flat().filter((m: string) => m.includes("teto de 10 e-mails/hora"));
    expect(warns).toHaveLength(1);
    // O aviso é por empresa: outra empresa no teto avisa de novo
    await runWithTenant(2, () => processOutbox({ transport: t, clock, hourlyCap: 10 }));
    expect((console.warn as any).mock.calls.flat().filter((m: string) => m.includes("teto de 10 e-mails/hora"))).toHaveLength(2);
  });

  it("o claim é DA EMPRESA do contexto: empresa_operadora_id no UPDATE e na subconsulta, com o id do contexto", async () => {
    await runWithTenant(7, () => processOutbox({ transport: transport(), clock, hourlyCap: 0 }));
    const { sql, values } = rawCall();
    expect(sql.match(/"empresa_operadora_id" = [?$]/g)).toHaveLength(2);
    expect(values.filter((v: unknown) => v === 7)).toHaveLength(2);
    // sem contexto de tenant não há claim (fail-closed)
    prismaMock.$queryRaw.mockClear();
    await expect(runUnscoped(() => processOutbox({ transport: transport(), clock, hourlyCap: 0 }))).rejects.toThrow(TenantContextError);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it("perto do teto: o claim pede só o que ainda cabe na hora", async () => {
    prismaMock.captacaoEmailOutbox.count.mockResolvedValue(8);
    await processOutbox({ transport: transport(), clock, hourlyCap: 10 });
    expect(rawCall().values).toContain(2);
  });

  it("prioridade sob o teto: CONFIRMATION_REQUEST/CONFIRMATION primeiro, por ordem de criação", async () => {
    await processOutbox({ transport: transport(), clock, hourlyCap: 10 });
    const { sql } = rawCall();
    expect(sql).toMatch(
      /ORDER BY CASE "kind" WHEN 'CONFIRMATION_REQUEST' THEN 0 WHEN 'CONFIRMATION' THEN 0 WHEN 'DONOR_RECOVERY_CODE' THEN 0\s+WHEN 'CANCELLATION' THEN 1 ELSE 2 END ASC,\s+"created_at" ASC, "id" ASC/,
    );
  });

  it("tentativa imediata perto do teto não envia (não fura a fila); com folga envia", async () => {
    prismaMock.captacaoEmailOutbox.count.mockResolvedValue(100 - IMMEDIATE_HEADROOM);
    expect(await processOutbox({ transport: transport(), clock, hourlyCap: 100, onlyId: 7, limit: 1 })).toEqual({
      sent: 0,
      retried: 0,
      failed: 0,
    });
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    // A varredura (sem onlyId) continua servindo a fila com a sobra
    await processOutbox({ transport: transport(), clock, hourlyCap: 100 });
    expect(rawCall().values).toContain(IMMEDIATE_HEADROOM);

    prismaMock.captacaoEmailOutbox.count.mockResolvedValue(100 - IMMEDIATE_HEADROOM - 1);
    await processOutbox({ transport: transport(), clock, hourlyCap: 100, onlyId: 7, limit: 1 });
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
    // Sem teto, a tentativa imediata sempre vai
    await processOutbox({ transport: transport(), clock, hourlyCap: 0, onlyId: 7, limit: 1 });
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(3);
  });

  it("0 desliga o teto (sem contagem); padrão vem do env", async () => {
    await processOutbox({ transport: transport(), clock, hourlyCap: 0 });
    expect(prismaMock.captacaoEmailOutbox.count).not.toHaveBeenCalled();
    expect(rawCall().values).toContain(20);

    process.env.CAPTACAO_EMAIL_MAX_PER_HOUR = "3";
    try {
      prismaMock.captacaoEmailOutbox.count.mockResolvedValue(0);
      await processOutbox({ transport: transport(), clock });
      expect(rawCall(1).values).toContain(3);
    } finally {
      delete process.env.CAPTACAO_EMAIL_MAX_PER_HOUR;
    }
  });
});
