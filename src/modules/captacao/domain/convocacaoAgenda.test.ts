import { describe, expect, it } from "vitest";
import {
  LINK_VALIDADE_DIAS,
  MENSAGEM_AGENDA_INDISPONIVEL,
  MOTIVOS_AGENDA_INDISPONIVEL,
  expiracaoDoLink,
  motivoAgendaIndisponivel,
  urlLinkConvocacao,
  urlVitrineAgendas,
} from "./convocacaoAgenda.ts";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const TODAY = "2026-12-21";
const campanha = (over: Record<string, unknown> = {}) => ({
  status: "ACTIVE",
  startsOn: "2026-12-01",
  endsOn: "2026-12-31",
  bookingOpensAt: null,
  bookingClosesAt: null,
  audienceKind: "ABERTO",
  ...over,
});

describe("motivoAgendaIndisponivel", () => {
  it("agenda ACTIVE sem campanha ou com campanha aberta e no período: convocável (null)", () => {
    expect(motivoAgendaIndisponivel({ status: "ACTIVE", campanha: null }, TODAY, NOW)).toBeNull();
    expect(motivoAgendaIndisponivel({ status: "ACTIVE", campanha: campanha() }, TODAY, NOW)).toBeNull();
  });

  it("inexistente => NAO_ENCONTRADA; não ACTIVE => INATIVA (antes de olhar a campanha)", () => {
    expect(motivoAgendaIndisponivel(null, TODAY, NOW)).toBe("NAO_ENCONTRADA");
    for (const status of ["DRAFT", "INACTIVE", "ARCHIVED"]) {
      expect(motivoAgendaIndisponivel({ status, campanha: campanha({ audienceKind: "FECHADO_PARCEIRO" }) }, TODAY, NOW)).toBe("INATIVA");
    }
  });

  it("campanha de público fechado => CAMPANHA_FECHADA (mesmo dentro da janela)", () => {
    expect(motivoAgendaIndisponivel({ status: "ACTIVE", campanha: campanha({ audienceKind: "FECHADO_PARCEIRO" }) }, TODAY, NOW)).toBe("CAMPANHA_FECHADA");
  });

  it.each([
    ["pausada", { status: "PAUSED" }],
    ["antes do período", { startsOn: "2026-12-22" }],
    ["depois do período", { endsOn: "2026-12-20" }],
    ["inscrições ainda não abertas", { bookingOpensAt: new Date(NOW.getTime() + 60_000) }],
    ["inscrições encerradas", { bookingClosesAt: new Date(NOW.getTime() - 60_000) }],
  ])("campanha %s => FORA_DA_JANELA (mesma regra da oferta pública)", (_l, over) => {
    expect(motivoAgendaIndisponivel({ status: "ACTIVE", campanha: campanha(over) }, TODAY, NOW)).toBe("FORA_DA_JANELA");
  });

  it("todo motivo tem mensagem do campo", () => {
    for (const m of MOTIVOS_AGENDA_INDISPONIVEL) expect(MENSAGEM_AGENDA_INDISPONIVEL[m].length).toBeGreaterThan(5);
  });
});

describe("link de agendamento da convocação", () => {
  it("URL com a agenda, a empresa e o token no fragmento (rota do site)", () => {
    expect(urlLinkConvocacao("https://site.org", "doacao-centro", "hemose", "abc_DEF-1")).toBe(
      "https://site.org/#/agendar/doacao-centro?empresa=hemose&cv=abc_DEF-1",
    );
    expect(urlVitrineAgendas("https://site.org", "hemose")).toBe("https://site.org/#/agendar?empresa=hemose");
  });

  it("escapa slugs (defesa em profundidade: o slug já é validado na gravação)", () => {
    expect(urlLinkConvocacao("https://s", "a b", "e&x", "t")).toBe("https://s/#/agendar/a%20b?empresa=e%26x&cv=t");
  });

  it(`validade de ${LINK_VALIDADE_DIAS} dias a partir de agora`, () => {
    expect(expiracaoDoLink(NOW)).toEqual(new Date("2026-12-28T12:00:00.000Z"));
  });
});
