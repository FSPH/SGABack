import { describe, it, expect, vi } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const dbMock = createPrismaMock();
dbMock.systemSetting = { findMany: vi.fn(), upsert: vi.fn((args: any) => args) };
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));

const { SystemSettingModel } = await import("./SystemSetting.ts");

describe("SystemSettingModel", () => {
  it("findAll lista as linhas", async () => {
    dbMock.systemSetting.findMany.mockResolvedValue([{ key: "a" }]);
    expect(await SystemSettingModel.findAll()).toEqual([{ key: "a" }]);
  });

  it("upsertMany grava todas as chaves em uma transação", async () => {
    dbMock.$transaction.mockImplementation(async (ops: any[]) => ops);
    const result = await SystemSettingModel.upsertMany({ idle_timeout_s: 300, idle_warning_s: 30 }, 9);
    expect(dbMock.systemSetting.upsert).toHaveBeenCalledTimes(2);
    expect(result[0]).toEqual({
      where: { empresaOperadoraId_key: { empresaOperadoraId: 1, key: "idle_timeout_s" } },
      create: { empresaOperadoraId: 1, key: "idle_timeout_s", value: 300, updatedBy: 9 },
      update: { value: 300, updatedBy: 9 },
    });
  });
});
