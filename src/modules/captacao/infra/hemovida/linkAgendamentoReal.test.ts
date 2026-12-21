import { describe, expect, it, vi } from "vitest";
import { conversaFake } from "../../../../test/convocacaoRespostaFakes.ts";
import type { VerificacaoAgenda } from "../../application/convocacaoAgenda.ts";
import { generateToken, hashToken, isWellFormedToken } from "../captacaoToken.ts";
import { createLinkAgendamento, type LinkAgendamentoDeps } from "./linkAgendamentoReal.ts";

const AGORA = new Date("2026-12-21T12:00:00.000Z");
const AGENDA = { id: 7, slug: "doacao-centro", name: "Doação", status: "ACTIVE", timezone: null, unidade: null, campanha: null };

function setup(over: Partial<LinkAgendamentoDeps> = {}, verificacao: VerificacaoAgenda = { agenda: AGENDA, motivo: null }) {
  const tenants: number[] = [];
  const deps: LinkAgendamentoDeps = {
    agendas: { verificar: vi.fn(async () => verificacao) },
    empresaSlug: vi.fn(async () => "hemose"),
    origem: () => "https://site.org",
    noTenant: async (empresaId, fn) => (tenants.push(empresaId), fn()),
    gerarToken: () => "T".repeat(43),
    hash: hashToken,
    ...over,
  };
  return { deps, tenants, link: createLinkAgendamento(deps) };
}

describe("linkAgendamentoReal", () => {
  it("disponibilidade: agenda convocável na empresa DA CONVERSA (no tenant dela)", async () => {
    const { link, deps, tenants } = setup();
    expect(await link.disponibilidade({ empresaOperadoraId: 2, agendaId: 7 })).toBe(true);
    expect(deps.agendas.verificar).toHaveBeenCalledWith(2, 7);
    expect(tenants).toEqual([2]);
  });

  it("disponibilidade false: convocação sem agenda, agenda não convocável ou sem origem pública", async () => {
    expect(await setup().link.disponibilidade({ empresaOperadoraId: 2, agendaId: null })).toBe(false);
    expect(await setup({}, { agenda: AGENDA, motivo: "INATIVA" }).link.disponibilidade({ empresaOperadoraId: 2, agendaId: 7 })).toBe(false);
    const semOrigem = setup({ origem: () => null });
    expect(await semOrigem.link.disponibilidade({ empresaOperadoraId: 2, agendaId: 7 })).toBe(false);
    expect(semOrigem.deps.agendas.verificar).not.toHaveBeenCalled();
  });

  it("emitir: token novo (32 bytes base64url), só o sha256 para o banco, URL com agenda/empresa/token e validade de 7 dias", async () => {
    const { link } = setup({ gerarToken: generateToken });
    const r = (await link.emitir(conversaFake({ empresaOperadoraId: 2, agendaId: 7 }), AGORA))!;
    const token = new URL(r.url.replace("/#/", "/")).searchParams.get("cv")!;
    expect(isWellFormedToken(token)).toBe(true);
    expect(r.url).toBe(`https://site.org/#/agendar/doacao-centro?empresa=hemose&cv=${token}`);
    expect(r.tokenHash).toBe(hashToken(token));
    expect(r.tokenHash).not.toContain(token);
    expect(r.expiraEm).toEqual(new Date("2026-12-28T12:00:00.000Z"));
    // dois links nunca repetem o token
    const r2 = (await link.emitir(conversaFake({ empresaOperadoraId: 2, agendaId: 7 }), AGORA))!;
    expect(r2.tokenHash).not.toBe(r.tokenHash);
  });

  it("emitir lê agenda e slug da empresa no tenant da conversa", async () => {
    const { link, deps, tenants } = setup();
    await link.emitir(conversaFake({ empresaOperadoraId: 2, agendaId: 7 }), AGORA);
    expect(tenants).toEqual([2]);
    expect(deps.agendas.verificar).toHaveBeenCalledWith(2, 7);
    expect(deps.empresaSlug).toHaveBeenCalledWith(2);
  });

  it.each([
    ["sem agenda na convocação", {}, { agendaId: null }, undefined],
    ["sem origem pública", { origem: () => null }, {}, undefined],
    ["agenda deixou de ser convocável", {}, {}, { agenda: AGENDA, motivo: "FORA_DA_JANELA" as const }],
    ["empresa sem slug", { empresaSlug: async () => null }, {}, undefined],
  ])("emitir null (%s): nenhum token gerado", async (_l, over, conv, verificacao) => {
    const gerarToken = vi.fn(() => "x");
    const { link } = setup({ ...over, gerarToken }, verificacao);
    expect(await link.emitir(conversaFake({ empresaOperadoraId: 2, agendaId: 7, ...conv }), AGORA)).toBeNull();
    expect(gerarToken).not.toHaveBeenCalled();
  });

  it("vitrine: agendas da empresa; null sem origem ou sem slug", async () => {
    expect(await setup().link.vitrine(2)).toBe("https://site.org/#/agendar?empresa=hemose");
    expect(await setup({ origem: () => null }).link.vitrine(2)).toBeNull();
    expect(await setup({ empresaSlug: async () => null }).link.vitrine(2)).toBeNull();
  });
});
