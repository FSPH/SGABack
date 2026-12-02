import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW } from "../../../../test/captacaoFixtures.ts";

// Check-in (PATCH /agendamentos/:id/status -> COMPARECEU) emite a senha prioritária "Agendado".
// Auth/RBAC simulados (nível por teste); o guard real está em captacaoAdmin.rbac.test.ts.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../../../../platform/auth/authMiddleware.ts", () => ({
  default: async (c: any, next: any) => {
    c.set("user", { id: 42 });
    await next();
  },
}));
const guard = vi.hoisted(() => ({ level: "gestao" as "gestao" | "atendimento" }));
vi.mock("../../../../platform/auth/requireAdmin.ts", () => ({
  default: async (_c: any, next: any) => next(),
}));
vi.mock("../captacaoAuth.ts", () => ({
  requireCaptacao: async (_c: any, next: any) => next(),
  requireCaptacaoByLevel: () => async (c: any, next: any) => {
    c.set("captacaoLevel", guard.level);
    await next();
  },
}));
const recorder = vi.hoisted(() => ({ record: vi.fn(async (_e: unknown) => {}) }));
const broadcastUpdate = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => {}));
vi.mock("../../../chamada/application/TicketEventRecorder.ts", () => ({ TicketEventRecorder: recorder }));
vi.mock("../../../chamada/infra/realtime/websocket", () => ({ broadcastUpdate }));

const captacaoAdmin = (await import("./captacaoAdmin.ts")).default;
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");

const BASE = "/api/admin/captacao";
const patch = (status: string) => {
  const a = new Hono();
  a.route(BASE, captacaoAdmin);
  a.onError(errorHandler);
  return a.request(`${BASE}/agendamentos/5/status`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status }),
  });
};

const DONOR = "Maria Aparecida da Silva Santos";
const agendamento = (o: Record<string, unknown> = {}) => ({
  id: 5,
  agendaId: 1,
  slotDate: new Date("2026-11-02T00:00:00Z"), // hoje (NOW = 02/11 09:00 em São Paulo)
  status: "AGENDADO",
  agenda: { slug: "doacao", name: "Doação", timezone: "America/Sao_Paulo", instructions: null, unitId: 3, serviceId: 2 },
  ...o,
});
/** findUnique: com `include` é a leitura do agendamento+agenda; com `select` é o vínculo (ticketId/donorName). */
const stubAgendamento = (row: any = agendamento(), link: Record<string, unknown> = { ticketId: null, donorName: DONOR }) =>
  prismaMock.captacaoAgendamento.findUnique.mockImplementation(async (args: any) => (args.include ? row : link));
const auditRows = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  guard.level = "gestao";
  prismaMock = createPrismaMock();
  recorder.record.mockClear();
  broadcastUpdate.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  stubAgendamento();
  prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.service.findUnique.mockResolvedValue({ id: 2, prefix: "D", name: "Doação de sangue", isActive: true });
  prismaMock.ticket.count.mockResolvedValue(6);
  prismaMock.ticket.create.mockImplementation(async ({ data }: any) => ({ id: 77, ...data }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("check-in: COMPARECEU emite a senha", () => {
  it("cria ticket prioritário 'scheduled' no serviço/unidade da agenda, com o nome completo, e grava o ticketId", async () => {
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: 5,
      status: "COMPARECEU",
      ticket: { id: 77, ticketNumber: "D007P", isPriority: true, priorityType: "scheduled", serviceName: "Doação de sangue" },
    });
    expect(prismaMock.ticket.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.ticket.create.mock.calls[0][0].data).toMatchObject({
      ticketNumber: "D007P", serviceId: 2, unitId: 3, isPriority: true, priorityType: "scheduled", status: "waiting", customerName: DONOR,
    });
    expect(prismaMock.captacaoAgendamento.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { ticketId: 77 } });
    // numeração atômica: lock advisory (serviço, dia) antes do count, dentro da mesma transação do status
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.$transaction.mock.calls[0][1]).toEqual({ timeout: 10_000 });
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.ticket.count.mock.invocationCallOrder[0]);
  });

  it("depois do commit: evento 'created' e broadcast 'ticket_created'", async () => {
    await patch("COMPARECEU");
    expect(recorder.record).toHaveBeenCalledWith({ ticketId: 77, eventType: "created", toStatus: "waiting", step: null });
    expect(broadcastUpdate).toHaveBeenCalledWith(null, { type: "ticket_created", ticket: expect.objectContaining({ id: 77 }) });
    expect(prismaMock.$transaction.mock.invocationCallOrder[0]).toBeLessThan(recorder.record.mock.invocationCallOrder[0]);
  });

  it("falha no evento/broadcast pós-commit não derruba o check-in", async () => {
    recorder.record.mockRejectedValueOnce(new Error("x"));
    broadcastUpdate.mockRejectedValueOnce(new Error("y"));
    expect((await patch("COMPARECEU")).status).toBe(200);
  });

  it("auditoria SET_ATTENDANCE leva só o id da senha em details (sem nome ou outro dado pessoal)", async () => {
    await patch("COMPARECEU");
    expect(auditRows()).toEqual([{ userId: 42, action: "SET_ATTENDANCE", agendaId: 1, agendamentoId: 5, details: { ticketId: 77 }, at: NOW }]);
    expect(JSON.stringify(auditRows())).not.toContain("Maria");
    expect(JSON.stringify(recorder.record.mock.calls)).not.toContain("Maria");
  });

  it("idempotente: agendamento que já tem ticketId reutiliza a senha (não cria outra nem dispara evento)", async () => {
    stubAgendamento(agendamento({ status: "FALTOU" }), { ticketId: 9, donorName: DONOR });
    prismaMock.ticket.findUnique.mockResolvedValue({
      id: 9, ticketNumber: "D003P", isPriority: true, priorityType: "scheduled", service: { name: "Doação de sangue" },
    });
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(200);
    expect((await res.json()).ticket).toEqual({ id: 9, ticketNumber: "D003P", isPriority: true, priorityType: "scheduled", serviceName: "Doação de sangue" });
    expect(prismaMock.ticket.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.update).not.toHaveBeenCalled();
    expect(recorder.record).not.toHaveBeenCalled();
    expect(broadcastUpdate).not.toHaveBeenCalled();
    expect(auditRows()[0].details).toEqual({ ticketId: 9 });
  });

  it("vínculo órfão (senha apagada): emite uma nova e regrava o ticketId", async () => {
    stubAgendamento(agendamento(), { ticketId: 9, donorName: DONOR });
    prismaMock.ticket.findUnique.mockResolvedValue(null);
    const res = await patch("COMPARECEU");
    expect((await res.json()).ticket.id).toBe(77);
    expect(prismaMock.captacaoAgendamento.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { ticketId: 77 } });
  });

  it.each([
    ["inativo", { id: 2, prefix: "D", name: "X", isActive: false }],
    ["inexistente", null],
  ])("serviço da agenda %s: 409 TICKET_SERVICE_UNAVAILABLE, a transação falha (check-in desfeito) e nada é emitido", async (_n, svc) => {
    prismaMock.service.findUnique.mockResolvedValue(svc);
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("TICKET_SERVICE_UNAVAILABLE");
    expect(prismaMock.ticket.create).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
    expect(recorder.record).not.toHaveBeenCalled();
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });

  it("falha ao gravar o ticket propaga (500) sem efeitos pós-commit", async () => {
    prismaMock.ticket.create.mockRejectedValueOnce(new Error("db"));
    expect((await patch("COMPARECEU")).status).toBe(500);
    expect(recorder.record).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([]);
  });

  it("nome do doador ausente (anonimizado): senha sem customerName", async () => {
    stubAgendamento(agendamento(), { ticketId: null, donorName: null });
    await patch("COMPARECEU");
    expect(prismaMock.ticket.create.mock.calls[0][0].data.customerName).toBeNull();
  });
});

describe("check-in: FALTOU não gera senha", () => {
  it("resposta {id,status}, sem ticket, sem consultar serviço, auditoria sem details", async () => {
    const res = await patch("FALTOU");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 5, status: "FALTOU" });
    expect(prismaMock.service.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.ticket.create).not.toHaveBeenCalled();
    expect(auditRows()).toEqual([{ userId: 42, action: "SET_ATTENDANCE", agendaId: 1, agendamentoId: 5, at: NOW }]);
  });

  it("gestão COMPARECEU -> FALTOU não apaga nem cancela a senha", async () => {
    stubAgendamento(agendamento({ status: "COMPARECEU" }), { ticketId: 9, donorName: DONOR });
    expect((await patch("FALTOU")).status).toBe(200);
    expect(prismaMock.ticket.update).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.update).not.toHaveBeenCalled();
  });
});

describe("check-in: regras por nível (inalteradas)", () => {
  beforeEach(() => {
    guard.level = "atendimento";
  });

  it("atendimento: no dia, a partir de AGENDADO => emite a senha", async () => {
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(200);
    expect(prismaMock.captacaoAgendamento.updateMany).toHaveBeenCalledWith({ where: { id: 5, status: { in: ["AGENDADO"] } }, data: { status: "COMPARECEU" } });
    expect((await res.json()).ticket.ticketNumber).toBe("D007P");
  });

  it("atendimento: fora do dia => 409 OUTSIDE_ATTENDANCE_DAY, sem senha", async () => {
    stubAgendamento(agendamento({ slotDate: new Date("2026-11-03T00:00:00Z") }));
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("OUTSIDE_ATTENDANCE_DAY");
    expect(prismaMock.ticket.create).not.toHaveBeenCalled();
  });

  it("atendimento: já COMPARECEU (troca não casa) => 409 INVALID_TRANSITION, sem segunda senha", async () => {
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 0 });
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("INVALID_TRANSITION");
    expect(prismaMock.ticket.create).not.toHaveBeenCalled();
    expect(prismaMock.service.findUnique).not.toHaveBeenCalled();
  });

  it("gestão: corrige qualquer data e também emite a senha", async () => {
    guard.level = "gestao";
    stubAgendamento(agendamento({ slotDate: new Date("2026-10-01T00:00:00Z"), status: "FALTOU" }));
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(200);
    expect((await res.json()).ticket.id).toBe(77);
  });
});

describe("check-in: transação do status é a mesma da senha (tx distinta do client global)", () => {
  let tx: any;
  let committed: boolean;

  beforeEach(() => {
    committed = false;
    tx = createPrismaMock();
    tx.captacaoAgendamento.findUnique.mockResolvedValue({ ticketId: null, donorName: DONOR });
    tx.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    tx.service.findUnique.mockResolvedValue({ id: 2, prefix: "D", name: "Doação de sangue", isActive: true });
    tx.ticket.count.mockResolvedValue(6);
    tx.ticket.create.mockImplementation(async ({ data }: any) => ({ id: 77, ...data }));
    // Simula o commit: só vira true depois que o callback da transação termina sem erro.
    prismaMock.$transaction.mockImplementation(async (cb: (t: any) => unknown) => {
      const out = await cb(tx);
      committed = true;
      return out;
    });
  });

  it("status, lock da numeração, senha, vínculo e auditoria vão pela tx; efeitos externos só depois do commit", async () => {
    const seen: boolean[] = [];
    recorder.record.mockImplementationOnce(async () => void seen.push(committed));
    broadcastUpdate.mockImplementationOnce(async () => void seen.push(committed));

    const res = await patch("COMPARECEU");
    expect(res.status).toBe(200);
    expect((await res.json()).ticket).toMatchObject({ id: 77, ticketNumber: "D007P" });

    expect(tx.captacaoAgendamento.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).toHaveBeenCalled(); // pg_advisory_xact_lock
    expect(tx.ticket.count).toHaveBeenCalledTimes(1);
    expect(tx.ticket.create).toHaveBeenCalledTimes(1);
    expect(tx.captacaoAgendamento.update).toHaveBeenCalledWith({ where: { id: 5 }, data: { ticketId: 77 } });
    expect(tx.captacaoAuditLog.createMany).toHaveBeenCalledTimes(1);
    // nada disso no client global (fora da transação)
    for (const m of [
      prismaMock.captacaoAgendamento.updateMany,
      prismaMock.$executeRaw,
      prismaMock.ticket.count,
      prismaMock.ticket.create,
      prismaMock.captacaoAgendamento.update,
      prismaMock.service.findUnique,
      prismaMock.captacaoAuditLog.createMany,
    ]) {
      expect(m).not.toHaveBeenCalled();
    }
    // uma única transação (a senha não abre transação própria)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([true, true]);
  });

  it("falha DEPOIS de emitir a senha (auditoria) derruba a transação inteira: 500 e nenhum efeito pós-commit", async () => {
    tx.captacaoAuditLog.createMany.mockRejectedValueOnce(new Error("audit"));
    const res = await patch("COMPARECEU");
    expect(res.status).toBe(500);
    expect(tx.ticket.create).toHaveBeenCalledTimes(1); // a senha chegou a ser criada dentro da tx...
    expect(committed).toBe(false); // ...mas a transação não comitou
    expect(recorder.record).not.toHaveBeenCalled();
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });

  it("falha ao gravar o vínculo ticketId também desfaz e não dispara efeitos", async () => {
    tx.captacaoAgendamento.update.mockRejectedValueOnce(new Error("link"));
    expect((await patch("COMPARECEU")).status).toBe(500);
    expect(committed).toBe(false);
    expect(tx.captacaoAuditLog.createMany).not.toHaveBeenCalled();
    expect(recorder.record).not.toHaveBeenCalled();
    expect(broadcastUpdate).not.toHaveBeenCalled();
  });
});
