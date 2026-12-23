import { describe, it, expect, vi, beforeEach } from "vitest";

const dbMock: any = {
  workflow: { findMany: vi.fn() },
  serviceRoom: { findMany: vi.fn() },
  workflowStep: { findMany: vi.fn() },
};
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));

const { ServiceModel } = await import("./Service.ts");

const stepRoom = (isActive: boolean, serviceIds: number[]) => ({ room: { isActive, serviceRooms: serviceIds.map((serviceId) => ({ serviceId })) } });

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.workflow.findMany.mockResolvedValue([]);
  dbMock.serviceRoom.findMany.mockResolvedValue([]);
  dbMock.workflowStep.findMany.mockResolvedValue([]);
});

describe("ServiceModel.issuableIds", () => {
  it("lista vazia não consulta o banco", async () => {
    expect(await ServiceModel.issuableIds([])).toEqual(new Set());
    expect(dbMock.workflow.findMany).not.toHaveBeenCalled();
  });

  it("sem fluxo: só entra o serviço com sala ATIVA vinculada (filtro de sala ativa vai no banco)", async () => {
    dbMock.serviceRoom.findMany.mockResolvedValue([{ serviceId: 1 }, { serviceId: 1 }]);
    expect(await ServiceModel.issuableIds([1, 2, 2])).toEqual(new Set([1]));
    expect(dbMock.serviceRoom.findMany).toHaveBeenCalledWith({
      where: { serviceId: { in: [1, 2] }, room: { isActive: true } }, select: { serviceId: true },
    });
    expect(dbMock.workflowStep.findMany).not.toHaveBeenCalled(); // nenhum fluxo => nenhuma etapa a carregar
  });

  it("com fluxo ativo: usa a 1ª etapa do (1º) fluxo do serviço, em lote", async () => {
    dbMock.workflow.findMany.mockResolvedValue([
      { id: 50, serviceId: 3 }, { id: 51, serviceId: 3 }, // 2º fluxo ativo do mesmo serviço é ignorado (= emissão)
      { id: 60, serviceId: 4 },
      { id: 70, serviceId: 5 },
    ]);
    // Sala direta do serviço 4 não salva um fluxo cuja 1ª etapa não tem sala ativa.
    dbMock.serviceRoom.findMany.mockResolvedValue([{ serviceId: 4 }]);
    dbMock.workflowStep.findMany.mockResolvedValue([
      { workflowId: 50, stepOrder: 1, name: "Triagem", workflowStepRooms: [stepRoom(true, [3])] },
      { workflowId: 51, stepOrder: 1, name: "X", workflowStepRooms: [] },
      { workflowId: 60, stepOrder: 1, name: "Triagem", workflowStepRooms: [stepRoom(false, [4])] },
      { workflowId: 60, stepOrder: 2, name: "Coleta", workflowStepRooms: [stepRoom(true, [4])] },
      // fluxo 70 sem etapas
    ]);
    expect(await ServiceModel.issuableIds([3, 4, 5])).toEqual(new Set([3]));
    expect(dbMock.workflow.findMany).toHaveBeenCalledWith({
      where: { serviceId: { in: [3, 4, 5] }, isActive: true }, select: { id: true, serviceId: true }, orderBy: { id: "asc" },
    });
    expect(dbMock.workflowStep.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.workflowStep.findMany.mock.calls[0][0].where).toEqual({ workflowId: { in: [50, 60, 70] } });
  });
});
