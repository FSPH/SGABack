import { describe, expect, it } from "vitest";
import { buildRoomReport, businessDayStartOf, resolveRoomReportRange } from "./roomReport.ts";

const at = (iso: string) => new Date(iso);
const ev = (ticketId: number, eventType: string, iso: string, roomId: number | null, operatorId: number | null = 1) => ({ ticketId, eventType, occurredAt: at(iso), roomId, operatorId });

describe("buildRoomReport", () => {
  const rooms = [
    { id: 1, name: "Triagem 2", stages: ["Triagem clínica"] },
    { id: 2, name: "Triagem 10", stages: ["Triagem clínica", "Coleta"] },
    { id: 3, name: "Consultório 1", stages: ["Ambulatório"] },
  ];
  it("conta realizados, ausentes, cancelados, tempo médio e operadores por sala; ordena por nome natural", () => {
    const r = buildRoomReport(rooms, [
      ev(1, "started", "2026-12-02T12:00:00Z", 1, 7), ev(1, "finished", "2026-12-02T12:10:00Z", 1, 7),
      ev(2, "started", "2026-12-02T12:20:00Z", 1, 8), ev(2, "finished", "2026-12-02T12:40:00Z", 1, 8),
      ev(3, "called", "2026-12-02T12:50:00Z", 1, 7), ev(3, "absent", "2026-12-02T12:52:00Z", 1, 7),
      ev(4, "cancelled", "2026-12-02T13:00:00Z", 2, 9),
      ev(5, "finished", "2026-12-02T13:00:00Z", 99, 9),
    ]);
    expect(r.rows.map((x) => x.name)).toEqual(["Consultório 1", "Triagem 2", "Triagem 10"]);
    const t2 = r.rows.find((x) => x.name === "Triagem 2")!;
    expect(t2).toMatchObject({ attended: 2, avgServiceMin: 15, absent: 1, cancelled: 0, stage: "Triagem clínica" });
    expect(t2.operatorIds.sort()).toEqual([7, 8]);
    expect(r.rows.find((x) => x.name === "Triagem 10")).toMatchObject({ cancelled: 1, stage: "Triagem clínica, Coleta", attended: 0, avgServiceMin: null });
    expect(r.total).toEqual({ attended: 2, avgServiceMin: 15, absent: 1, cancelled: 1 });
  });
  it("finalização sem início conhecido conta como realizada, mas não entra no tempo médio", () => {
    const r = buildRoomReport(rooms, [ev(1, "finished", "2026-12-02T12:10:00Z", 3)]);
    expect(r.rows[0]).toMatchObject({ attended: 1, avgServiceMin: null });
  });
});

describe("resolveRoomReportRange", () => {
  const now = at("2026-12-02T13:24:00Z"); // quarta, 10:24 em Brasília
  it("hoje começa às 00:00 de Brasília", () => {
    const r = resolveRoomReportRange("today", now);
    expect(r).toMatchObject({ ok: true, from: at("2026-12-02T03:00:00Z"), to: now });
    expect(businessDayStartOf(at("2026-12-02T02:00:00Z"))).toEqual(at("2026-12-01T03:00:00Z"));
  });
  it("semana começa na segunda; mês no dia 1", () => {
    expect(resolveRoomReportRange("week", now)).toMatchObject({ ok: true, from: at("2026-11-30T03:00:00Z") });
    expect(resolveRoomReportRange("month", now)).toMatchObject({ ok: true, from: at("2026-12-01T03:00:00Z") });
  });
  it("personalizado: `to` inclusivo, limitado a agora, valida formato, ordem e 92 dias", () => {
    expect(resolveRoomReportRange("custom", now, "2026-11-01", "2026-11-03")).toMatchObject({ ok: true, from: at("2026-11-01T03:00:00Z"), to: at("2026-11-04T03:00:00Z") });
    expect(resolveRoomReportRange("custom", now, "2026-11-01", "2026-12-31")).toMatchObject({ ok: true, to: now });
    expect(resolveRoomReportRange("custom", now, "01/11", "x")).toMatchObject({ ok: false });
    expect(resolveRoomReportRange("custom", now, "2026-11-05", "2026-11-01")).toMatchObject({ ok: false });
    expect(resolveRoomReportRange("custom", now, "2026-01-01", "2026-12-01")).toMatchObject({ ok: false, field: "to" });
  });

  it("intervalo livre aceita instantes ISO (data e hora) e mistura com datas", () => {
    expect(resolveRoomReportRange("custom", now, "2026-11-01T11:30:00.000Z", "2026-11-01T14:59:59.000Z")).toMatchObject({
      ok: true,
      from: at("2026-11-01T11:30:00Z"),
      to: at("2026-11-01T15:00:00Z"),
    });
    expect(resolveRoomReportRange("custom", now, "2026-11-01", "2026-11-02T12:00:00-03:00")).toMatchObject({ ok: true, from: at("2026-11-01T03:00:00Z"), to: at("2026-11-02T15:00:01Z") });
    expect(resolveRoomReportRange("custom", now, "2026-11-01T11:30:00Z", "2026-12-31T00:00:00Z")).toMatchObject({ ok: true, to: now });
  });

  it("instante inválido, fim antes do início ou período acima do limite => erro", () => {
    expect(resolveRoomReportRange("custom", now, "2026-11-01T11:30:00", "2026-11-02")).toMatchObject({ ok: false, field: "from" });
    expect(resolveRoomReportRange("custom", now, "2026-11-01T25:00:00Z", "2026-11-02")).toMatchObject({ ok: false });
    expect(resolveRoomReportRange("custom", now, "2026-11-01T12:00:00Z", "2026-11-01T08:00:00Z")).toMatchObject({ ok: false, field: "to" });
    expect(resolveRoomReportRange("custom", now, "2026-01-01T00:00:00Z", "2026-12-01T00:00:00Z")).toMatchObject({ ok: false, field: "to" });
  });
});
