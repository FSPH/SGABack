import { describe, it, expect, vi, beforeEach } from "vitest";

const model = vi.hoisted(() => ({ rooms: vi.fn(), services: vi.fn(), roomEvents: vi.fn() }));
const analytics = vi.hoisted(() => ({ fetchOperatorNames: vi.fn() }));
vi.mock("../infra/LiveDashboardModel.ts", () => ({ LiveDashboardModel: model }));
vi.mock("../infra/AnalyticsModel.ts", () => ({ AnalyticsModel: analytics }));

const { RoomReportService } = await import("./RoomReportService.ts");

const NOW = new Date("2026-12-02T13:24:00Z");

beforeEach(() => {
  model.services.mockReset().mockResolvedValue([{ id: 10, name: "Triagem", slaMinutes: null }, { id: 11, name: "Coleta", slaMinutes: null }]);
  model.rooms.mockReset().mockResolvedValue([
    { id: 1, name: "Sala 1", serviceIds: [10], operatorName: null, hasOperator: false },
    { id: 2, name: "Sala 2", serviceIds: [11], operatorName: null, hasOperator: false },
  ]);
  model.roomEvents.mockReset().mockResolvedValue([]);
  analytics.fetchOperatorNames.mockReset().mockResolvedValue(new Map());
});

describe("RoomReportService.get", () => {
  it("sem serviceId mostra todas as salas e consulta eventos sem filtro de serviço", async () => {
    const r = await RoomReportService.get("today", 2, undefined, undefined, undefined, NOW);
    if (!r.ok) throw new Error("esperava ok");
    expect(r.body.rows.map((x) => x.name)).toEqual(["Sala 1", "Sala 2"]);
    expect(model.roomEvents).toHaveBeenCalledWith(expect.any(Date), expect.any(Date), [1, 2], undefined);
  });

  it("com serviceId mostra só as salas do serviço, com a etapa dele, e filtra os eventos pelo serviço", async () => {
    const r = await RoomReportService.get("today", 2, undefined, undefined, 10, NOW);
    if (!r.ok) throw new Error("esperava ok");
    expect(r.body.rows.map((x) => [x.name, x.stage])).toEqual([["Sala 1", "Triagem"]]);
    expect(model.roomEvents).toHaveBeenCalledWith(expect.any(Date), expect.any(Date), [1], 10);
  });

  it("serviço sem salas vinculadas devolve tabela vazia sem consultar eventos de outras salas", async () => {
    const r = await RoomReportService.get("today", 2, undefined, undefined, 99, NOW);
    if (!r.ok) throw new Error("esperava ok");
    expect(r.body.rows).toEqual([]);
    expect(r.body.total.attended).toBe(0);
  });

  it("período inválido devolve erro de campo", async () => {
    const r = await RoomReportService.get("custom", undefined, "2026-11-05", "2026-11-01", undefined, NOW);
    expect(r.ok).toBe(false);
  });
});
