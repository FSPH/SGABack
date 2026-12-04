import { describe, it, expect } from "vitest";
import { BookingPageInputSchema, changedFields, logoUrlError, normalizeDomain, toPublicBookingPage } from "./captacaoPagina.ts";

const base = {
  published: true, title: "Agende seu atendimento", subtitle: "Escolha o serviço.", headerName: "FSPH", logoUrl: null, servicesMode: "all" as const, serviceIds: [],
  allowSaveData: true, allowRecover: true, allowCancel: true, emptyMessage: "Volte em breve.", receiptMessage: "", embedDomains: [], embedEvents: true,
};

describe("captacaoPagina", () => {
  it("logo: vazia, http(s) e PNG/JPEG embutido; recusa javascript:, SVG e texto solto", () => {
    for (const v of [null, "", "https://x.com/l.png", "http://x.com/l.jpg", "data:image/png;base64,iVBOR=", "data:image/jpeg;base64,/9j/4AAQ"]) expect(logoUrlError(v)).toBeNull();
    for (const v of ["javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zz4=", "data:text/html;base64,PGI+", "logo.png", "ftp://x/l.png", "https://x.com/" + "a".repeat(2100), "data:image/png;base64," + "A".repeat(200_001)]) expect(logoUrlError(v)).not.toBeNull();
  });
  it("domínios: sem esquema nem caminho, minúsculos, com *. opcional", () => {
    expect(normalizeDomain(" HTTPS://WWW.FSPH.SE.GOV.BR/agendar ")).toBe("www.fsph.se.gov.br");
    expect(normalizeDomain("*.saude.se.gov.br")).toBe("*.saude.se.gov.br");
    for (const v of ["localhost", "a b.com", "*.com.", "exemplo", "", "http://"]) expect(normalizeDomain(v)).toBeNull();
  });
  it("valida e normaliza a gravação", () => {
    const ok = BookingPageInputSchema.parse({ ...base, servicesMode: "selected", serviceIds: [3, 3, 5], embedDomains: ["WWW.Exemplo.se.gov.br", "www.exemplo.se.gov.br"], logoUrl: "" });
    expect(ok.serviceIds).toEqual([3, 5]);
    expect(ok.embedDomains).toEqual(["www.exemplo.se.gov.br"]);
    expect(ok.logoUrl).toBeNull();
  });
  it.each([
    [{ title: "ab" }], [{ title: "x".repeat(121) }], [{ servicesMode: "selected", serviceIds: [] }], [{ embedDomains: ["lixo"] }], [{ logoUrl: "javascript:x" }],
    [{ emptyMessage: "x".repeat(201) }], [{ extra: 1 }], [{ serviceIds: [0] }],
  ])("recusa %j", (patch) => {
    expect(BookingPageInputSchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });
  it("DTO público: serviceIds null = todos; regras agrupadas; sem metadados de gestão", () => {
    const pub = toPublicBookingPage(BookingPageInputSchema.parse(base));
    expect(pub).toMatchObject({ published: true, serviceIds: null, rules: { saveData: true, recover: true, cancel: true }, embed: { domains: [], events: true } });
    expect(toPublicBookingPage(BookingPageInputSchema.parse({ ...base, servicesMode: "selected", serviceIds: [2] })).serviceIds).toEqual([2]);
    expect(pub).not.toHaveProperty("updatedAt");
  });
  it("campos alterados (para a auditoria): só nomes", () => {
    const a = BookingPageInputSchema.parse(base);
    expect(changedFields(a, a)).toEqual([]);
    expect(changedFields(a, { ...a, title: "Outro", published: false })).toEqual(["published", "title"]);
  });
});
