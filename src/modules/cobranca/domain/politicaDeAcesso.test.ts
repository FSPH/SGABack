import { describe, expect, it } from "vitest";
import { BILLING_SURFACES } from "../../../platform/billing/accessGate.ts";
import { ESTADOS_ACESSO } from "./estadoAcesso.ts";
import { decidirAcesso, superficiePermitida } from "./politicaDeAcesso.ts";

describe("política de acesso", () => {
  it("estados sem restrição liberam tudo (AVISO só avisa)", () => {
    for (const e of ["ISENTA", "TRIAL", "ATIVA", "AVISO"] as const) for (const s of BILLING_SURFACES) expect(superficiePermitida(e, s), `${e} ${s}`).toBe(true);
  });

  it("RESTRITA bloqueia só admin_escrita", () => {
    for (const s of BILLING_SURFACES) expect(superficiePermitida("RESTRITA", s), s).toBe(s !== "admin_escrita");
    expect(decidirAcesso("RESTRITA", "admin_escrita")).toMatchObject({ allowed: false, code: "BILLING_RESTRICTED", state: "RESTRITA" });
  });

  it("SUSPENSA e CORTADA: só auth_assinatura", () => {
    for (const e of ["SUSPENSA", "CORTADA"] as const) {
      for (const s of BILLING_SURFACES) expect(superficiePermitida(e, s), `${e} ${s}`).toBe(s === "auth_assinatura");
      expect(decidirAcesso(e, "operacao")).toMatchObject({ allowed: false, code: "BILLING_SUSPENDED", state: e });
      expect(decidirAcesso(e, "auth_assinatura")).toEqual({ allowed: true, state: e });
    }
  });

  it("auth_assinatura é permitida em todos os estados", () => {
    for (const e of ESTADOS_ACESSO) expect(superficiePermitida(e, "auth_assinatura")).toBe(true);
  });
});
