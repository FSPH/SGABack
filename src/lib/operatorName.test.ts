import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { authenticatedOperatorName, firstName, OPERATOR_NAME_MAX } from "./operatorName.ts";

describe("firstName", () => {
  it("pega o primeiro candidato string não vazio, aparado", () => {
    expect(firstName([undefined, "   ", 5, null, "  Maria  ", "Outra"])).toBe("Maria");
  });
  it("trunca em OPERATOR_NAME_MAX", () => {
    expect(firstName(["x".repeat(500)])).toHaveLength(OPERATOR_NAME_MAX);
  });
  it("sem candidato válido => undefined", () => {
    expect(firstName([])).toBeUndefined();
    expect(firstName(["", "  ", 1, {}])).toBeUndefined();
  });
});

describe("authenticatedOperatorName", () => {
  const nameFor = async (user: unknown) => {
    const app = new Hono();
    app.get("/", (c) => {
      if (user !== undefined) c.set("user" as never, user as never);
      return c.json({ name: authenticatedOperatorName(c) ?? null });
    });
    return (await (await app.request("/")).json()).name;
  };

  it("prioridade fullname > displayName > name", async () => {
    expect(await nameFor({ fullname: "A", displayName: "B", name: "C" })).toBe("A");
    expect(await nameFor({ fullname: " ", displayName: "B", name: "C" })).toBe("B");
    expect(await nameFor({ name: "C" })).toBe("C");
  });
  it("sem usuário ou sem nome => undefined (nunca inventa a partir de outra fonte)", async () => {
    expect(await nameFor(undefined)).toBeNull();
    expect(await nameFor({ id: 1, email: "a@b.c" })).toBeNull();
  });
});
