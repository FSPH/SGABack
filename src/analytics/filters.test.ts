import { describe, it, expect } from "vitest";
import {
  addDays, bucketKey, bucketsBetween, describeFilters, diffDays, isValidTimezone, localParts, parseFilters,
  previousPeriod, zonedStartOfDayUtc,
} from "./filters.ts";

const NOW = new Date("2026-10-19T15:00:00Z"); // 12:00 em São Paulo

describe("fuso e fronteiras", () => {
  it("00:00 de São Paulo = 03:00Z (sem horário de verão atual)", () => {
    expect(zonedStartOfDayUtc("2026-10-19", "America/Sao_Paulo").toISOString()).toBe("2026-10-19T03:00:00.000Z");
    expect(zonedStartOfDayUtc("2026-10-19", "UTC").toISOString()).toBe("2026-10-19T00:00:00.000Z");
    expect(zonedStartOfDayUtc("2026-10-19", "America/Manaus").toISOString()).toBe("2026-10-19T04:00:00.000Z");
  });

  it("senha às 23:30 BRT (02:30Z do dia seguinte) pertence ao dia local anterior", () => {
    const p = localParts(new Date("2026-10-20T02:30:00Z"), "America/Sao_Paulo");
    expect(p.ymd).toBe("2026-10-19");
    expect(p.hour).toBe(23);
    const filters = parseFilters({ from: "2026-10-19", to: "2026-10-19" }, { now: NOW });
    expect(filters.ok).toBe(true);
    if (filters.ok) {
      const t = new Date("2026-10-20T02:30:00Z").getTime();
      expect(t >= filters.value.fromUtc.getTime() && t < filters.value.toUtc.getTime()).toBe(true);
    }
  });

  it("localParts: dow (0=domingo)", () => {
    expect(localParts(new Date("2026-10-18T15:00:00Z"), "America/Sao_Paulo").dow).toBe(0); // domingo
    expect(localParts(new Date("2026-10-19T15:00:00Z"), "America/Sao_Paulo").dow).toBe(1);
  });

  it("whitelist de fusos", () => {
    expect(isValidTimezone("America/Sao_Paulo")).toBe(true);
    expect(isValidTimezone("Europe/Paris")).toBe(false);
    expect(isValidTimezone("'; DROP TABLE")).toBe(false);
    expect(isValidTimezone(undefined)).toBe(false);
  });
});

describe("período anterior e buckets", () => {
  it("previousPeriod tem a mesma duração e termina no dia anterior", () => {
    const p = previousPeriod("2026-10-08", "2026-10-14", "America/Sao_Paulo");
    expect(p.from).toBe("2026-10-01");
    expect(p.to).toBe("2026-10-07");
    expect(diffDays(p.from, p.to)).toBe(6);
  });

  it("buckets sem lacunas; semana ISO começa na segunda", () => {
    expect(bucketKey("2026-10-18", "week")).toBe("2026-10-12"); // domingo
    expect(bucketKey("2026-10-19", "week")).toBe("2026-10-19"); // segunda
    expect(bucketKey("2026-10-19", "month")).toBe("2026-10-01");
    expect(bucketsBetween("2026-10-17", "2026-10-21", "day")).toHaveLength(5);
    expect(bucketsBetween("2026-10-17", "2026-10-21", "week")).toEqual(["2026-10-12", "2026-10-19"]);
    expect(bucketsBetween("2026-09-30", "2026-11-02", "month")).toEqual(["2026-09-01", "2026-10-01", "2026-11-01"]);
  });

  it("addDays atravessa mês/ano", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});

describe("parseFilters", () => {
  it("padrão: últimos 7 dias terminando hoje no fuso", () => {
    const r = parseFilters({}, { now: NOW });
    expect(r.ok && r.value.from).toBe("2026-10-13");
    expect(r.ok && r.value.to).toBe("2026-10-19");
  });

  it("filtros combinados são normalizados", () => {
    const r = parseFilters({
      from: "2026-10-01", to: "2026-10-07", unitId: "2", serviceId: "3", priority: "priority", priorityType: "idoso",
      status: "finished, Cancelled", hourFrom: "8", hourTo: "17", operatorId: "9", compare: "previous",
    } as any, { now: NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      unitId: 2, serviceId: 3, priority: "priority", priorityType: "idoso", statuses: ["finished", "cancelled"],
      hourFrom: 8, hourTo: 17, operatorId: 9, compare: "previous",
    });
    expect(r.value.previous?.from).toBe("2026-09-24");
    expect(describeFilters(r.value)).toMatchObject({ unitId: 2, hour: "8-17", compare: "previous" });
  });

  it("só hourFrom completa hourTo=23", () => {
    const r = parseFilters({ hourFrom: "20" } as any, { now: NOW });
    expect(r.ok && r.value.hourTo).toBe(23);
  });

  const bad = (q: Record<string, string>) => {
    const r = parseFilters(q, { now: NOW });
    expect(r.ok).toBe(false);
    return r.ok ? [] : r.issues;
  };

  it("rejeita: faixa que cruza meia-noite, from>to, data inválida, janela >366d, status/priority/unit inválidos", () => {
    expect(bad({ hourFrom: "22", hourTo: "2" })[0].path).toBe("hourFrom");
    expect(bad({ from: "2026-10-10", to: "2026-10-01" })[0].path).toBe("from");
    expect(bad({ from: "2026-02-30", to: "2026-03-01" })[0].path).toBe("from");
    expect(bad({ from: "2025-01-01", to: "2026-10-01" })[0].path).toBe("to");
    expect(bad({ status: "a;b" })[0].path).toBe("status");
    expect(bad({ priority: "x" })[0].path).toBe("priority");
    expect(bad({ unitId: "abc" })[0].path).toBe("unitId");
    expect(bad({ hourFrom: "24" })[0].path).toBe("hourFrom");
  });

  it("janela de exatamente 366 dias é aceita", () => {
    expect(parseFilters({ from: "2025-10-19", to: "2026-10-19" }, { now: NOW }).ok).toBe(true);
  });
});
