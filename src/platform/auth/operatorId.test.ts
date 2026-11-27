import { describe, it, expect } from "vitest";
import { getUserIdFromUser, getOperatorId } from "./operatorId.ts";

describe("getUserIdFromUser", () => {
  it("usa id, depois user, depois username", () => {
    expect(getUserIdFromUser({ id: 5 })).toBe(5);
    expect(getUserIdFromUser({ user: "7" })).toBe(7);
    expect(getUserIdFromUser({ username: 9 })).toBe(9);
  });

  it("retorna null para ausente ou não numérico", () => {
    expect(getUserIdFromUser(undefined)).toBeNull();
    expect(getUserIdFromUser({ user: "test" })).toBeNull();
  });

  it("retorna null para null, vazio, zero e negativo (nunca id falso)", () => {
    expect(getUserIdFromUser(null)).toBeNull();
    expect(getUserIdFromUser({})).toBeNull();
    expect(getUserIdFromUser({ id: null })).toBeNull();
    expect(getUserIdFromUser({ id: "" })).toBeNull();
    expect(getUserIdFromUser({ id: "  " })).toBeNull();
    expect(getUserIdFromUser({ id: 0 })).toBeNull();
    expect(getUserIdFromUser({ id: "-4" })).toBeNull();
    expect(getUserIdFromUser({ id: Infinity })).toBeNull();
  });

  it("getOperatorId lê o usuário do contexto", () => {
    const c: any = { get: (k: string) => (k === "user" ? { id: 3 } : undefined) };
    expect(getOperatorId(c)).toBe(3);
  });
});
