import { afterEach, describe, expect, it } from "vitest";
import { runWithTenant } from "../../../platform/tenant/tenantContext.ts";
import { getCachedAvailability, invalidateAvailability, setCachedAvailability } from "./captacaoAvailabilityCache.ts";
import { getCachedGlobalConsent, invalidateGlobalConsentCache, setCachedGlobalConsent } from "./captacaoConsentCache.ts";

// Caches em memória são por PROCESSO e atendem várias empresas: a chave inclui a empresa do contexto (nunca vaza entre empresas).
describe("caches da Captação por empresa", () => {
  afterEach(() => {
    invalidateAvailability();
    invalidateGlobalConsentCache();
  });

  it("disponibilidade: mesmo slug/período em empresas diferentes não se enxerga", () => {
    runWithTenant(1, () => setCachedAvailability("doacao", "2026-12-01", "2026-12-31", 10, { dono: "A" }));
    expect(runWithTenant(2, () => getCachedAvailability("doacao", "2026-12-01", "2026-12-31"))).toBeUndefined();
    expect(runWithTenant(1, () => getCachedAvailability("doacao", "2026-12-01", "2026-12-31"))).toEqual({ dono: "A" });
    runWithTenant(2, () => setCachedAvailability("doacao", "2026-12-01", "2026-12-31", 20, { dono: "B" }));
    expect(runWithTenant(1, () => getCachedAvailability("doacao", "2026-12-01", "2026-12-31"))).toEqual({ dono: "A" });
  });

  it("disponibilidade: sem contexto de tenant lança (fail-closed)", () => {
    expect(() => getCachedAvailability("doacao", "a", "b")).toThrow();
  });

  it("consentimento: cada empresa tem o seu; invalidar uma não derruba a outra", () => {
    runWithTenant(1, () => setCachedGlobalConsent({ versao: 3 }));
    runWithTenant(2, () => setCachedGlobalConsent({ versao: 9 }));
    expect(runWithTenant(1, () => getCachedGlobalConsent())).toEqual({ versao: 3 });
    expect(runWithTenant(2, () => getCachedGlobalConsent())).toEqual({ versao: 9 });
    invalidateGlobalConsentCache(1);
    expect(runWithTenant(1, () => getCachedGlobalConsent())).toBeUndefined();
    expect(runWithTenant(2, () => getCachedGlobalConsent())).toEqual({ versao: 9 });
  });

  it("consentimento: sem contexto de tenant lança (fail-closed)", () => {
    expect(() => getCachedGlobalConsent()).toThrow();
  });
});
