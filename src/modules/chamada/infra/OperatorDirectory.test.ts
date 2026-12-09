import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const dbMock = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => dbMock }));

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
      where: { empresaOperadoraId_operatorId: { empresaOperadoraId: 1, operatorId: 5 } }, create: { empresaOperadoraId: 1, operatorId: 5, name: "Ana" }, update: { name: "Ana" },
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

describe("recordableName: bordas", () => {
  it("tipo nao-string => null; fallback com espacos/controle tambem e rejeitado", () => {
    expect(recordableName(5, 42 as unknown as string)).toBeNull();
    expect(recordableName(5, "  Operador #5\n")).toBeNull();
  });

  it("normaliza NFC (acento decomposto) e limita a 120 apos aparar", () => {
    expect(recordableName(5, "José")).toBe("José");
    expect(recordableName(5, `  ${"y".repeat(130)}`)).toHaveLength(120);
  });
});

describe("OperatorDirectoryModel.remember: valor gravado", () => {
  it("grava o nome normalizado (aparado, sem controle), nunca o bruto", async () => {
    await OperatorDirectoryModel.remember(5, "  Ana\u0000 ");
    expect(dbMock.operatorDirectory.upsert.mock.calls[0][0]).toMatchObject({ create: { name: "Ana" }, update: { name: "Ana" } });
  });
});

describe("OperatorDirectoryModel.findName", () => {
  it("devolve o nome; ausente, nome vazio ou falha do banco => null sem lancar", async () => {
    dbMock.operatorDirectory.findUnique.mockResolvedValueOnce({ name: "Ana" });
    expect(await OperatorDirectoryModel.findName(5)).toBe("Ana");
    expect(dbMock.operatorDirectory.findUnique.mock.calls[0][0].where).toEqual({ empresaOperadoraId_operatorId: { empresaOperadoraId: 1, operatorId: 5 } });
    dbMock.operatorDirectory.findUnique.mockResolvedValueOnce(null);
    expect(await OperatorDirectoryModel.findName(5)).toBeNull();
    dbMock.operatorDirectory.findUnique.mockResolvedValueOnce({ name: null });
    expect(await OperatorDirectoryModel.findName(5)).toBeNull();
    dbMock.operatorDirectory.findUnique.mockRejectedValueOnce(new Error("down"));
    expect(await OperatorDirectoryModel.findName(5)).toBeNull();
  });
});

describe("OperatorDirectoryModel.findNames", () => {
  it("busca em lote (1 query), sem ids repetidos, e devolve Map id -> nome", async () => {
    dbMock.operatorDirectory.findMany.mockResolvedValue([{ operatorId: 5, name: "Ana" }, { operatorId: 6, name: "" }]);
    const m = await OperatorDirectoryModel.findNames([5, 6, 5, 7]);
    expect(dbMock.operatorDirectory.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.operatorDirectory.findMany.mock.calls[0][0].where).toEqual({ operatorId: { in: [5, 6, 7] } });
    expect([...m.entries()]).toEqual([[5, "Ana"]]);
  });

  it("lista vazia nao consulta; falha do banco degrada para Map vazio sem lancar", async () => {
    expect((await OperatorDirectoryModel.findNames([])).size).toBe(0);
    expect(dbMock.operatorDirectory.findMany).not.toHaveBeenCalled();
    dbMock.operatorDirectory.findMany.mockRejectedValue(new Error("down"));
    expect((await OperatorDirectoryModel.findNames([1])).size).toBe(0);
  });
});
