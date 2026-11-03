import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NOW, PEPPER, SLOT, SLOT_2, SLOT_3, agendaRow, appointmentBody, questionarioRow } from "../test/captacaoFixtures.ts";

/**
 * Banco em memória no estilo de Room.concurrency.test.ts: o lock da agenda só é adquirido quando a
 * transação executa `tx.$queryRaw` (SELECT ... FOR UPDATE) e vale até o fim da transação. Toda
 * leitura/escrita cede o event loop: SEM o lock antes de contar as vagas, criações paralelas passariam
 * todas pela checagem. O índice parcial (agenda, pessoa, dia) WHERE status IN (AGENDADO, PENDENTE) é
 * simulado no create (P2002). Pendentes no prazo ocupam vaga; vencidos viram EXPIRADO (updateMany) antes.
 */
type Row = {
  id: number;
  agendaId: number;
  slotStart: Date;
  slotDate: Date;
  status: string;
  confirmExpiresAt: Date | null;
  personKey: string;
  donorEmail: string;
  ipHash: string | null;
};

const HOLDING = ["AGENDADO", "PENDENTE_CONFIRMACAO"];

/** Avalia o `holdingWhere(now)` do model: AGENDADO ou pendente com prazo > now. */
function matchesHolding(r: Row, where: any): boolean {
  const pending = where.OR.find((o: any) => o.status === "PENDENTE_CONFIRMACAO");
  return (
    r.status === "AGENDADO" ||
    (r.status === "PENDENTE_CONFIRMACAO" && r.confirmExpiresAt!.getTime() > pending.confirmExpiresAt.gt.getTime())
  );
}

function createFakeDb(agenda: ReturnType<typeof agendaRow>, seed: Partial<Row>[] = []) {
  const rows: Row[] = [];
  const outbox: { agendamentoId: number; kind: string }[] = [];
  let seq = 1;
  for (const s of seed) {
    const id = seq++;
    rows.push({
      id,
      agendaId: agenda.id,
      slotStart: new Date(SLOT),
      slotDate: new Date("2026-11-03T00:00:00Z"),
      status: "AGENDADO",
      confirmExpiresAt: null,
      personKey: `seed-${id}`,
      donorEmail: "seed@example.com",
      ipHash: null,
      ...s,
    });
  }
  let locked = false;
  const waiters: Array<() => void> = [];
  const tick = () => new Promise<void>((r) => setImmediate(r));
  const acquire = async () => {
    while (locked) await new Promise<void>((r) => waiters.push(r));
    locked = true;
  };
  const release = () => {
    locked = false;
    waiters.shift()?.();
  };

  const questionario = questionarioRow();
  const readOnly = {
    captacaoQuestionario: { findUnique: async () => { await tick(); return questionario; } },
  };

  const makeTx = () => {
    let held = false;
    return {
      $queryRaw: async () => {
        await acquire();
        held = true;
        return [{ id: agenda.id }];
      },
      captacaoAgenda: { findUnique: async () => { await tick(); return agenda; } },
      captacaoAgendamento: {
        findMany: async ({ where }: any) => {
          await tick();
          return rows
            .filter((r) => r.agendaId === where.agendaId && matchesHolding(r, where))
            .filter((r) => r.slotDate.getTime() >= where.slotDate.gte.getTime() && r.slotDate.getTime() <= where.slotDate.lte.getTime())
            .map((r) => ({ slotStart: r.slotStart, personKey: r.personKey, ipHash: r.ipHash }));
        },
        // Agendamento ativo da pessoa no dia (aviso de tentativa duplicada).
        findFirst: async ({ where }: any) => {
          await tick();
          const r = rows.find(
            (x) =>
              x.agendaId === where.agendaId &&
              x.personKey === where.personKey &&
              x.slotDate.getTime() === where.slotDate.getTime() &&
              matchesHolding(x, where),
          );
          return r ? { id: r.id, status: r.status, slotStart: r.slotStart, donorEmail: r.donorEmail } : null;
        },
        // Só a expiração de pendentes vencidos passa por aqui na criação.
        updateMany: async ({ where, data }: any) => {
          await tick();
          const hit = rows.filter(
            (r) =>
              r.agendaId === where.agendaId &&
              r.status === where.status &&
              r.confirmExpiresAt!.getTime() <= where.confirmExpiresAt.lte.getTime(),
          );
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        },
        create: async ({ data }: any) => {
          await tick();
          const dup = rows.some(
            (r) =>
              HOLDING.includes(r.status) &&
              r.agendaId === data.agendaId &&
              r.personKey === data.personKey &&
              r.slotDate.getTime() === data.slotDate.getTime(),
          );
          if (dup) throw Object.assign(new Error("Unique constraint"), { code: "P2002", name: "PrismaClientKnownRequestError" });
          const row = { id: seq++, ...data };
          rows.push(row);
          return row;
        },
      },
      captacaoEmailQuota: {
        count: async () => 0,
        create: async () => {
          await tick();
          return { id: 1 };
        },
      },
      captacaoEmailOutbox: {
        create: async ({ data }: any) => {
          await tick();
          outbox.push(data);
          return { id: outbox.length, status: "PENDING", lastError: null };
        },
      },
      __release: () => { if (held) release(); },
    };
  };

  return {
    rows,
    outbox,
    ...readOnly,
    $transaction: async (cb: (tx: any) => Promise<any>) => {
      const tx = makeTx();
      try {
        return await cb(tx);
      } finally {
        tx.__release();
      }
    },
  };
}

let fake: ReturnType<typeof createFakeDb>;
vi.mock("../lib/prisma.ts", () => ({ db: () => fake }));
vi.mock("./emailWorker.ts", () => ({ notifyEmailQueued: () => {} }));

const { parseAppointmentRequest, evaluateAppointment, persistAppointment } = await import("./captacaoBooking.ts");
const { createCaptacaoHasher } = await import("./captacaoToken.ts");
const { CaptacaoError } = await import("./captacaoErrors.ts");
const { setTransport } = await import("./mailer.ts");

const hasher = createCaptacaoHasher(PEPPER);
const MINUTE = 60_000;

async function book(agenda: ReturnType<typeof agendaRow>, email: string, slotStart = SLOT, ipHash: string | null = null) {
  const parsed = parseAppointmentRequest(agenda as any, appointmentBody({ slotStart, donor: { name: "Doador", email } }), hasher);
  const prepared = await evaluateAppointment(agenda as any, parsed);
  try {
    await persistAppointment(agenda as any, prepared, { ipHash, now: NOW });
    return "ok";
  } catch (err) {
    if (err instanceof CaptacaoError) return err.code;
    throw err;
  }
}

beforeEach(() => setTransport({ send: async () => {} }));
afterEach(() => setTransport(undefined));

describe("persistAppointment — concorrência (SELECT ... FOR UPDATE na agenda)", () => {
  it("N+1 pessoas no mesmo bloco com N vagas: exatamente N pendentes e 1 SLOT_FULL", async () => {
    const agenda = agendaRow({ slotCapacity: 3 });
    fake = createFakeDb(agenda);
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => book(agenda, `p${i}@example.com`)));

    expect(results.filter((r) => r === "ok")).toHaveLength(3);
    expect(results.filter((r) => r === "SLOT_FULL")).toHaveLength(1);
    expect(fake.rows).toHaveLength(3);
    expect(fake.rows.every((r) => r.status === "PENDENTE_CONFIRMACAO")).toBe(true);
    // Cada sucesso enfileirou exatamente um pedido de confirmação na mesma transação
    expect(fake.outbox).toHaveLength(3);
    expect(fake.outbox.every((o) => o.kind === "CONFIRMATION_REQUEST")).toBe(true);
  });

  it("limite diário vale entre blocos diferentes: dailyCapacity=2 com 3 pedidos paralelos => 2 sucessos", async () => {
    const agenda = agendaRow({ slotCapacity: 5, dailyCapacity: 2 });
    fake = createFakeDb(agenda);
    const results = await Promise.all([
      book(agenda, "a@example.com", SLOT),
      book(agenda, "b@example.com", SLOT_2),
      book(agenda, "c@example.com", SLOT_3),
    ]);
    expect(results.filter((r) => r === "ok")).toHaveLength(2);
    expect(results.filter((r) => r === "SLOT_FULL")).toHaveLength(1);
    expect(fake.rows).toHaveLength(2);
  });

  it("mesma pessoa em paralelo no mesmo dia (blocos diferentes): um registro; os demais recebem a mesma resposta + aviso", async () => {
    const agenda = agendaRow({ slotCapacity: 5 });
    fake = createFakeDb(agenda);
    const results = await Promise.all([
      book(agenda, "maria@example.com", SLOT),
      book(agenda, "MARIA@example.com", SLOT_2),
      book(agenda, "maria+outra@example.com", SLOT_3),
    ]);
    // Resposta uniforme: ninguém descobre que a pessoa já tinha agendamento
    expect(results).toEqual(["ok", "ok", "ok"]);
    expect(fake.rows).toHaveLength(1);
    expect(fake.outbox.map((o) => o.kind).sort()).toEqual(["CONFIRMATION_REQUEST", "DUPLICATE_ATTEMPT", "DUPLICATE_ATTEMPT"]);
    // O aviso vai para o e-mail do agendamento que já existe, sem token
    const notices = fake.outbox.filter((o: any) => o.kind === "DUPLICATE_ATTEMPT") as any[];
    expect(notices.every((o) => o.agendamentoId === fake.rows[0].id && o.toEmail === fake.rows[0].donorEmail)).toBe(true);
    expect(notices.every((o) => !/[A-Za-z0-9_-]{43}/.test(o.textBody))).toBe(true);
  });

  it("teto por ipHash conferido sob o lock: 8 pedidos paralelos da mesma rede com teto 3 => exatamente 3", async () => {
    process.env.CAPTACAO_MAX_PER_IP_DAY = "3";
    try {
      const agenda = agendaRow({ slotCapacity: 50 });
      fake = createFakeDb(agenda);
      const ipHash = hasher.ipHash("203.0.113.7");
      const results = await Promise.all([
        ...Array.from({ length: 8 }, (_, i) => book(agenda, `ip${i}@example.com`, SLOT, ipHash)),
        book(agenda, "outra-rede@example.com", SLOT_2, hasher.ipHash("198.51.100.1")),
      ]);
      expect(results.filter((r) => r === "ok")).toHaveLength(4);
      expect(results.filter((r) => r === "IP_DAILY_LIMIT")).toHaveLength(5);
      expect(fake.rows.filter((r) => r.ipHash === ipHash)).toHaveLength(3);
    } finally {
      delete process.env.CAPTACAO_MAX_PER_IP_DAY;
    }
  });
});

describe("double opt-in — pendente no prazo segura a vaga, expirado não", () => {
  const future = new Date(NOW.getTime() + 10 * MINUTE);
  const past = new Date(NOW.getTime() - MINUTE);

  it("pendente no prazo conta vaga: bloco de 2 com 1 AGENDADO + 1 pendente => SLOT_FULL", async () => {
    const agenda = agendaRow({ slotCapacity: 2 });
    fake = createFakeDb(agenda, [{}, { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: future }]);
    expect(await book(agenda, "nova@example.com")).toBe("SLOT_FULL");
    expect(fake.rows).toHaveLength(2);
  });

  it("pendentes vencidos viram EXPIRADO sob o lock e liberam as vagas: 3 paralelos para 2 vagas => 2 sucessos", async () => {
    const agenda = agendaRow({ slotCapacity: 2 });
    fake = createFakeDb(agenda, [
      { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: past },
      { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: past },
    ]);
    const results = await Promise.all(Array.from({ length: 3 }, (_, i) => book(agenda, `n${i}@example.com`)));
    expect(results.filter((r) => r === "ok")).toHaveLength(2);
    expect(results.filter((r) => r === "SLOT_FULL")).toHaveLength(1);
    expect(fake.rows.filter((r) => r.status === "EXPIRADO")).toHaveLength(2);
  });

  it("mesma pessoa: pendente no prazo segura a chave (sem novo registro); vencido libera a chave pessoa/dia", async () => {
    const agenda = agendaRow({ slotCapacity: 5 });
    const personKey = hasher.personKey({ email: "maria@example.com" });
    fake = createFakeDb(agenda, [{ status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: future, personKey }]);
    expect(await book(agenda, "maria@example.com", SLOT_2)).toBe("ok");
    expect(fake.rows).toHaveLength(1);
    expect(fake.outbox).toMatchObject([{ kind: "DUPLICATE_ATTEMPT" }]);

    fake = createFakeDb(agenda, [{ status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: past, personKey }]);
    expect(await book(agenda, "maria@example.com", SLOT_2)).toBe("ok");
    expect(fake.rows).toHaveLength(2);
    expect(fake.outbox).toMatchObject([{ kind: "CONFIRMATION_REQUEST" }]);
  });

  it("teto por IP conta pendentes no prazo e ignora vencidos", async () => {
    process.env.CAPTACAO_MAX_PER_IP_DAY = "2";
    try {
      const agenda = agendaRow({ slotCapacity: 50 });
      const ipHash = hasher.ipHash("203.0.113.9");
      fake = createFakeDb(agenda, [
        { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: future, ipHash },
        { status: "PENDENTE_CONFIRMACAO", confirmExpiresAt: past, ipHash },
      ]);
      expect(await book(agenda, "x1@example.com", SLOT, ipHash)).toBe("ok");
      expect(await book(agenda, "x2@example.com", SLOT, ipHash)).toBe("IP_DAILY_LIMIT");
    } finally {
      delete process.env.CAPTACAO_MAX_PER_IP_DAY;
    }
  });
});
