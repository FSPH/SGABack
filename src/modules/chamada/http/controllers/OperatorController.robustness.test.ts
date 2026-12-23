import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

/**
 * Robustez do fluxo do operador. Cada teste afirma o comportamento CORRETO esperado.
 * Os antigos `it.fails` (bugs confirmados) foram convertidos em testes normais após a correção.
 */

const roomModelMock = {
  claim: vi.fn(),
  findById: vi.fn(),
  listOccupants: vi.fn(),
  formatWithOccupants: vi.fn(),
  touch: vi.fn(),
  release: vi.fn(),
  isOccupant: vi.fn(),
  hasActiveTicket: vi.fn(),
};
const roomEvents = { claimed: vi.fn(), released: vi.fn(), roomsUpdated: vi.fn() };
const broadcastUpdate = vi.fn();
const directory = { remember: vi.fn(async (_id: number, _name?: string) => true) };
const recorder = { record: vi.fn(async (_input: any) => {}) };
const ticketModelMock = { findById: vi.fn(), updateStatusIf: vi.fn() };
const workflowMock = { getRoomSteps: vi.fn(), getMaxStep: vi.fn() };
const prismaMock: any = {
  ticket: { count: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
  serviceRoom: { findMany: vi.fn() },
  $queryRawUnsafe: vi.fn(),
  priorityType: { findMany: vi.fn(async () => []) },
  roomCancelReason: { findFirst: vi.fn() },
  serviceCancelReason: { findFirst: vi.fn(), findMany: vi.fn() },
  workflowStepRoom: { findFirst: vi.fn() },
  ticketEvent: { findMany: vi.fn(async () => []) },
};
const settingsMock = { getAll: vi.fn() };

vi.mock("../../infra/Ticket.ts", () => ({ TicketModel: ticketModelMock }));
vi.mock("../../infra/Room.ts", () => ({ RoomModel: roomModelMock }));
vi.mock("../../infra/OperatorDirectory.ts", () => ({ OperatorDirectoryModel: directory }));
vi.mock("../../application/RoomEvents.ts", () => ({ RoomEvents: roomEvents }));
vi.mock("../../infra/realtime/websocket.ts", () => ({ broadcastUpdate }));
vi.mock("../../application/TicketEventRecorder.ts", () => ({ TicketEventRecorder: recorder }));
vi.mock("../../infra/Workflow.ts", () => ({ WorkflowModel: workflowMock }));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../application/SettingsService.ts", () => ({ SettingsService: settingsMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", async () => ({
  default: (await import("../../../../test/fakeAuth.ts")).fakeAuthMiddleware,
}));

const operatorRoutes = (await import("../routes/operator.ts")).default;
const { setTombstone, getTombstone, clearAllTombstones } = await import("../../application/OccupancyTombstones.ts");

function buildApp() {
  const app = new Hono();
  app.route("/api/operator", operatorRoutes);
  return app;
}
const post = (path: string, body: unknown = {}, user: unknown = { id: 5 }) =>
  buildApp().request(`/api/operator${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { "x-user": JSON.stringify(user) } : {}) },
    body: JSON.stringify(body),
  });
const get = (path: string, user: unknown = { id: 5 }) =>
  buildApp().request(`/api/operator${path}`, { headers: user ? { "x-user": JSON.stringify(user) } : {} });

const ROOM = { id: 1, isActive: true, maxCapacity: 1, priorityAlternationCount: 0, canFinalize: false };
const mkTicket = (extra: any = {}) => ({
  id: 10, status: "called", roomId: 1, operatorId: 5, serviceId: 5, workflowId: null, currentStep: 1,
  notes: null, isPriority: false, createdAt: new Date(), calledAt: null,
  startedAt: null, pausedAt: null, service: { name: "S", color: "#fff" }, room: { name: "R" }, ...extra,
});

beforeEach(() => {
  vi.resetAllMocks();
  clearAllTombstones();
  recorder.record.mockResolvedValue(undefined);
  directory.remember.mockResolvedValue(true);
  settingsMock.getAll.mockResolvedValue({ idle_timeout_s: 600, idle_warning_s: 60, heartbeat_interval_s: 15 });
  workflowMock.getRoomSteps.mockResolvedValue([]);
  workflowMock.getMaxStep.mockResolvedValue(1);
  prismaMock.serviceRoom.findMany.mockResolvedValue([{ serviceId: 5 }]);
  roomModelMock.isOccupant.mockResolvedValue(true);
  roomModelMock.findById.mockResolvedValue(ROOM);
  ticketModelMock.updateStatusIf.mockResolvedValue(true);
  prismaMock.ticket.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.ticket.count.mockResolvedValue(0);
  prismaMock.ticket.findMany.mockResolvedValue([]);
  prismaMock.$queryRawUnsafe.mockResolvedValue([{ avg_seconds: null }]);
});

/** Ticket em memória: `updateStatusIf` e `updateMany` condicionais ao status (como o UPDATE ... WHERE status IN). */
function useTicketStore(initial: any, readers = 2) {
  const store: any = { ...initial };
  // Barreira: as `readers` requisições leem o estado ANTES de qualquer escrita (corrida real).
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  ticketModelMock.findById.mockImplementation(async () => {
    const snapshot = { ...store };
    if (++reads >= readers) release();
    await gate;
    return snapshot;
  });
  ticketModelMock.updateStatusIf.mockImplementation(async (_id: number, allowedFrom: string[], status: string, extra: any = {}) => {
    await Promise.resolve();
    if (!allowedFrom.includes(store.status)) return false;
    Object.assign(store, extra, { status });
    return true;
  });
  prismaMock.ticket.updateMany.mockImplementation(async ({ where, data }: any) => {
    const s = where.status;
    const okStatus = s === undefined || (typeof s === "string" ? s === store.status : s.in?.includes(store.status));
    if (where.id === store.id && okStatus) {
      Object.assign(store, data);
      return { count: 1 };
    }
    return { count: 0 };
  });
  return store;
}

describe("1-2. markAbsent: só a partir de senha chamada/em atendimento/pausada", () => {
  it("called -> absent (caminho feliz)", async () => {
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "called" }));
    const res = await post("/tickets/10/absent");
    expect(res.status).toBe(200);
    expect(ticketModelMock.updateStatusIf).toHaveBeenCalledWith(10, ["called", "in_service", "paused"], "absent", expect.any(Object), { roomId: 1 });
  });

  it("sem ocupação da sala -> 403 e nenhuma escrita", async () => {
    roomModelMock.isOccupant.mockResolvedValue(false);
    ticketModelMock.findById.mockResolvedValue(mkTicket());
    expect((await post("/tickets/10/absent")).status).toBe(403);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it("waiting (encaminhada, roomId antigo) -> rejeita (400/409) sem updateStatus", async () => {
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "waiting", currentStep: 2 }));
    const res = await post("/tickets/10/absent");
    expect([400, 409]).toContain(res.status);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  for (const status of ["finished", "cancelled", "unfit", "waiting"]) {
    it(`${status} -> nunca vira absent`, async () => {
      ticketModelMock.findById.mockResolvedValue(mkTicket({ status }));
      const res = await post("/tickets/10/absent");
      expect(res.status).not.toBe(200);
      expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
    });
  }
});

describe("3. Concorrência / duplo envio na mesma senha", () => {
  it("markAbsent duplicado: exatamente uma resposta 200 e um único evento 'absent'", async () => {
    useTicketStore(mkTicket({ status: "called" }));
    const [a, b] = await Promise.all([post("/tickets/10/absent"), post("/tickets/10/absent")]);
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    expect(recorder.record.mock.calls.filter(([i]) => i.eventType === "absent")).toHaveLength(1);
  });

  it("finish duplicado: exatamente uma resposta 200 e um único evento", async () => {
    useTicketStore(mkTicket({ status: "in_service" }));
    const [a, b] = await Promise.all([post("/tickets/10/finish", {}), post("/tickets/10/finish", {})]);
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    expect(recorder.record).toHaveBeenCalledTimes(1);
  });

  it("finish x absent concorrentes: só um dos dois é aceito", async () => {
    const store = useTicketStore(mkTicket({ status: "in_service" }));
    const [a, b] = await Promise.all([post("/tickets/10/finish", {}), post("/tickets/10/absent")]); 
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    expect(["finished", "absent"]).toContain(store.status);
  });
});

describe("4. Guard de status das transições", () => {
  const cases: Array<[string, string, any, string[]]> = [
    ["start", "/tickets/10/start", {}, ["finished", "absent", "waiting", "cancelled", "unfit"]],
    ["pause", "/tickets/10/pause", {}, ["called", "finished", "waiting", "absent"]],
    ["resume", "/tickets/10/resume", {}, ["in_service", "called", "finished"]],
    ["cancel", "/tickets/10/cancel", {}, ["finished", "cancelled", "unfit"]],
    ["forward", "/tickets/10/forward", {}, ["finished", "cancelled", "unfit", "waiting"]],
  ];
  for (const [name, path, body, invalid] of cases) {
    for (const status of invalid) {
      it(`${name} em senha ${status} é rejeitado e não escreve`, async () => {
        ticketModelMock.findById.mockResolvedValue(mkTicket({ status, startedAt: new Date(), pausedAt: new Date() }));
        const res = await post(path, body);
        expect(res.status).not.toBe(200);
        expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
      });
    }
  }

  for (const status of ["waiting", "called", "finished", "absent", "cancelled"]) {
    it(`finish em ${status} -> 409 INVALID_TICKET_STATUS`, async () => {
      ticketModelMock.findById.mockResolvedValue(mkTicket({ status }));
      const res = await post("/tickets/10/finish", {});
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("INVALID_TICKET_STATUS");
      expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
    });
  }

  it("caminhos felizes: start(called), pause(in_service), cancel(in_service), finish(in_service)", async () => {
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "called" }));
    expect((await post("/tickets/10/start")).status).toBe(200);
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "in_service" }));
    expect((await post("/tickets/10/pause")).status).toBe(200);
    expect((await post("/tickets/10/cancel", { notes: "x" })).status).toBe(200);
    expect((await post("/tickets/10/finish", {})).status).toBe(200);
  });

  it("ticket inexistente -> 404; senha sem sala -> 403 (fail-closed)", async () => {
    ticketModelMock.findById.mockResolvedValue(null);
    expect((await post("/tickets/10/start")).status).toBe(404);
    ticketModelMock.findById.mockResolvedValue(mkTicket({ roomId: null }));
    expect((await post("/tickets/10/start")).status).toBe(403);
  });

  it("finish com workflow em etapa intermediária encaminha (waiting, step+1)", async () => {
    workflowMock.getMaxStep.mockResolvedValue(3);
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "in_service", workflowId: 7, currentStep: 1 }));
    const res = await post("/tickets/10/finish", {});
    expect(await res.json()).toMatchObject({ next_step: true, workflow_completed: false });
    expect(ticketModelMock.updateStatusIf).toHaveBeenCalledWith(10, ["in_service", "paused"], "waiting", expect.objectContaining({ currentStep: 2 }), { roomId: 1 });
  });
});

describe("5. recallTicket", () => {
  it("absent de OUTRA sala (operador não ocupa essa sala) -> 403", async () => {
    roomModelMock.isOccupant.mockImplementation(async (roomId: number) => roomId === 1);
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "absent", roomId: 2 }));
    expect((await post("/tickets/10/recall")).status).toBe(403);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it("waiting com roomId antigo -> 409 INVALID_TICKET_STATUS (não pode ser rechamada por esta rota)", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "waiting", roomId: 1 }));
    const res = await post("/tickets/10/recall");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("INVALID_TICKET_STATUS");
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it("finished/cancelled/in_service -> 409 INVALID_TICKET_STATUS", async () => {
    for (const status of ["finished", "cancelled", "in_service"]) {
      prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status }));
      expect((await post("/tickets/10/recall")).status).toBe(409);
    }
  });

  it("rechamada < 15s -> 429; >= 15s -> 200 e status volta a called", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "called", calledAt: new Date(Date.now() - 5_000) }));
    expect((await post("/tickets/10/recall")).status).toBe(429);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();

    const calledAt = new Date(Date.now() - 20_000);
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "absent", calledAt }));
    expect((await post("/tickets/10/recall")).status).toBe(200);
    // condicionado ao calledAt lido (um só recall vence) e zerando finishedAt/pausedAt da ausência
    expect(ticketModelMock.updateStatusIf).toHaveBeenCalledWith(
      10, ["absent"], "called",
      expect.objectContaining({ operatorId: 5, finishedAt: null, pausedAt: null }),
      { roomId: 1, calledAt },
    );
  });

  it("absent: respeita a capacidade como callTicket (ativa -> 400; ativa+pausada -> 400) e não escreve", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "absent", calledAt: new Date(Date.now() - 60_000) }));
    prismaMock.ticket.findMany.mockResolvedValue([{ status: "in_service" }]);
    expect((await post("/tickets/10/recall")).status).toBe(400);
    prismaMock.ticket.findMany.mockResolvedValue([{ status: "paused" }, { status: "called" }]);
    expect((await post("/tickets/10/recall")).status).toBe(400);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });

  it("called (rechamada da senha em curso) não passa pela checagem de capacidade", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "called", calledAt: new Date(Date.now() - 60_000) }));
    prismaMock.ticket.findMany.mockResolvedValue([{ status: "called" }]);
    expect((await post("/tickets/10/recall")).status).toBe(200);
  });

  // DESIGN: operador B (mesma sala) rechama ausente do operador A; operatorId continua A, então a
  // contagem de capacidade (por operatorId) de A passa a incluí-la e B não a vê como "sua".
  it("absent de outro operador da mesma sala: rechamada passa a pertencer a quem rechamou", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "absent", operatorId: 5, calledAt: new Date(Date.now() - 60_000) }));
    expect((await post("/tickets/10/recall", {}, { id: 6 })).status).toBe(200);
    expect(ticketModelMock.updateStatusIf.mock.calls[0][3].operatorId).toBe(6);
  });

  it("perdeu a corrida (status mudou entre a leitura e o update) -> 409 sem evento nem broadcast", async () => {
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "absent", calledAt: new Date(Date.now() - 60_000) }));
    ticketModelMock.updateStatusIf.mockResolvedValue(false);
    const res = await post("/tickets/10/recall");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("INVALID_TICKET_STATUS");
    expect(recorder.record).not.toHaveBeenCalled();
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });
});

describe("6. startService por outro operador da mesma sala", () => {
  it("caracterização: sobrescreve operatorId do chamador original com o de quem iniciou", async () => {
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "called", operatorId: 5 }));
    const res = await post("/tickets/10/start", {}, { id: 6 });
    expect(res.status).toBe(200);
    expect(ticketModelMock.updateStatusIf).toHaveBeenCalledWith(10, ["called"], "in_service", expect.objectContaining({ operatorId: 6 }), { roomId: 1 });
  });

  it("operador que não ocupa a sala -> 403", async () => {
    roomModelMock.isOccupant.mockResolvedValue(false);
    ticketModelMock.findById.mockResolvedValue(mkTicket());
    expect((await post("/tickets/10/start", {}, { id: 6 })).status).toBe(403);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
  });
});

describe("7. Ocupação expirada deixa a senha órfã (visão do controller)", () => {
  for (const status of ["called", "in_service", "paused"]) {
    it(`com ocupação expirada: finish/pause/absent em ${status} -> 403 (senha só sai da fila por liberação manual)`, async () => {
      roomModelMock.isOccupant.mockResolvedValue(false);
      ticketModelMock.findById.mockResolvedValue(mkTicket({ status }));
      expect((await post("/tickets/10/finish", {})).status).toBe(403);
      expect((await post("/tickets/10/pause")).status).toBe(403);
      expect((await post("/tickets/10/absent")).status).toBe(403);
      expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
    });
  }
});

describe("9/10. Heartbeat: motivo da perda da vaga", () => {
  it("ocupante ativo -> occupant true / reason ok", async () => {
    roomModelMock.touch.mockResolvedValue(true);
    const body = await (await post("/rooms/1/heartbeat", {})).json();
    expect(body).toMatchObject({ occupant: true, reason: "ok" });
  });

  it("idle:true é repassado ao model", async () => {
    roomModelMock.touch.mockResolvedValue(true);
    await post("/rooms/1/heartbeat", { idle: true });
    expect(roomModelMock.touch).toHaveBeenCalledWith(1, 5, { idle: true });
  });

  it("forceRelease (tombstone released) seguido de heartbeat -> reason released", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    setTombstone(1, 5, "released");
    expect((await (await post("/rooms/1/heartbeat", {})).json()).reason).toBe("released");
  });

  it("sweeper (tombstone expired) -> reason expired", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    setTombstone(1, 5, "expired");
    expect((await (await post("/rooms/1/heartbeat", {})).json()).reason).toBe("expired");
  });

  it("reinício do processo (tombstone perdido) -> reason expired, mesmo após liberação forçada", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    setTombstone(1, 5, "released");
    clearAllTombstones(); // simula restart
    roomModelMock.findById.mockResolvedValue(ROOM);
    expect((await (await post("/rooms/1/heartbeat", {})).json()).reason).toBe("expired");
  });

  it("sala inativa sem tombstone -> reason inactive; tombstone de outro operador não vaza", async () => {
    roomModelMock.touch.mockResolvedValue(false);
    roomModelMock.findById.mockResolvedValue({ ...ROOM, isActive: false });
    setTombstone(1, 99, "released");
    expect((await (await post("/rooms/1/heartbeat", {})).json()).reason).toBe("inactive");
  });

  it("sem operador identificado -> 401 e nenhum touch", async () => {
    expect((await post("/rooms/1/heartbeat", {}, null)).status).toBe(401);
    expect(roomModelMock.touch).not.toHaveBeenCalled();
  });
});

describe("9. release", () => {
  it("idempotente: quem não ocupa recebe 200 was_occupant:false sem eventos", async () => {
    roomModelMock.release.mockResolvedValue(false);
    const res = await post("/rooms/1/release");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, was_occupant: false });
    expect(roomEvents.released).not.toHaveBeenCalled();
  });

  it("ocupante: was_occupant true e evento emitido uma vez", async () => {
    roomModelMock.release.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await (await post("/rooms/1/release")).json()).was_occupant).toBe(true);
    expect((await (await post("/rooms/1/release")).json()).was_occupant).toBe(false);
    expect(roomEvents.released).toHaveBeenCalledTimes(1);
  });
});

describe("12. callNext", () => {
  const waiting = (extra: any = {}) => mkTicket({ status: "waiting", roomId: null, operatorId: null, ...extra });
  const setupCall = (tickets: any[]) => {
    prismaMock.ticket.findMany.mockImplementation(async ({ where }: any) => (where?.calledAt ? [] : tickets));
    prismaMock.ticket.findUnique.mockImplementation(async ({ where }: any) => ({
      ...(tickets.find((t) => t.id === where.id) ?? mkTicket()), status: "called",
    }));
  };

  it("sem ocupação -> 409 NOT_OCCUPANT, nada é lido/escrito", async () => {
    roomModelMock.isOccupant.mockResolvedValue(false);
    const res = await post("/call-next", { room_id: 1 });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_OCCUPANT");
    expect(prismaMock.ticket.updateMany).not.toHaveBeenCalled();
  });

  it("sala inexistente -> 404; sem operador -> 401", async () => {
    roomModelMock.findById.mockResolvedValue(null);
    expect((await post("/call-next", { room_id: 99 })).status).toBe(404);
    expect((await post("/call-next", { room_id: 1 }, null)).status).toBe(401);
  });

  it("capacidade esgotada -> 400; com max_capacity 2 e 1 ativa ainda chama", async () => {
    prismaMock.ticket.count.mockResolvedValue(1);
    expect((await post("/call-next", { room_id: 1 })).status).toBe(400);
    expect(prismaMock.ticket.updateMany).not.toHaveBeenCalled();

    roomModelMock.findById.mockResolvedValue({ ...ROOM, maxCapacity: 2 });
    setupCall([waiting({ id: 1 })]);
    expect((await post("/call-next", { room_id: 1 })).status).toBe(200);
  });

  it("sala sem serviços vinculados -> 404", async () => {
    prismaMock.serviceRoom.findMany.mockResolvedValue([]);
    const res = await post("/call-next", { room_id: 1 });
    expect(res.status).toBe(404);
    expect(prismaMock.ticket.findMany).not.toHaveBeenCalled();
  });

  it("fila considera só serviços vinculados à sala (senha de serviço não vinculado nunca é buscada)", async () => {
    setupCall([waiting({ id: 1 })]);
    await post("/call-next", { room_id: 1 });
    expect(prismaMock.ticket.findMany.mock.calls[0][0].where.serviceId).toEqual({ in: [5] });
  });

  it("fila vazia -> 404", async () => {
    prismaMock.ticket.findMany.mockResolvedValue([]);
    const res = await post("/call-next", { room_id: 1 });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/fila/i);
  });

  it("concorrência: updateMany count 0 três vezes -> 409 após 3 tentativas", async () => {
    setupCall([waiting({ id: 1 })]);
    prismaMock.ticket.updateMany.mockResolvedValue({ count: 0 });
    const res = await post("/call-next", { room_id: 1 });
    expect(res.status).toBe(409);
    expect(prismaMock.ticket.updateMany).toHaveBeenCalledTimes(3);
    expect(recorder.record).not.toHaveBeenCalled();
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });

  it("perde a 1a disputa mas ganha a 2a -> 200 com updateMany condicional ao status waiting", async () => {
    setupCall([waiting({ id: 1 })]);
    prismaMock.ticket.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    expect((await post("/call-next", { room_id: 1 })).status).toBe(200);
    expect(prismaMock.ticket.updateMany.mock.calls[1][0].where).toEqual({ id: 1, status: "waiting" });
  });

  it("prioridade primeiro; no limite de alternância chama a normal", async () => {
    const normal = waiting({ id: 1, isPriority: false });
    const prio = waiting({ id: 2, isPriority: true });
    setupCall([normal, prio]);
    await post("/call-next", { room_id: 1 });
    expect(prismaMock.ticket.updateMany.mock.calls[0][0].where.id).toBe(2);

    prismaMock.ticket.updateMany.mockClear();
    roomModelMock.findById.mockResolvedValue({ ...ROOM, priorityAlternationCount: 2 });
    prismaMock.ticket.findMany.mockImplementation(async ({ where }: any) =>
      where?.calledAt ? [{ isPriority: true }, { isPriority: true }] : [prio, normal]);
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "called" }));
    await post("/call-next", { room_id: 1 });
    expect(prismaMock.ticket.updateMany.mock.calls[0][0].where.id).toBe(1);
  });
});

describe("12. callTicket", () => {
  const prep = (existing: any) => {
    ticketModelMock.findById.mockResolvedValue(existing);
    prismaMock.ticket.findMany.mockResolvedValue([]);
    prismaMock.ticket.findUnique.mockResolvedValue(mkTicket({ status: "called" }));
  };

  it("absent: a claim é condicional a 'absent' e grava sala/operador (o histórico de salas fica em ticket_events)", async () => {
    prep(mkTicket({ status: "absent" }));
    expect((await post("/tickets/10/call", { room_id: 1 })).status).toBe(200);
    const arg = prismaMock.ticket.updateMany.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 10, status: "absent" });
    expect(arg.data).toMatchObject({ status: "called", roomId: 1 });
    expect(arg.data).not.toHaveProperty("calledRooms");
  });

  it("serviço não vinculado à sala -> 403; status inválido/inexistente -> 404", async () => {
    prep(mkTicket({ status: "waiting", serviceId: 99 }));
    expect((await post("/tickets/10/call", { room_id: 1 })).status).toBe(403);
    prep(mkTicket({ status: "finished" }));
    expect((await post("/tickets/10/call", { room_id: 1 })).status).toBe(404);
    prep(null);
    expect((await post("/tickets/10/call", { room_id: 1 })).status).toBe(404);
    expect(prismaMock.ticket.updateMany).not.toHaveBeenCalled();
  });

  it("perdeu a corrida (count 0) -> 409; sem ocupação -> 409 NOT_OCCUPANT", async () => {
    prep(mkTicket({ status: "waiting" }));
    prismaMock.ticket.updateMany.mockResolvedValue({ count: 0 });
    expect((await post("/tickets/10/call", { room_id: 1 })).status).toBe(409);
    roomModelMock.isOccupant.mockResolvedValue(false);
    expect((await (await post("/tickets/10/call", { room_id: 1 })).json()).code).toBe("NOT_OCCUPANT");
  });

  it("capacidade: 1 ativa -> 400; 1 pausada + 1 ativa -> 400", async () => {
    prep(mkTicket({ status: "waiting" }));
    prismaMock.ticket.findMany.mockResolvedValue([{ status: "in_service" }]);
    expect((await post("/tickets/10/call", { room_id: 1 })).status).toBe(400);
    expect(prismaMock.ticket.updateMany).not.toHaveBeenCalled();
  });
});

describe("13. getState: visibilidade de senhas ausentes", () => {
  const stateCalls = () => prismaMock.ticket.findMany.mock.calls.map(([a]: any) => a);
  const prepState = () => {
    prismaMock.ticket.findMany.mockResolvedValue([]);
    workflowMock.getRoomSteps.mockResolvedValue([]);
  };

  it("currentTickets cobre called/in_service/paused e NÃO inclui absent (caracterização)", async () => {
    prepState();
    expect((await get("/state?room_id=1")).status).toBe(200);
    expect(stateCalls()[0].where.status.in).toEqual(["called", "in_service", "paused"]);
  });

  it("senha absent do operador A aparece no histórico dele (permite rechamar)", async () => {
    prepState();
    await get("/state?room_id=1", { id: 5 });
    const h = stateCalls()[1].where;
    expect(h.OR[0]).toMatchObject({ status: "absent" });
    expect(h.OR[0].operatorId).toBeUndefined();
    expect(h.OR[1].operatorId).toBe(5);
  });

  it("senha ausente chamada por A é visível a B (mesma sala) para rechamada", async () => {
    prepState();
    await get("/state?room_id=1", { id: 6 });
    const h = stateCalls()[1].where;
    expect(h.OR[0]).toEqual({ status: "absent", createdAt: expect.any(Object) }); // sem filtro de operador
    // os demais status continuam restritos ao operador e não incluem absent
    expect(h.OR[1].operatorId).toBe(6);
    expect(JSON.stringify(h.OR[1])).not.toContain("absent");
  });

  it("fila exclui absent (só waiting) e é restrita aos serviços da sala", async () => {
    prepState();
    await get("/state?room_id=1");
    const q = stateCalls()[2].where;
    expect(q.status).toBe("waiting");
    expect(q.serviceId).toEqual({ in: [5] });
  });

  it("currentTickets, fila e histórico trazem tipo/nome/emoji da prioridade (fallback ao código; Agendado)", async () => {
    workflowMock.getRoomSteps.mockResolvedValue([]);
    prismaMock.priorityType.findMany.mockResolvedValue([{ code: "idoso", name: "Idoso", emoji: "👵" }]);
    const mk = (id: number, isPriority: boolean, priorityType: string | null) => ({
      id, ticketNumber: `P${id}`, isPriority, priorityType, status: "waiting", service: { name: "S", color: "#111" },
      createdAt: new Date(),
    });
    prismaMock.ticket.findMany
      .mockResolvedValueOnce([mk(1, true, "idoso")])
      .mockResolvedValueOnce([mk(2, true, "scheduled")])
      .mockResolvedValueOnce([mk(3, true, "outro"), mk(4, false, null)]);
    prismaMock.$queryRawUnsafe.mockResolvedValue([{ avg_seconds: 0 }]);
    prismaMock.ticket.count.mockResolvedValue(0);
    const body = await (await get("/state?room_id=1")).json();
    expect(body.currentTickets[0]).toMatchObject({ is_priority: 1, priority_type: "idoso", priority_name: "Idoso", priority_emoji: "👵" });
    expect(body.history[0]).toMatchObject({ is_priority: 1, priority_type: "scheduled", priority_name: "Agendado", priority_emoji: null });
    expect(body.queue[0]).toMatchObject({ priority_name: "outro" });
    expect(body.queue[1]).toMatchObject({ is_priority: 0, priority_type: null, priority_name: null });
  });

  it("histórico traz o motivo catalogado do encerramento (cancelada/inapta) e usa o mais recente", async () => {
    workflowMock.getRoomSteps.mockResolvedValue([]);
    const mk = (id: number, status: string) => ({
      id, ticketNumber: `D${id}`, isPriority: false, priorityType: null, status, service: { name: "S", color: "#111" }, createdAt: new Date(),
    });
    prismaMock.ticket.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([mk(1, "cancelled"), mk(2, "finished")])
      .mockResolvedValueOnce([]);
    prismaMock.$queryRawUnsafe.mockResolvedValue([{ avg_seconds: 0 }]);
    prismaMock.ticket.count.mockResolvedValue(0);
    prismaMock.ticketEvent.findMany.mockResolvedValue([
      { ticketId: 1, reason: "Usuário desistiu" },
      { ticketId: 1, reason: "Motivo antigo" },
    ]);
    const body = await (await get("/state?room_id=1")).json();
    expect(prismaMock.ticketEvent.findMany.mock.calls[0][0].where.ticketId).toEqual({ in: [1] });
    expect(body.history[0].finish_reason).toBe("Usuário desistiu");
    expect(body.history[1].finish_reason).toBeNull();
  });

  it("next_ticket_id segue a regra do 'Chamar próximo': prioridade primeiro e alternância força a normal", async () => {
    workflowMock.getRoomSteps.mockResolvedValue([]);
    prismaMock.$queryRawUnsafe.mockResolvedValue([{ avg_seconds: 0 }]);
    prismaMock.ticket.count.mockResolvedValue(0);
    const mk = (id: number, isPriority: boolean) => ({
      id, ticketNumber: `Q${id}`, isPriority, priorityType: null, status: "waiting", service: { name: "S", color: "#111" }, createdAt: new Date(),
    });
    const queue = [mk(1, true), mk(2, false)];

    prismaMock.ticket.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(queue);
    expect((await (await get("/state?room_id=1")).json()).next_ticket_id).toBe(1);

    roomModelMock.findById.mockResolvedValue({ ...ROOM, priorityAlternationCount: 1 });
    prismaMock.ticket.findMany
      .mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(queue)
      .mockResolvedValueOnce([{ isPriority: true }]);
    expect((await (await get("/state?room_id=1")).json()).next_ticket_id).toBe(2);

    prismaMock.ticket.findMany.mockResolvedValue([]);
    expect((await (await get("/state?room_id=1")).json()).next_ticket_id).toBeNull();
  });

  it("sala inativa/inexistente -> 404; sem room_id -> 400; sem operador -> 401", async () => {
    prepState();
    roomModelMock.findById.mockResolvedValue({ ...ROOM, isActive: false });
    expect((await get("/state?room_id=1")).status).toBe(404);
    expect((await get("/state")).status).toBe(400);
    expect((await get("/state?room_id=1", null)).status).toBe(401);
  });
});

describe("Perdeu a corrida: 409 INVALID_TICKET_STATUS sem evento nem broadcast", () => {
  const actions: Array<[string, string, string]> = [
    ["start", "/tickets/10/start", "called"],
    ["pause", "/tickets/10/pause", "in_service"],
    ["resume", "/tickets/10/resume", "paused"],
    ["absent", "/tickets/10/absent", "called"],
    ["cancel", "/tickets/10/cancel", "called"],
    ["forward", "/tickets/10/forward", "called"],
    ["finish", "/tickets/10/finish", "in_service"],
  ];
  for (const [name, path, status] of actions) {
    it(`${name}: updateStatusIf false -> 409 e nada gravado`, async () => {
      ticketModelMock.findById.mockResolvedValue(mkTicket({ status }));
      ticketModelMock.updateStatusIf.mockResolvedValue(false);
      const res = await post(path, {});
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("INVALID_TICKET_STATUS");
      expect(recorder.record).not.toHaveBeenCalled();
      expect(broadcastUpdate).not.toHaveBeenCalled();
    });
  }
});

describe("claim: uma sala por vez", () => {
  it("senha ativa em outra sala -> 409 ALREADY_IN_OTHER_ROOM com o nome da sala", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "already_in_other_room", roomName: "Sala 7" });
    const res = await post("/rooms/2/claim", {});
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("ALREADY_IN_OTHER_ROOM");
    expect(body.error).toContain("Sala 7");
    expect(roomEvents.claimed).not.toHaveBeenCalled();
  });

  it("sem nome da sala -> mensagem genérica", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "already_in_other_room", roomName: null });
    expect((await (await post("/rooms/2/claim", {})).json()).error).toContain("outra sala");
  });

  it("salas liberadas pelo claim: evento released(forced:false) e tombstone 'released'", async () => {
    roomModelMock.claim.mockResolvedValue({ status: "ok", room: { id: 2 }, releasedRoomIds: [1, 3] });
    roomModelMock.formatWithOccupants.mockResolvedValue({ id: 2 });
    expect((await post("/rooms/2/claim", {})).status).toBe(200);
    expect(roomEvents.released).toHaveBeenCalledWith(1, 5, { forced: false });
    expect(roomEvents.released).toHaveBeenCalledWith(3, 5, { forced: false });
    expect(getTombstone(1, 5)?.reason).toBe("released");
    expect(getTombstone(3, 5)?.reason).toBe("released");
  });
});

describe("Segurança e validação de entrada", () => {
  it("getState sem ocupar a sala -> 403 NOT_OCCUPANT e nenhum ticket é lido", async () => {
    roomModelMock.isOccupant.mockResolvedValue(false);
    const res = await get("/state?room_id=1");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("NOT_OCCUPANT");
    expect(prismaMock.ticket.findMany).not.toHaveBeenCalled();
  });

  for (const bad of [undefined, null, "abc", 0, -1, 1.5]) {
    it(`call-next e call com room_id ${JSON.stringify(bad)} -> 400`, async () => {
      expect((await post("/call-next", { room_id: bad })).status).toBe(400);
      expect((await post("/tickets/10/call", { room_id: bad })).status).toBe(400);
      expect(prismaMock.ticket.updateMany).not.toHaveBeenCalled();
    });
  }

  it("broadcast de senha chamada (call-next, call, recall) não leva notes nem customerName", async () => {
    const called = mkTicket({ status: "called", notes: "dado clínico", customerName: "Maria", ticketNumber: "A1" });
    // call-next
    prismaMock.ticket.findMany.mockImplementation(async ({ where }: any) => (where?.calledAt ? [] : [{ ...called, status: "waiting" }]));
    prismaMock.ticket.findUnique.mockResolvedValue(called);
    await post("/call-next", { room_id: 1 });
    // call
    ticketModelMock.findById.mockResolvedValue({ ...called, status: "waiting" });
    prismaMock.ticket.findMany.mockResolvedValue([]);
    await post("/tickets/10/call", { room_id: 1 });
    // recall
    prismaMock.ticket.findUnique.mockResolvedValue({ ...called, calledAt: new Date(Date.now() - 60_000) });
    await post("/tickets/10/recall");

    const payloads = broadcastUpdate.mock.calls.map(([, m]: any) => m).filter((m: any) => m.type === "ticket_called");
    expect(payloads).toHaveLength(3);
    for (const m of payloads) {
      expect(m.ticket).not.toHaveProperty("notes");
      expect(m.ticket).not.toHaveProperty("customerName");
      expect(m.ticket).not.toHaveProperty("customer_name");
      expect(m.ticket.ticket_number).toBe("A1"); // campos de exibição permanecem
    }
  });

  it("notes não-string é ignorado e texto longo é truncado em 2000 (finish/cancel/forward)", async () => {
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "in_service" }));
    await post("/tickets/10/forward", { notes: { ne: 1 } });
    expect(ticketModelMock.updateStatusIf.mock.calls[0][3].notes).toBeNull();

    ticketModelMock.updateStatusIf.mockClear();
    await post("/tickets/10/finish", { notes: "x".repeat(5000) });
    const saved = ticketModelMock.updateStatusIf.mock.calls[0][3].notes as string;
    expect(saved).toContain("x".repeat(2000));
    expect(saved).not.toContain("x".repeat(2001));

    ticketModelMock.updateStatusIf.mockClear();
    await post("/tickets/10/cancel", { notes: "y".repeat(5000) });
    expect(ticketModelMock.updateStatusIf.mock.calls[0][3].notes).not.toContain("y".repeat(2001));
  });

  it("cancel: observação do operador vai separada do motivo e ambos ficam nas notas (QA F26)", async () => {
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "in_service" }));
    expect((await post("/tickets/10/cancel", { notes: "Desistiu", observation: "Paciente com pressa" })).status).toBe(200);
    const saved = ticketModelMock.updateStatusIf.mock.calls[0][3].notes as string;
    expect(saved).toContain("Paciente com pressa");
    expect(saved).toContain("[CANCELADO]: Desistiu");
    expect(saved.indexOf("Paciente com pressa")).toBeLessThan(saved.indexOf("[CANCELADO]"));
  });

  it("cancel_reason_id: NaN/<=0 -> 400; busca restrita à sala do ticket e ativo; inválido -> 400 sem escrita", async () => {
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "in_service" }));
    expect((await post("/tickets/10/cancel", { cancel_reason_id: "abc" })).status).toBe(400);
    expect((await post("/tickets/10/cancel", { cancel_reason_id: -3 })).status).toBe(400);

    prismaMock.roomCancelReason.findFirst.mockResolvedValue(null);
    expect((await post("/tickets/10/cancel", { cancel_reason_id: 9 })).status).toBe(400);
    expect(prismaMock.roomCancelReason.findFirst).toHaveBeenCalledWith({ where: { id: 9, roomId: 1, isActive: true } });
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();

    prismaMock.roomCancelReason.findFirst.mockResolvedValue({ id: 9, label: "Desistência" });
    expect((await post("/tickets/10/cancel", { cancel_reason_id: 9 })).status).toBe(200);
    expect(recorder.record.mock.calls[0][0].reason).toBe("Desistência");
  });
});

describe("Aceite: resume, forward e logs", () => {
  it("resume grava o operatorId de quem retomou", async () => {
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "paused", operatorId: 5 }));
    expect((await post("/tickets/10/resume", {}, { id: 6 })).status).toBe(200);
    expect(ticketModelMock.updateStatusIf).toHaveBeenCalledWith(10, ["paused"], "in_service", expect.objectContaining({ operatorId: 6, pausedAt: null }), { roomId: 1 });
  });

  it("forward na última etapa do workflow -> 409 sem gravar; em etapa intermediária encaminha", async () => {
    workflowMock.getMaxStep.mockResolvedValue(2);
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "in_service", workflowId: 7, currentStep: 2 }));
    const res = await post("/tickets/10/forward", {});
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/última etapa.*finalize/i);
    expect(ticketModelMock.updateStatusIf).not.toHaveBeenCalled();
    expect(recorder.record).not.toHaveBeenCalled();

    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "in_service", workflowId: 7, currentStep: 1 }));
    expect((await post("/tickets/10/forward", {})).status).toBe(200);
  });

  it("409 INVALID_TICKET_STATUS gera console.warn sem PII; markAbsent ok gera console.log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "finished", notes: "segredo", customerName: "Maria" }));
    await post("/tickets/10/absent");
    expect(warn).toHaveBeenCalledWith("[INVALID_TICKET_STATUS] action=absent ticketId=10 operatorId=5 status=finished");
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/segredo|Maria/);

    ticketModelMock.findById.mockResolvedValue(mkTicket({ status: "called" }));
    await post("/tickets/10/absent");
    expect(log).toHaveBeenCalledWith("[markAbsent] ticketId=10 operatorId=5 from_status=called");
    warn.mockRestore();
    log.mockRestore();
  });
});
