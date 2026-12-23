import { describe, it, expect } from "vitest";
import { operatorActivity, UNREGISTERED_ROOM_ID } from "./operatorActivity.ts";
import { buildTimeline, operatorTimings, type TimelineEvent } from "./workflowTimings.ts";

const T0 = new Date("2026-10-19T12:00:00Z").getTime();
let id = 0;
const ev = (ticketId: number, eventType: string, min: number, over: Partial<TimelineEvent> = {}): TimelineEvent => ({
  id: ++id, ticketId, workflowId: null, eventType, occurredAt: new Date(T0 + min * 60_000), operatorId: 1, step: 1, roomId: 10, serviceId: 5, ...over,
});

describe("operatorActivity", () => {
  it("conta chamadas, ausentes e cancelados por operador (rechamada não é chamada)", () => {
    const tl = buildTimeline([
      ev(1, "created", 0, { operatorId: null }), ev(1, "called", 1), ev(1, "recalled", 2), ev(1, "absent", 3),
      ev(2, "called", 4), ev(2, "started", 5), ev(2, "cancelled", 9),
      ev(3, "called", 4, { operatorId: 2 }),
    ]);
    const a = operatorActivity(tl);
    const one = a.find((x) => x.operatorId === 1)!;
    expect(one).toMatchObject({ calls: 2, absent: 1, cancelled: 1 });
    expect(a.find((x) => x.operatorId === 2)).toMatchObject({ calls: 1, absent: 0 });
    expect(a.find((x) => x.operatorId === null as never)).toBeUndefined();
  });

  // Atendimento concluído: called -> started -> finished (duração em minutos).
  const served = (ticketId: number, start: number, dur: number, over: Partial<TimelineEvent> = {}) => [
    ev(ticketId, "created", start - 1, { operatorId: null }),
    ev(ticketId, "called", start - 0.5, over), ev(ticketId, "started", start, over), ev(ticketId, "finished", start + dur, over),
  ];

  it("atendimentos concluídos por serviço e por sala (sala ausente vai para a sentinela 0)", () => {
    const tl = buildTimeline([
      ...served(1, 1, 5, { serviceId: 5, roomId: 10 }), ...served(2, 2, 5, { serviceId: 5, roomId: 11 }),
      ...served(3, 3, 5, { serviceId: 6, roomId: 10 }), ...served(4, 4, 5, { serviceId: 6, roomId: null }),
    ]);
    const [a] = operatorActivity(tl);
    expect([...a.byService]).toEqual([[5, 2], [6, 2]]);
    expect([...a.byRoom]).toEqual([[10, 2], [11, 1], [UNREGISTERED_ROOM_ID, 1]]);
  });

  it("soma de byService e de byRoom bate com o total do operador (service.count): exclui incompletos e implausíveis", () => {
    const tl = buildTimeline([
      ...served(1, 1, 5, { serviceId: 5, roomId: 10 }),
      ...served(2, 2, 8, { serviceId: 6, roomId: undefined }),
      // atendimento aberto (sem finished): ticket incompleto
      ev(3, "created", 0, { operatorId: null }), ev(3, "called", 1), ev(3, "started", 2, { serviceId: 7, roomId: 12 }),
      // started sem called: anomalia
      ev(4, "created", 0, { operatorId: null }), ev(4, "started", 2, { serviceId: 7, roomId: 12 }), ev(4, "finished", 5),
      // atendimento acima de 24h: descartado como outlier
      ...served(5, 1, 60 * 25, { serviceId: 8, roomId: 13 }),
    ]);
    const [a] = operatorActivity(tl);
    const [t] = operatorTimings(tl).items;
    const sum = (m: Map<number, number>) => [...m.values()].reduce((x, y) => x + y, 0);
    expect(t.service.count).toBe(2);
    expect(sum(a.byService)).toBe(t.service.count);
    expect(sum(a.byRoom)).toBe(t.service.count);
    expect([...a.byService.keys()]).toEqual([5, 6]);
  });

  it("pausas: conta todas e soma só as que foram retomadas pelo mesmo operador (ignora negativas e fora do limite)", () => {
    const tl = buildTimeline([
      ev(1, "paused", 0), ev(1, "resumed", 5), ev(1, "paused", 10), ev(1, "resumed", 12),
      ev(2, "paused", 0), // nunca retomada
      ev(3, "paused", 0), ev(3, "resumed", 60 * 25), // acima de 24h
      ev(4, "paused", 0, { operatorId: 1 }), ev(4, "resumed", 3, { operatorId: 2 }), // outro operador retoma
    ]);
    const a = operatorActivity(tl);
    const one = a.find((x) => x.operatorId === 1)!;
    expect(one.pauses).toBe(5);
    expect(one.pausedMinutes).toBe(7);
    expect(a.find((x) => x.operatorId === 2)!.pausedMinutes).toBe(0);
  });
});
