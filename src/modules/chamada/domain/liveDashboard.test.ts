import { describe, it, expect } from "vitest";
import { buildLiveDashboard, levelFor, type LiveInput, type LiveTicket } from "./liveDashboard.ts";

const NOW = new Date("2026-10-19T13:00:00Z");
const DAY = new Date("2026-10-19T03:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

const t = (over: Partial<LiveTicket> & { id: number }): LiveTicket => ({
  ticketNumber: `A${String(over.id).padStart(3, "0")}`, serviceId: 1, unitId: 1, isPriority: false, status: "waiting", roomId: null,
  createdAt: ago(5), calledAt: null, pausedAt: null, updatedAt: ago(5), ...over,
});

const base = (over: Partial<LiveInput> = {}): LiveInput => ({
  now: NOW, dayStart: DAY, tickets: [],
  services: [{ id: 1, name: "Triagem", slaMinutes: 15 }, { id: 2, name: "Coleta", slaMinutes: null }],
  rooms: [], targets: { defaultWaitMinutes: null, overrides: [] }, ...over,
});

describe("levelFor", () => {
  it("ok, perto (>=80% da meta) e acima; sem meta é sempre ok", () => {
    expect(levelFor(5, 15)).toBe("ok");
    expect(levelFor(12, 15)).toBe("perto");
    expect(levelFor(16, 15)).toBe("acima");
    expect(levelFor(999, null)).toBe("ok");
  });
});

describe("buildLiveDashboard", () => {
  it("dia vazio: zeros, sem maior espera e sem percentuais", () => {
    const r = buildLiveDashboard(base());
    expect(r.kpis).toMatchObject({ waiting: 0, inService: 0, finished: 0, absent: 0, maxWait: null, finishedPct: null });
    expect(r.rhythm.withinTargetPct).toBeNull();
    expect(r.alerts).toEqual([]);
  });

  it("KPIs: aguardando, prioritárias, atendimento, maior espera acima da meta e conclusão", () => {
    const r = buildLiveDashboard(base({
      tickets: [
        t({ id: 1, createdAt: ago(34) }),
        t({ id: 2, createdAt: ago(4), isPriority: true }),
        t({ id: 3, status: "called", calledAt: ago(1) }),
        t({ id: 4, status: "in_service" }),
        t({ id: 5, status: "finished", calledAt: ago(30), updatedAt: ago(20) }),
        t({ id: 6, status: "absent", updatedAt: ago(10) }),
        t({ id: 7, status: "absent", updatedAt: ago(120) }),
      ],
    }));
    expect(r.kpis).toMatchObject({ waiting: 2, waitingPriority: 1, inService: 2, calledNow: 1, finished: 1, absent: 2, absentLastHour: 1, targetMin: 15, avgWaitMin: 19 });
    expect(r.kpis.maxWait).toEqual({ minutes: 34, ticketNumber: "A001", serviceName: "Triagem", aboveTarget: true });
    expect(r.kpis.finishedPct).toBe(33);
  });

  it("ignora senhas de dias anteriores", () => {
    const r = buildLiveDashboard(base({ tickets: [t({ id: 1, createdAt: new Date("2026-10-18T10:00:00Z") })] }));
    expect(r.kpis.waiting).toBe(0);
  });

  it("etapas: contagem, espera, salas abertas e nível; alerta crítico lista as piores senhas", () => {
    const r = buildLiveDashboard(base({
      tickets: [t({ id: 1, createdAt: ago(34) }), t({ id: 2, createdAt: ago(19) }), t({ id: 3, serviceId: 2, createdAt: ago(3) })],
      rooms: [
        { id: 10, name: "Triagem 1", serviceIds: [1], operatorName: "Ana", hasOperator: true },
        { id: 11, name: "Triagem 2", serviceIds: [1], operatorName: null, hasOperator: false },
      ],
    }));
    const triagem = r.stages.find((s) => s.name === "Triagem")!;
    expect(triagem).toMatchObject({ waiting: 2, maxWaitMin: 34, avgWaitMin: 27, roomsOpen: 1, roomsTotal: 2, level: "acima" });
    expect(r.stages.find((s) => s.name === "Coleta")!.level).toBe("ok");
    expect(r.alerts[0]).toEqual({ kind: "crit", title: "2 senhas acima da meta de espera", text: "A001 (34 min) e A002 (19 min) em Triagem", target: "fila" });
  });

  it("salas: atendendo, livre, em pausa (com alerta) e sem operador", () => {
    const rooms = [
      { id: 1, name: "R1", serviceIds: [1], operatorName: "Pedro", hasOperator: true },
      { id: 2, name: "R2", serviceIds: [1], operatorName: "Roque", hasOperator: true },
      { id: 3, name: "R3", serviceIds: [1], operatorName: "Joana", hasOperator: true },
      { id: 4, name: "R4", serviceIds: [1], operatorName: null, hasOperator: false },
    ];
    const r = buildLiveDashboard(base({
      rooms,
      tickets: [t({ id: 33, status: "in_service", roomId: 1 }), t({ id: 40, status: "paused", roomId: 3, pausedAt: ago(12) })],
    }));
    expect(r.rooms.map((x) => [x.name, x.state, x.line])).toEqual([
      ["R1", "at", "Pedro · A033"], ["R2", "livre", "Roque · livre"], ["R3", "pausa", "Em pausa há 12 min"], ["R4", "fech", "Sem operador"],
    ]);
    expect(r.alerts).toEqual([{ kind: "aviso", title: "R3 em pausa há 12 min", text: "Confira se a fila está crescendo", target: "salas" }]);
  });

  it("salas: atendimentos concluídos hoje e tempo médio (chamada até a conclusão)", () => {
    const rooms = [
      { id: 1, name: "R1", serviceIds: [1], operatorName: "Pedro", hasOperator: true },
      { id: 2, name: "R2", serviceIds: [1], operatorName: "Roque", hasOperator: true },
    ];
    const r = buildLiveDashboard(base({
      rooms,
      tickets: [
        t({ id: 1, status: "finished", roomId: 1, createdAt: ago(100), calledAt: ago(90), updatedAt: ago(80) }),
        t({ id: 2, status: "finished", roomId: 1, createdAt: ago(70), calledAt: ago(50), updatedAt: ago(20) }),
        t({ id: 3, status: "absent", roomId: 1, createdAt: ago(60), calledAt: ago(55), updatedAt: ago(50) }),
      ],
    }));
    expect(r.rooms.map((x) => [x.name, x.attended, x.avgServiceMin])).toEqual([["R1", 2, 20], ["R2", 0, null]]);
  });

  it("ritmo: % na meta usa a espera até a chamada contra a meta; série é acumulada", () => {
    const r = buildLiveDashboard(base({
      tickets: [
        t({ id: 1, status: "finished", createdAt: ago(100), calledAt: ago(95), updatedAt: ago(80) }),
        t({ id: 2, status: "finished", createdAt: ago(70), calledAt: ago(40), updatedAt: ago(30) }),
      ],
    }));
    expect(r.rhythm).toMatchObject({ emitted: 2, finished: 2, withinTargetPct: 50 });
    const last = r.rhythm.series[r.rhythm.series.length - 1];
    expect(last).toMatchObject({ emitted: 2, finished: 2 });
    expect(r.rhythm.series.length).toBeGreaterThan(1);
  });

  it("não expõe PII: o resultado não tem campos de cliente", () => {
    const json = JSON.stringify(buildLiveDashboard(base({ tickets: [t({ id: 1 })] })));
    expect(json).not.toMatch(/customer|notes/i);
  });
});
