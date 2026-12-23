/**
 * Adapter REAL usado em produção pelo webhook (convocacaoRespostaReal.ts -> respostaTemplateReader). Sufixo `.tenant.test.ts`: sem o
 * tenant padrão de teste, então só passa se o próprio adapter abrir runWithTenant(empresa da conversa) antes de ler.
 * A leitura grava o tenant ativo no momento da consulta; o texto devolvido depende dele, para provar que não há vazamento entre empresas.
 * respostaNao devolve só o PREÂMBULO gravado pela empresa: a pergunta fixa de permanência é acrescentada depois, no domínio
 * (convocacaoRespostaTexto.ts), nunca vem do banco.
 */
import { describe, expect, it, vi } from "vitest";
import { currentEmpresaId, hasTenantContext } from "../../../../platform/tenant/tenantContext.ts";

const TEXTOS: Record<number, { convocacaoTexto: string | null; respostaSimTexto: string | null; respostaNaoTexto: string | null }> = {
  7: { convocacaoTexto: "C7 {nome}", respostaSimTexto: "S7 {link}", respostaNaoTexto: "N7: tudo bem, obrigado!" },
  8: { convocacaoTexto: null, respostaSimTexto: "S8 {link}", respostaNaoTexto: "N8: sem problema." },
  9: { convocacaoTexto: null, respostaSimTexto: null, respostaNaoTexto: null },
};
const leituras: Array<{ pedido: number; tenant: number }> = [];

vi.mock("../../application/hemovidaMensagemTemplate.ts", () => ({
  getMensagemTemplate: vi.fn(async (empresaId: number) => {
    // a empresa 7 demora: leituras concorrentes intercalam e o contexto de cada uma precisa se manter
    await new Promise((r) => setTimeout(r, empresaId === 7 ? 15 : 0));
    const tenant = currentEmpresaId(); // lança sem contexto (fail-closed)
    leituras.push({ pedido: empresaId, tenant });
    return TEXTOS[tenant];
  }),
}));

const { respostaTemplateReader } = await import("./hemovidaMensagemTemplatePrisma.ts");

describe("respostaTemplateReader (webhook, sem tenant na requisição)", () => {
  it("respostaNao lê no tenant da empresa pedida e devolve só o respostaNaoTexto dela", async () => {
    leituras.length = 0;
    expect(hasTenantContext()).toBe(false);
    expect(await respostaTemplateReader.respostaNao(7)).toBe("N7: tudo bem, obrigado!");
    expect(await respostaTemplateReader.respostaNao(9)).toBeNull();
    expect(leituras).toEqual([{ pedido: 7, tenant: 7 }, { pedido: 9, tenant: 9 }]);
    expect(hasTenantContext()).toBe(false); // não vaza contexto para fora
  });

  it("respostaSimComLink e respostaNao não se misturam (cada porta devolve o seu campo)", async () => {
    expect(await respostaTemplateReader.respostaSimComLink(8)).toBe("S8 {link}");
    expect(await respostaTemplateReader.respostaNao(8)).toBe("N8: sem problema.");
  });

  it("leituras concorrentes de empresas diferentes: cada uma no seu tenant, sem troca de texto", async () => {
    leituras.length = 0;
    const r = await Promise.all([
      respostaTemplateReader.respostaNao(7),
      respostaTemplateReader.respostaNao(8),
      respostaTemplateReader.respostaNao(9),
      respostaTemplateReader.respostaSimComLink(7),
    ]);
    expect(r).toEqual(["N7: tudo bem, obrigado!", "N8: sem problema.", null, "S7 {link}"]);
    for (const l of leituras) expect(l.tenant).toBe(l.pedido);
    expect(leituras).toHaveLength(4);
  });

  it("empresaId inválido falha fechado (não lê sem tenant)", async () => {
    leituras.length = 0;
    // (o adapter lança de forma síncrona; o caso de uso o chama com await, então vira rejeição do mesmo jeito)
    await expect((async () => respostaTemplateReader.respostaNao(0))()).rejects.toThrow(/empresaId inválido/);
    expect(leituras).toEqual([]);
  });
});
