/**
 * Adapter REAL usado em produção pelo webhook (convocacaoRespostaReal.ts -> respostaTemplateReader). Sufixo `.tenant.test.ts`: sem o
 * tenant padrão de teste, então só passa se o próprio adapter abrir runWithTenant(empresa da conversa) antes de ler.
 * A leitura grava o tenant ativo no momento da consulta; o texto devolvido depende dele, para provar que não há vazamento entre empresas.
 * `personalizado` devolve só o texto/PREÂMBULO gravado pela empresa para o tipo pedido: os sufixos fixos são acrescentados depois, no
 * domínio (convocacaoRespostaTexto.ts), nunca vêm do banco.
 */
import { describe, expect, it, vi } from "vitest";
import { currentEmpresaId, hasTenantContext } from "../../../../platform/tenant/tenantContext.ts";
import type { MensagemTemplateDto } from "../../application/hemovidaMensagemTemplate.ts";

const VAZIO: MensagemTemplateDto = {
  convocacaoTexto: null,
  respostaSimTexto: null,
  respostaSimSemAgendaTexto: null,
  respostaNaoTexto: null,
  permanenciaMantidaTexto: null,
  confirmaBloqueioTexto: null,
};
const TEXTOS: Record<number, MensagemTemplateDto> = {
  7: {
    convocacaoTexto: "C7 {nome}",
    respostaSimTexto: "S7 {link}",
    respostaSimSemAgendaTexto: "SA7 {link}",
    respostaNaoTexto: "N7: tudo bem, obrigado!",
    permanenciaMantidaTexto: "P7: que bom!",
    confirmaBloqueioTexto: "B7: entendido.",
  },
  8: { ...VAZIO, respostaSimTexto: "S8 {link}", respostaNaoTexto: "N8: sem problema." },
  9: VAZIO,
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
const ler = respostaTemplateReader.personalizado;

describe("respostaTemplateReader (webhook, sem tenant na requisição)", () => {
  it("lê no tenant da empresa pedida e devolve só o campo do tipo, dela", async () => {
    leituras.length = 0;
    expect(hasTenantContext()).toBe(false);
    expect(await ler(7, "RESPOSTA_NAO")).toBe("N7: tudo bem, obrigado!");
    expect(await ler(9, "RESPOSTA_NAO")).toBeNull();
    expect(leituras).toEqual([{ pedido: 7, tenant: 7 }, { pedido: 9, tenant: 9 }]);
    expect(hasTenantContext()).toBe(false); // não vaza contexto para fora
  });

  it("cada tipo personalizável devolve a SUA coluna (sem misturar campos)", async () => {
    expect(await ler(7, "RESPOSTA_SIM")).toBe("S7 {link}");
    expect(await ler(7, "RESPOSTA_SIM_SEM_AGENDA")).toBe("SA7 {link}");
    expect(await ler(7, "RESPOSTA_NAO")).toBe("N7: tudo bem, obrigado!");
    expect(await ler(7, "PERMANENCIA_MANTIDA")).toBe("P7: que bom!");
    expect(await ler(7, "CONFIRMA_BLOQUEIO")).toBe("B7: entendido.");
    expect(await ler(8, "RESPOSTA_SIM")).toBe("S8 {link}");
    expect(await ler(8, "PERMANENCIA_MANTIDA")).toBeNull();
  });

  it("leituras concorrentes de empresas diferentes: cada uma no seu tenant, sem troca de texto", async () => {
    leituras.length = 0;
    const r = await Promise.all([
      ler(7, "RESPOSTA_NAO"),
      ler(8, "RESPOSTA_NAO"),
      ler(9, "RESPOSTA_NAO"),
      ler(7, "RESPOSTA_SIM"),
      ler(8, "CONFIRMA_BLOQUEIO"),
      ler(7, "CONFIRMA_BLOQUEIO"),
    ]);
    expect(r).toEqual(["N7: tudo bem, obrigado!", "N8: sem problema.", null, "S7 {link}", null, "B7: entendido."]);
    for (const l of leituras) expect(l.tenant).toBe(l.pedido);
    expect(leituras).toHaveLength(6);
  });

  it("empresaId inválido falha fechado (não lê sem tenant)", async () => {
    leituras.length = 0;
    // (o adapter lança de forma síncrona; o caso de uso o chama com await, então vira rejeição do mesmo jeito)
    await expect((async () => ler(0, "RESPOSTA_NAO"))()).rejects.toThrow(/empresaId inválido/);
    expect(leituras).toEqual([]);
  });
});
