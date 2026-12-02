import { describe, it, expect } from "vitest";
import { checkViolation } from "./captacaoErrors.ts";

describe("checkViolation (SQLSTATE 23514)", () => {
  it("reconhece pelo código em vários níveis e extrai a constraint da mensagem", () => {
    const msg = 'new row for relation "captacao_agendas" violates check constraint "captacao_agendas_active_privacy_notice_check"';
    expect(checkViolation({ code: "23514", message: msg })).toEqual({ constraint: "captacao_agendas_active_privacy_notice_check" });
    expect(checkViolation({ meta: { code: "23514" } })).toEqual({});
    expect(checkViolation({ message: "wrapped", cause: { originalCode: "23514", originalMessage: msg } })).toEqual({
      constraint: "captacao_agendas_active_privacy_notice_check",
    });
  });

  it("reconhece só pela mensagem e pelo campo constraint do driver", () => {
    expect(checkViolation(new Error('violates check constraint "x_check"'))).toEqual({ constraint: "x_check" });
    expect(checkViolation({ code: "23514", constraint: "y_check" })).toEqual({ constraint: "y_check" });
  });

  it("outros erros, null e primitivos não são violação de CHECK", () => {
    expect(checkViolation(new Error("boom"))).toBeNull();
    expect(checkViolation({ code: "P2002" })).toBeNull();
    expect(checkViolation(null)).toBeNull();
    expect(checkViolation("23514")).toBeNull();
  });
});
