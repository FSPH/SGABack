import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { parseId, requireNumericId } from "./params.ts";

describe("params", () => {
  it("parseId aceita só inteiros positivos", () => {
    expect(parseId("12")).toBe(12);
    for (const bad of ["abc", "0", "-1", "1.5", "", "1e3", undefined, "9999999999"]) {
      expect(parseId(bad)).toBeNull();
    }
  });

  it("requireNumericId responde 400 para id não numérico e segue para os válidos", async () => {
    const app = new Hono();
    app.use("/rooms/:id/*", requireNumericId);
    app.get("/rooms/:id/x", (c) => c.json({ ok: true }));
    expect((await app.request("/rooms/abc/x")).status).toBe(400);
    expect((await app.request("/rooms/7/x")).status).toBe(200);
  });
});
