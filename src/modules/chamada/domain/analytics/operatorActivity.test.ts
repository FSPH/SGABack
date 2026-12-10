import { describe, it, expect } from "vitest";
import { operatorActivity } from "./operatorActivity.ts";
import { buildTimeline, type TimelineEvent } from "./workflowTimings.ts";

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

  it("atendimentos iniciados por serviço e por sala", () => {
    const tl = buildTimeline([
      ev(1, "started", 1, { serviceId: 5, roomId: 10 }), ev(2, "started", 2, { serviceId: 5, roomId: 11 }), ev(3, "started", 3, { serviceId: 6, roomId: 10 }),
      ev(4, "started", 4, { serviceId: null, roomId: null }),
    ]);
    const [a] = operatorActivity(tl);
    expect([...a.byService]).toEqual([[5, 2], [6, 1]]);
    expect([...a.byRoom]).toEqual([[10, 2], [11, 1]]);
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
