import { describe, it, expect } from "vitest";
import { Prisma } from "@prisma/client";
import { createPrismaMock } from "./prismaMock.ts";

const delegateName = (model: string) => model[0].toLowerCase() + model.slice(1);

describe("createPrismaMock", () => {
  it("cobre todos os models Captacao* do schema, além de unit e service", () => {
    const mock = createPrismaMock();
    const models = Object.values(Prisma.ModelName).filter((m) => m.startsWith("Captacao"));
    expect(models.length).toBeGreaterThanOrEqual(10);
    for (const model of [...models, "Unit", "Service"]) {
      const delegate = mock[delegateName(model)];
      expect(delegate, model).toBeDefined();
      for (const op of ["findMany", "findUnique", "findFirst", "count", "create", "update", "updateMany", "delete", "deleteMany"]) {
        expect(typeof delegate[op], `${model}.${op}`).toBe("function");
      }
    }
  });

  it("$transaction executa o callback com o próprio mock", async () => {
    const mock = createPrismaMock();
    await expect(mock.$transaction(async (tx: unknown) => tx === mock)).resolves.toBe(true);
  });
});
