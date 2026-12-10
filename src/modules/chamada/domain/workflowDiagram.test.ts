import { describe, it, expect } from "vitest";
import { buildWorkflowDiagram, type DiagramEvent } from "./workflowDiagram.ts";

let id = 0;
const t0 = Date.parse("2026-12-02T12:00:00Z");
const ev = (ticketId: number, eventType: string, min: number, step: number | null, extra: Partial<DiagramEvent> = {}): DiagramEvent => ({
  id: ++id, ticketId, workflowId: 1, eventType, occurredAt: new Date(t0 + min * 60_000), operatorId: 7, step, ...extra,
});
const steps = [{ order: 1, name: "Recepção", rooms: ["R1"] }, { order: 2, name: "Coleta", rooms: ["C1"] }];

/** Senha completa: criada em 0, chamada 4, atendida 5-9 na etapa 1; encaminhada, chamada na 2 (espera 3), atendida 14-24, finaliza. */
const full = (n: number, off = 0) => [
  ev(n, "created", off, 1), ev(n, "called", off + 4, 1), ev(n, "started", off + 5, 1), ev(n, "forwarded", off + 9, 1),
  ev(n, "called", off + 12, 2), ev(n, "started", off + 14, 2), ev(n, "finished", off + 24, 2),
];

describe("buildWorkflowDiagram", () => {
  it("conta entradas, concluídos e tempos por etapa", () => {
    const d = buildWorkflowDiagram(steps, [...full(1), ...full(2, 100)]);
    expect(d.entries).toBe(2);
    expect(d.concluded).toBe(2);
    expect(d.avgTotalMin).toBe(24);
    expect(d.steps[0]).toMatchObject({ order: 1, waitAvgMin: 4, serviceAvgMin: 4 });
    expect(d.steps[1]).toMatchObject({ order: 2, waitAvgMin: 3, serviceAvgMin: 10 });
    expect(d.steps[0].waitP90Min).toBeNull(); // amostra pequena: sem P90
    expect(d.steps[0].bottleneck).toBe(true); // 4 min > 3 min
    expect(d.steps[1].bottleneck).toBe(false);
  });

  it("finalizados antes do fim (com motivo), ausentes e em andamento", () => {
    const events = [
      ...full(1),
      ev(2, "created", 0, 1), ev(2, "called", 2, 1), ev(2, "started", 3, 1), ev(2, "cancelled", 5, 1, { reason: "Inapto na triagem" }),
      ev(3, "created", 0, 1), ev(3, "called", 2, 1), ev(3, "cancelled", 3, 1, { reason: null }),
      ev(4, "created", 0, 1), ev(4, "called", 3, 1), ev(4, "absent", 6, 1),
      ev(5, "created", 0, 1),
      ev(6, "called", 1, 1), // sem 'created': fora da coorte
    ];
    const d = buildWorkflowDiagram(steps, events);
    expect(d).toMatchObject({ entries: 5, concluded: 1, exitedBefore: 2, absent: 1, inProgress: 1 });
    expect(d.steps[0].exited).toBe(2);
    expect(d.steps[0].exitReasons).toEqual([{ reason: "Inapto na triagem", count: 1 }, { reason: "Sem motivo informado", count: 1 }]);
    expect(d.steps[0].absent).toBe(1);
    expect(d.steps[1].exited).toBe(0);
  });

  it("fila ao vivo por etapa e fluxo vazio", () => {
    const d = buildWorkflowDiagram(steps, [], { 2: { queue: 4, serving: 1 } });
    expect(d.steps[1]).toMatchObject({ queue: 4, serving: 1, waitAvgMin: null, serviceAvgMin: null });
    expect(d).toMatchObject({ entries: 0, concluded: 0, avgTotalMin: null });
    expect(d.steps.some((s) => s.bottleneck)).toBe(false);
  });

  it("descarta duração absurda (> 24h) do tempo total", () => {
    const d = buildWorkflowDiagram(steps, [ev(1, "created", 0, 1), ev(1, "finished", 60 * 30, 2)]);
    expect(d.concluded).toBe(1);
    expect(d.avgTotalMin).toBeNull();
  });
});
