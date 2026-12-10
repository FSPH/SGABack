import { describe, expect, it } from "vitest";
import { bannerDe, type FatosDoBanner } from "./banner.ts";

const NOW = new Date("2026-12-09T15:00:00Z");
const base: FatosDoBanner = { estado: "ATIVA", trialEndsAt: null, cancelAtPeriodEnd: false, currentPeriodEnd: null, now: NOW, timeZone: "America/Sao_Paulo" };

describe("bannerDe", () => {
  it("sem aviso: ATIVA e ISENTA em dia", () => {
    expect(bannerDe(base)).toBeNull();
    expect(bannerDe({ ...base, estado: "ISENTA" })).toBeNull();
  });

  it("atraso: AVISO é aviso; RESTRITA, SUSPENSA e CORTADA são erro, com mensagem que diz como sair", () => {
    expect(bannerDe({ ...base, estado: "AVISO" })).toMatchObject({ codigo: "AVISO", nivel: "aviso" });
    for (const estado of ["RESTRITA", "SUSPENSA", "CORTADA"] as const) {
      const b = bannerDe({ ...base, estado })!;
      expect(b).toMatchObject({ codigo: estado, nivel: "erro" });
      expect(b.mensagem).toMatch(/Regularize/);
    }
    expect(bannerDe({ ...base, estado: "SUSPENSA" })!.mensagem).toMatch(/dados foram mantidos/);
  });

  it("TRIAL informa a data (no fuso) e os dias restantes; hoje = 0 dias; sem data não mostra nada", () => {
    expect(bannerDe({ ...base, estado: "TRIAL", trialEndsAt: new Date("2026-12-14T12:00:00Z") })).toEqual({ codigo: "TRIAL", nivel: "info", mensagem: "Período de teste até 14/12/2026 (5 dias restantes)." });
    expect(bannerDe({ ...base, estado: "TRIAL", trialEndsAt: new Date("2026-12-10T12:00:00Z") })!.mensagem).toContain("(1 dia restante)");
    expect(bannerDe({ ...base, estado: "TRIAL", trialEndsAt: new Date("2026-12-09T20:00:00Z") })!.mensagem).toContain("(0 dias restantes)");
    expect(bannerDe({ ...base, estado: "TRIAL", trialEndsAt: new Date("2026-12-01T12:00:00Z") })!.mensagem).toBe("Período de teste até 01/12/2026.");
    expect(bannerDe({ ...base, estado: "TRIAL" })).toBeNull();
  });

  it("cancelamento agendado (assinatura ativa) avisa a data de fim", () => {
    expect(bannerDe({ ...base, cancelAtPeriodEnd: true, currentPeriodEnd: new Date("2027-01-01T12:00:00Z") })).toEqual({ codigo: "CANCELAMENTO_AGENDADO", nivel: "aviso", mensagem: "A assinatura será cancelada em 01/01/2027." });
    expect(bannerDe({ ...base, cancelAtPeriodEnd: true })).toBeNull();
  });
});
