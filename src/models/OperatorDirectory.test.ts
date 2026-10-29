import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPrismaMock } from "../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../lib/prisma.ts", () => ({ db: () => dbMock }));

const { OperatorDirectoryModel, recordableName } = await import("./OperatorDirectory.ts");

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  dbMock.operatorDirectory.upsert.mockResolvedValue({});
});

describe("recordableName", () => {
  it("rejeita vazio, só espaços, indefinido e o fallback 'Operador #id'; apara e limita a 120", () => {
    expect(recordableName(5, "")).toBeNull();
    expect(recordableName(5, "   ")).toBeNull();
    expect(recordableName(5, undefined)).toBeNull();
    expect(recordableName(5, null)).toBeNull();
    expect(recordableName(5, "Operador #5")).toBeNull();
    expect(recordableName(5, "Operador #6")).toBe("Operador #6");
    expect(recordableName(5, "  Ana  ")).toBe("Ana");
    expect(recordableName(5, "x".repeat(300))).toHaveLength(120);
  });

  it("remove caracteres de controle e normaliza para NFC", () => {
    expect(recordableName(5, "Ana\u0000\n\tSilva")).toBe("AnaSilva");
    expect(recordableName(5, "\u0007\u001f")).toBeNull();
    expect(recordableName(5, "José")).toBe("José");
  });
});

describe("OperatorDirectoryModel.remember", () => {
  it("faz upsert por operatorId", async () => {
    expect(await OperatorDirectoryModel.remember(5, "Ana")).toBe(true);
    expect(dbMock.operatorDirectory.upsert).toHaveBeenCalledWith({
      where: { operatorId: 5 }, create: { operatorId: 5, name: "Ana" }, update: { name: "Ana" },
    });
  });

  it("não grava nome vazio nem o fallback", async () => {
    expect(await OperatorDirectoryModel.remember(5, "Operador #5")).toBe(false);
    expect(await OperatorDirectoryModel.remember(5, "")).toBe(false);
    expect(dbMock.operatorDirectory.upsert).not.toHaveBeenCalled();
  });

  it("best-effort: falha do banco não lança, só loga sem o nome", async () => {
    dbMock.operatorDirectory.upsert.mockRejectedValue(Object.assign(new Error("relation does not exist Ana"), { code: "P2021" }));
    await expect(OperatorDirectoryModel.remember(5, "Ana")).resolves.toBe(false);
    const msg = String((console.warn as any).mock.calls[0][0]);
    expect(msg).toContain("P2021");
    expect(msg).not.toContain("Ana");
    dbMock.operatorDirectory.upsert.mockRejectedValue("boom");
    await expect(OperatorDirectoryModel.remember(5, "Ana")).resolves.toBe(false);
  });
});
