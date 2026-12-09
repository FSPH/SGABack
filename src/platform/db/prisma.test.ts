import { describe, it, expect, afterEach } from "vitest";
import { db, dbUnscoped, getPrisma } from "./prisma.ts";

describe("prisma (db / dbUnscoped)", () => {
  const original = process.env.DATABASE_URL;
  afterEach(() => {
    process.env.DATABASE_URL = original;
  });

  it("db() devolve o client estendido (memoizado) e dbUnscoped() o client base", () => {
    process.env.DATABASE_URL = "postgresql://u:p@localhost:5432/x";
    const base = getPrisma();
    const scoped = db();
    expect(db()).toBe(scoped);
    expect(dbUnscoped()).toBe(base);
    expect(scoped).not.toBe(base);
    expect(typeof scoped.$transaction).toBe("function");
    expect(typeof scoped.unit.findMany).toBe("function");
  });
});
