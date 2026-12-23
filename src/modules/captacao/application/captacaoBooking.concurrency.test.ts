import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  GLOBAL_VERSION,
  GUARDIAN_CONSENT_TEXT,
  HEALTH_CONSENT_TEXT,
  NOW,
  PEPPER,
  PRIVACY_NOTICE,
  SLOT,
  SLOT_2,
  SLOT_3,
  agendaRow,
  appointmentBody,
  globalConsentRows,
  questionarioRow,
} from "../../../test/captacaoFixtures.ts";

/**
 * Banco em memória no estilo de Room.concurrency.test.ts: o lock da agenda só é adquirido quando a
 * transação executa `tx.$queryRaw` (SELECT ... FOR UPDATE) e vale até o fim da transação. Toda
 * leitura/escrita cede o event loop: SEM o lock antes de contar as vagas, criações paralelas passariam
 * todas pela checagem. O índice parcial (agenda, pessoa, dia) WHERE status IN (AGENDADO, PENDENTE) é
 * simulado no create (P2002). Pendentes no prazo ocupam vaga; vencidos viram EXPIRADO (updateMany) antes.
 *
 * O ponteiro do consentimento global é um lock leitor/escritor: o POST pede FOR SHARE (vários ao mesmo tempo) e o
 * PUT global pede FOR UPDATE (espera os leitores e bloqueia novos). A ordem head -> agenda é a de produção.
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

/**
 * Avalia o OR de status do model (`activeWhere`/`occupyingWhere`): status exato ou lista (`in`), com o prazo do
 * pendente (`confirmExpiresAt.gt`) quando presente.
 */
function matchesHolding(r: Row, where: any): boolean {
  return where.OR.some((o: any) => {
    const statusOk = typeof o.status === "string" ? r.status === o.status : (o.status?.in ?? []).includes(r.status);
    const deadlineOk = !o.confirmExpiresAt || (r.confirmExpiresAt !== null && r.confirmExpiresAt.getTime() > o.confirmExpiresAt.gt.getTime());
    return statusOk && deadlineOk;
  });
}

function createFakeDb(agenda: ReturnType<typeof agendaRow>, seed: Partial<Row>[] = []) {
  const rows: Row[] = [];
  /** Ordem em que a agenda foi travada em relação ao head do consentimento global. */
  const order: string[] = [];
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
  // Consentimento global simulado (versão vigente + linhas) e o lock leitor/escritor do ponteiro.
  const global = { version: GLOBAL_VERSION, rows: globalConsentRows(GLOBAL_VERSION) };
  const headLock = { readers: 0, writer: false, waiters: [] as Array<() => void> };
  const acquireHead = async (mode: "S" | "X") => {
    while (headLock.writer || (mode === "X" && headLock.readers > 0)) await new Promise<void>((r) => headLock.waiters.push(r));
    if (mode === "X") headLock.writer = true;
    else headLock.readers++;
  };
  const releaseHead = (mode: "S" | "X") => {
    if (mode === "X") headLock.writer = false;
    else headLock.readers--;
    headLock.waiters.splice(0).forEach((wake) => wake());
  };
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
    let headHeld: "S" | "X" | null = null;
    return {
      $queryRaw: async (strings: TemplateStringsArray) => {
        if (strings.join("?").includes("captacao_global_consent_head")) {
          const mode = strings.join("?").includes("FOR UPDATE") ? "X" : "S";
          await acquireHead(mode);
          headHeld = mode;
          await tick();
          return [{ current_version: global.version, updated_at: NOW, updated_by: 7 }];
        }
        // Ordem de produção: o head vem antes da agenda (senão o teste de ordem falharia).
        order.push(headHeld ? "agenda-after-head" : "agenda-without-head");
        await acquire();
        held = true;
        return [{ id: agenda.id }];
      },
      // Caminho do PUT global (updateConsentConfig) sobre o mesmo banco simulado.
      $executeRaw: async () => 1,
      captacaoGlobalConsentVersion: {
        findMany: async ({ where }: any) => {
          await tick();
          return global.rows.filter((r) => r.version === where.version);
        },
        createMany: async ({ data }: any) => {
          await tick();
          data.forEach((d: any, i: number) => global.rows.push({ id: 1000 + global.rows.length + i, createdAt: NOW, ...d }));
          return { count: data.length };
        },
      },
      captacaoGlobalConsentHead: {
        update: async ({ data }: any) => {
          await tick();
          global.version = data.currentVersion;
          return {};
        },
      },
      captacaoAuditLog: { createMany: async ({ data }: any) => ({ count: data.length }) },
      captacaoAgenda: {
        findUnique: async () => { await tick(); return agenda; },
        findMany: async () => {
          await tick();
          return [{ id: agenda.id, publishedQuestionnaireId: agenda.publishedQuestionnaireId, minAge: agenda.minAge, acceptsMinors: agenda.acceptsMinors }];
        },
      },
      captacaoAgendamento: {
        findMany: async ({ where }: any) => {
          await tick();
          return rows
            .filter((r) => r.agendaId === where.agendaId && matchesHolding(r, where))
            .filter((r) => r.slotDate.getTime() >= where.slotDate.gte.getTime() && r.slotDate.getTime() <= where.slotDate.lte.getTime())
            .map((r) => ({ slotStart: r.slotStart, personKey: r.personKey, ipHash: r.ipHash, status: r.status }));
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
      __release: () => {
        if (held) release();
        if (headHeld) releaseHead(headHeld);
      },
      __holdsHead: () => headHeld,
    };
  };

  return {
    rows,
    outbox,
    global,
    order,
    ...readOnly,
    // Leituras sem lock (GET público/admin, controller do POST).
    $queryRaw: async () => [{ current_version: global.version, updated_at: NOW, updated_by: 7 }],
    captacaoGlobalConsentVersion: {
      findMany: async ({ where }: any) => global.rows.filter((r) => r.version === where.version),
    },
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
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => fake }));
vi.mock("../infra/emailWorker.ts", () => ({ notifyEmailQueued: () => {} }));

const { parseAppointmentRequest, evaluateAppointment, persistAppointment, loadFreshConsent } = await import("./captacaoBooking.ts");
const { updateConsentConfig } = await import("./captacaoConsentGlobal.ts");
const { createCaptacaoHasher } = await import("../infra/captacaoToken.ts");
const { CaptacaoError } = await import("./captacaoErrors.ts");
const { setTransport } = await import("../../../platform/mail/mailer.ts");

const hasher = createCaptacaoHasher(PEPPER);
const MINUTE = 60_000;

async function book(agenda: ReturnType<typeof agendaRow>, email: string, slotStart = SLOT, ipHash: string | null = null) {
  // Como o controller: global lido sem cache, validação, e só então a transação (que reconfere sob o head travado).
  const consent = await loadFreshConsent();
  const parsed = parseAppointmentRequest(agenda as any, appointmentBody({ slotStart, donor: { name: "Doador", email } }), hasher, consent);
  const prepared = await evaluateAppointment(agenda as any, parsed, consent);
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

describe("check-in (COMPARECEU) ocupa a vaga; falta e cancelamento liberam", () => {
  it("check-in antecipado do horário mantém a vaga ocupada: bloco de 1 com 1 COMPARECEU => SLOT_FULL", async () => {
    const agenda = agendaRow({ slotCapacity: 1 });
    fake = createFakeDb(agenda, [{ status: "COMPARECEU" }]);
    expect(await book(agenda, "nova@example.com")).toBe("SLOT_FULL");
    expect(fake.rows).toHaveLength(1);
  });

  it("concorrência com check-in no bloco: capacidade 2 com 1 COMPARECEU e 3 pedidos paralelos => exatamente 1 sucesso", async () => {
    const agenda = agendaRow({ slotCapacity: 2 });
    fake = createFakeDb(agenda, [{ status: "COMPARECEU" }]);
    const results = await Promise.all(Array.from({ length: 3 }, (_, i) => book(agenda, `cc${i}@example.com`)));
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "SLOT_FULL")).toHaveLength(2);
    expect(fake.rows).toHaveLength(2);
    expect(fake.rows.filter((r) => r.status === "COMPARECEU")).toHaveLength(1);
  });

  it.each(["FALTOU", "CANCELADO"])("%s libera a vaga do bloco", async (status) => {
    const agenda = agendaRow({ slotCapacity: 1 });
    fake = createFakeDb(agenda, [{ status }]);
    expect(await book(agenda, "nova@example.com")).toBe("ok");
    expect(fake.rows).toHaveLength(2);
  });

  it("regressão: o teto por IP não conta COMPARECEU", async () => {
    process.env.CAPTACAO_MAX_PER_IP_DAY = "2";
    try {
      const agenda = agendaRow({ slotCapacity: 50 });
      const ipHash = hasher.ipHash("203.0.113.10");
      fake = createFakeDb(agenda, [{ status: "COMPARECEU", ipHash }, { status: "COMPARECEU", ipHash }]);
      expect(await book(agenda, "y1@example.com", SLOT, ipHash)).toBe("ok");
      expect(await book(agenda, "y2@example.com", SLOT, ipHash)).toBe("ok");
      expect(await book(agenda, "y3@example.com", SLOT, ipHash)).toBe("IP_DAILY_LIMIT");
    } finally {
      delete process.env.CAPTACAO_MAX_PER_IP_DAY;
    }
  });

  it("regressão: COMPARECEU da mesma pessoa no dia não é duplicidade (novo pedido grava normalmente)", async () => {
    const agenda = agendaRow({ slotCapacity: 5 });
    const personKey = hasher.personKey({ email: "maria@example.com" });
    fake = createFakeDb(agenda, [{ status: "COMPARECEU", personKey }]);
    expect(await book(agenda, "maria@example.com", SLOT_2)).toBe("ok");
    expect(fake.rows).toHaveLength(2);
    expect(fake.outbox).toMatchObject([{ kind: "CONFIRMATION_REQUEST" }]);
  });
});

describe("consentimento global — PUT x POST (ordem de lock head -> agenda)", () => {
  const NEW_TEXTS = {
    privacyNotice: PRIVACY_NOTICE + " (revisado)",
    healthConsentText: HEALTH_CONSENT_TEXT,
    guardianConsentText: GUARDIAN_CONSENT_TEXT,
  };
  const putGlobal = (ifVersion: string | null = GLOBAL_VERSION) =>
    updateConsentConfig({ ...NEW_TEXTS, ifVersion }, { userId: 7, now: NOW });

  it("o POST trava o head ANTES da agenda", async () => {
    const agenda = agendaRow();
    fake = createFakeDb(agenda);
    expect(await book(agenda, "ordem@example.com")).toBe("ok");
    expect(fake.order).toEqual(["agenda-after-head"]);
  });

  it("cada agendamento grava a versão e os shas da MESMA versão global, nunca uma mistura, com PUT concorrente", async () => {
    const agenda = agendaRow({ slotCapacity: 20 });
    fake = createFakeDb(agenda);
    const bookings = Array.from({ length: 6 }, (_, i) => book(agenda, `r${i}@example.com`));
    const put = putGlobal();
    const results = await Promise.all([...bookings, put.then(() => "put")]);

    expect(results.at(-1)).toBe("put");
    // Quem passou antes do PUT gravou G-1; quem chegou depois foi barrado com CONSENT_OUTDATED (nunca grava G-2 com corpo G-1)
    expect(results.slice(0, 6).every((r) => r === "ok" || r === "CONSENT_OUTDATED")).toBe(true);
    const byVersion = (v: string) => fake.global.rows.find((r) => r.version === v && r.kind === "PRIVACY")!;
    for (const row of fake.rows as any[]) {
      expect(row.consentVersion).toBe(GLOBAL_VERSION);
      expect(row.consentSource).toBe("GLOBAL");
      expect(row.consentGlobalVersionId).toBe(byVersion(GLOBAL_VERSION).id);
      expect(row.consentNoticeSha256).toBe(byVersion(GLOBAL_VERSION).noticeSha256);
    }
    expect(fake.global.version).toBe("G-2");
  });

  it("PUT já confirmado: o POST com a versão antiga recebe CONSENT_OUTDATED com a versão vigente; com a nova grava a nova", async () => {
    const agenda = agendaRow();
    fake = createFakeDb(agenda);
    // O cliente carregou a página com G-1; o admin publica G-2 antes de o POST chegar à transação.
    const consent = await loadFreshConsent();
    const parsed = parseAppointmentRequest(agenda as any, appointmentBody({ donor: { name: "Doador", email: "velho@example.com" } }), hasher, consent);
    const prepared = await evaluateAppointment(agenda as any, parsed, consent);
    await putGlobal();
    const err = await persistAppointment(agenda as any, prepared, { ipHash: null, now: NOW }).catch((e) => e);
    expect(err).toBeInstanceOf(CaptacaoError);
    expect(err).toMatchObject({ status: 409, code: "CONSENT_OUTDATED", extra: { currentVersion: "G-2" } });
    expect(fake.rows).toHaveLength(0);

    const fresh = await loadFreshConsent();
    const parsed2 = parseAppointmentRequest(
      agenda as any,
      appointmentBody({ consentVersion: "G-2", donor: { name: "Doador", email: "novo@example.com" } }),
      hasher,
      fresh,
    );
    await persistAppointment(agenda as any, await evaluateAppointment(agenda as any, parsed2, fresh), { ipHash: null, now: NOW });
    const row = fake.rows[0] as any;
    const g2 = fake.global.rows.find((r) => r.version === "G-2" && r.kind === "PRIVACY")!;
    expect(row).toMatchObject({ consentVersion: "G-2", consentGlobalVersionId: g2.id, consentNoticeSha256: g2.noticeSha256 });
  });

  it("dois PUTs concorrentes com a mesma ifVersion: um vence, o outro recebe 409 CONSENT_CONFIG_CONFLICT", async () => {
    fake = createFakeDb(agendaRow());
    const results = await Promise.all([putGlobal(), putGlobal()].map((p) => p.then(() => "ok").catch((e) => e.code)));
    expect(results.sort()).toEqual(["CONSENT_CONFIG_CONFLICT", "ok"]);
    expect(fake.global.version).toBe("G-2");
  });
});

describe("persistAppointment — concorrência nos modos sem confirmação (NOTIFY_ONLY)", () => {
  const notify = (overrides: Record<string, unknown> = {}) => agendaRow({ donorEmailMode: "REQUIRED", confirmationMode: "NOTIFY_ONLY", ...overrides });

  it("N+1 pessoas no mesmo bloco com N vagas: exatamente N AGENDADOS definitivos (vaga sem confirmar) e 1 SLOT_FULL", async () => {
    const agenda = notify({ slotCapacity: 3 });
    fake = createFakeDb(agenda);
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => book(agenda, `n${i}@example.com`)));

    expect(results.filter((r) => r === "ok")).toHaveLength(3);
    expect(results.filter((r) => r === "SLOT_FULL")).toHaveLength(1);
    expect(fake.rows).toHaveLength(3);
    expect(fake.rows.every((r) => r.status === "AGENDADO" && r.confirmExpiresAt == null)).toBe(true);
    expect(fake.outbox.every((o) => o.kind === "CONFIRMATION")).toBe(true);
  });

  it("mesma pessoa em paralelo no mesmo dia: um registro e ALREADY_BOOKED explícito para os demais (sem uniformidade)", async () => {
    const agenda = notify({ slotCapacity: 5 });
    fake = createFakeDb(agenda);
    const results = await Promise.all([
      book(agenda, "maria@example.com", SLOT),
      book(agenda, "MARIA@example.com", SLOT_2),
      book(agenda, "maria+outra@example.com", SLOT_3),
    ]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "ALREADY_BOOKED")).toHaveLength(2);
    expect(fake.rows).toHaveLength(1);
    // Nenhum aviso de duplicidade nesse modo
    expect(fake.outbox.map((o) => o.kind)).toEqual(["CONFIRMATION"]);
  });
});
