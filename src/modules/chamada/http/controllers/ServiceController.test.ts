import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const serviceModel = { findAll: vi.fn(), issuableIds: vi.fn() };
vi.mock("../../infra/Service.ts", () => ({ ServiceModel: serviceModel }));
vi.mock("../../../../platform/db/prisma.ts", () => ({ db: () => ({}), dbUnscoped: () => ({}) }));

const { ServiceController } = await import("./ServiceController.ts");

const app = new Hono().get("/", ServiceController.listAll);
const list = async (path: string) => (await (await app.request(path)).json()).map((s: any) => s.id);

const svc = (id: number) => ({
  id, name: `S${id}`, prefix: "A", color: null, unitId: 1, isActive: true, allowNormal: true, priorityCriteria: null,
  empresaOperadoraId: 9, slaMinutes: 15,
});

beforeEach(() => {
  vi.clearAllMocks();
  serviceModel.findAll.mockResolvedValue([svc(1), svc(2), svc(3)]);
  serviceModel.issuableIds.mockResolvedValue(new Set([1, 3]));
});

describe("ServiceController.listAll", () => {
  it.each(["/?totem_id=4", "/?unit_id=1", "/?totem_id=4&unit_id=1"])("escopo do totem (%s): serviço sem sala ativa não aparece", async (path) => {
    expect(await list(path)).toEqual([1, 3]);
    expect(serviceModel.issuableIds).toHaveBeenCalledWith([1, 2, 3]);
  });

  it("sem totem_id/unit_id (gestão, ex.: WorkflowManager): lista tudo e não calcula emissibilidade", async () => {
    expect(await list("/")).toEqual([1, 2, 3]);
    expect(serviceModel.issuableIds).not.toHaveBeenCalled();
  });

  it("responde o DTO público reduzido (sem empresa/SLA)", async () => {
    const [first] = await (await app.request("/?totem_id=4")).json();
    expect(first).toEqual({ id: 1, name: "S1", prefix: "A", color: null, unit_id: 1, is_active: 1, allow_normal: true, priority_criteria: null });
  });
});
