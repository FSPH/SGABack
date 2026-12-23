/**
 * Integração em memória do fluxo de textos de WhatsApp (service REAL hemovidaMensagemTemplate + domain REAL de validação).
 * Só o delegate Prisma `hemovidaMensagemTemplate` (upsert por empresa) e `captacaoAuditLog.createMany` são fakes com estado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";
import type { MensagemTemplateDto } from "./hemovidaMensagemTemplate.ts";

type Row = { empresaOperadoraId: number } & MensagemTemplateDto;

/** DTO com os seis campos: os não informados ficam null (= padrão do código). */
const dto = (campos: Partial<MensagemTemplateDto> = {}): MensagemTemplateDto => ({
  convocacaoTexto: null,
  respostaSimTexto: null,
  respostaSimSemAgendaTexto: null,
  respostaNaoTexto: null,
  permanenciaMantidaTexto: null,
  confirmaBloqueioTexto: null,
  ...campos,
});

function createStore() {
  const rows = new Map<number, Row>();
  const delegate = {
    findUnique: vi.fn(async ({ where }: { where: { empresaOperadoraId: number } }) => {
      const hit = rows.get(where.empresaOperadoraId);
      return hit ? { ...hit } : null;
    }),
    upsert: vi.fn(async ({ where, create, update }: { where: { empresaOperadoraId: number }; create: Row; update: Partial<Row> }) => {
      const hit = rows.get(where.empresaOperadoraId);
      const row = hit ? { ...hit, ...update } : { ...create };
      rows.set(where.empresaOperadoraId, row);
      return { ...row };
    }),
  };
  return { rows, delegate };
}

let store = createStore();
let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const { getMensagemModelo, getMensagemTemplate, updateMensagemTemplate } = await import("./hemovidaMensagemTemplate.ts");

const A = 10;
const B = 20;
const actor = { userId: 42, now: new Date("2026-12-22T12:00:00Z") };
const auditEntries = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any[]) => c[0].data);

beforeEach(() => {
  store = createStore();
  prismaMock = createPrismaMock();
  prismaMock.hemovidaMensagemTemplate = store.delegate;
});

describe("getMensagemTemplate", () => {
  it("sem linha: devolve os seis campos null", async () => {
    expect(await getMensagemTemplate(A)).toEqual(dto());
  });

  it("com linha existente: devolve os textos gravados", async () => {
    store.rows.set(A, { empresaOperadoraId: A, ...dto({ convocacaoTexto: "Oi {nome}", respostaNaoTexto: "Tudo bem!" }) });
    expect(await getMensagemTemplate(A)).toEqual(dto({ convocacaoTexto: "Oi {nome}", respostaNaoTexto: "Tudo bem!" }));
  });
});

describe("updateMensagemTemplate", () => {
  it("cria a linha (upsert) no 1º PATCH e audita os campos alterados", async () => {
    const r = await updateMensagemTemplate(A, { convocacaoTexto: "Fala {nome}, falta {tipo} no {hemocentro}!" }, actor);
    expect(r).toEqual(dto({ convocacaoTexto: "Fala {nome}, falta {tipo} no {hemocentro}!" }));
    expect(store.rows.get(A)).toMatchObject({ convocacaoTexto: "Fala {nome}, falta {tipo} no {hemocentro}!" });
    expect(auditEntries()).toEqual([
      expect.objectContaining({ action: "UPDATE_MENSAGEM_TEMPLATE", details: { fields: ["convocacaoTexto"] } }),
    ]);
  });

  it("PATCH parcial mescla com o que já existe (não apaga o outro campo)", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "A" }, actor);
    await updateMensagemTemplate(A, { respostaSimTexto: "Agende aqui: {link}" }, actor);
    expect(await getMensagemTemplate(A)).toEqual(dto({ convocacaoTexto: "A", respostaSimTexto: "Agende aqui: {link}" }));
  });

  it("string vazia/só espaço normaliza para null (volta ao padrão do código)", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "A" }, actor);
    const r = await updateMensagemTemplate(A, { convocacaoTexto: "   " }, actor);
    expect(r.convocacaoTexto).toBeNull();
  });

  it("PATCH da empresa A não altera a linha da empresa B", async () => {
    await updateMensagemTemplate(B, { convocacaoTexto: "B original" }, actor);
    await updateMensagemTemplate(A, { convocacaoTexto: "A original" }, actor);
    expect(await getMensagemTemplate(B)).toMatchObject({ convocacaoTexto: "B original" });
  });

  it("rejeita variável não permitida no texto de convocação (422, nada gravado nem auditado)", async () => {
    await expect(updateMensagemTemplate(A, { convocacaoTexto: "Oi {foo}" }, actor)).rejects.toMatchObject({
      status: 422,
      code: "TEMPLATE_INVALIDO",
      fields: { convocacaoTexto: expect.stringContaining("foo") },
    });
    expect(await getMensagemTemplate(A)).toEqual(dto());
    expect(auditEntries()).toEqual([]);
  });

  it("rejeita variável não permitida na resposta SIM (422)", async () => {
    await expect(updateMensagemTemplate(A, { respostaSimTexto: "Oi {nome}" }, actor)).rejects.toMatchObject({
      status: 422,
      code: "TEMPLATE_INVALIDO",
      fields: { respostaSimTexto: expect.stringContaining("nome") },
    });
  });

  it("rejeita resposta SIM sem {link} (422 com o campo); null/vazio volta ao padrão e é aceito", async () => {
    await expect(updateMensagemTemplate(A, { respostaSimTexto: "Que bom que topou!" }, actor)).rejects.toMatchObject({
      status: 422,
      code: "TEMPLATE_INVALIDO",
      fields: { respostaSimTexto: "O texto precisa ter {link}: é por ele que o doador agenda." },
    });
    expect((await updateMensagemTemplate(A, { respostaSimTexto: "  " }, actor)).respostaSimTexto).toBeNull();
    expect((await updateMensagemTemplate(A, { respostaSimTexto: null }, actor)).respostaSimTexto).toBeNull();
  });

  it("registro legado com SIM sem {link} não trava o PATCH de outro campo (só o patch é validado)", async () => {
    store.rows.set(A, { empresaOperadoraId: A, ...dto({ respostaSimTexto: "Legado sem o endereço" }) });
    const r = await updateMensagemTemplate(A, { convocacaoTexto: "Oi {nome}" }, actor);
    expect(r).toEqual(dto({ convocacaoTexto: "Oi {nome}", respostaSimTexto: "Legado sem o endereço" }));
  });

  it("grava a resposta ao NÃO (mescla com os outros campos e audita o campo)", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "A" }, actor);
    const r = await updateMensagemTemplate(A, { respostaNaoTexto: "  Sem problema, entendemos.  " }, actor);
    expect(r).toEqual(dto({ convocacaoTexto: "A", respostaNaoTexto: "Sem problema, entendemos." }));
    expect(store.rows.get(A)).toMatchObject({ respostaNaoTexto: "Sem problema, entendemos." });
    expect(auditEntries().at(-1)).toMatchObject({ details: { fields: ["respostaNaoTexto"] } });
  });

  it("preâmbulo da resposta ao NÃO sem SIM/NÃO é aceito (a pergunta fixa vem do sistema); com URL é rejeitado (422, nada gravado)", async () => {
    expect((await updateMensagemTemplate(B, { respostaNaoTexto: "Tudo bem, obrigado!" }, actor)).respostaNaoTexto).toBe("Tudo bem, obrigado!");
    await expect(updateMensagemTemplate(A, { respostaNaoTexto: "Tudo bem! Veja https://x.org" }, actor)).rejects.toMatchObject({
      status: 422,
      code: "TEMPLATE_INVALIDO",
      fields: { respostaNaoTexto: expect.stringContaining("endereços") },
    });
    expect(store.rows.has(A)).toBe(false);
  });

  it("resposta ao NÃO vazia/só espaço grava null (volta ao padrão) sem tocar nos outros campos", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "A", respostaSimTexto: "Agende: {link}" }, actor);
    await updateMensagemTemplate(A, { respostaNaoTexto: "Obrigado por nos avisar." }, actor);
    for (const vazio of ["", "   ", " \n\t "]) {
      await updateMensagemTemplate(A, { respostaNaoTexto: "Obrigado por nos avisar." }, actor);
      const r = await updateMensagemTemplate(A, { respostaNaoTexto: vazio }, actor);
      expect(r, JSON.stringify(vazio)).toEqual(dto({ convocacaoTexto: "A", respostaSimTexto: "Agende: {link}" }));
      expect(store.rows.get(A)!.respostaNaoTexto, JSON.stringify(vazio)).toBeNull();
    }
    // null explícito também volta ao padrão
    await updateMensagemTemplate(A, { respostaNaoTexto: "Obrigado por nos avisar." }, actor);
    expect((await updateMensagemTemplate(A, { respostaNaoTexto: null }, actor)).respostaNaoTexto).toBeNull();
  });

  it("422 da resposta ao NÃO aponta SÓ esse campo e não grava nada dos outros campos do mesmo PATCH", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "Antigo" }, actor);
    const auditoriasAntes = auditEntries().length;
    const err = await updateMensagemTemplate(A, { convocacaoTexto: "Novo {nome}", respostaNaoTexto: "Tudo bem! www.x.org" }, actor).catch(
      (e) => e,
    );
    expect(err).toMatchObject({ status: 422, code: "TEMPLATE_INVALIDO" });
    expect(Object.keys(err.fields)).toEqual(["respostaNaoTexto"]);
    expect(await getMensagemTemplate(A)).toEqual(dto({ convocacaoTexto: "Antigo" }));
    expect(auditEntries()).toHaveLength(auditoriasAntes);
  });

  it("textos da resposta ao NÃO de empresas diferentes ficam isolados (gravação e leitura por empresa)", async () => {
    await updateMensagemTemplate(A, { respostaNaoTexto: "A: tudo bem, entendemos." }, actor);
    await updateMensagemTemplate(B, { respostaNaoTexto: "B: obrigado por nos avisar." }, actor);
    await updateMensagemTemplate(A, { respostaNaoTexto: "" }, actor);
    expect((await getMensagemTemplate(A)).respostaNaoTexto).toBeNull();
    expect((await getMensagemTemplate(B)).respostaNaoTexto).toBe("B: obrigado por nos avisar.");
  });

  it("rejeita texto maior que 1000 caracteres (422)", async () => {
    await expect(updateMensagemTemplate(A, { convocacaoTexto: "x".repeat(1001) }, actor)).rejects.toMatchObject({ status: 422 });
  });

  it("PATCH sem mudança real grava e audita com fields vazio", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "A" }, actor);
    await updateMensagemTemplate(A, { convocacaoTexto: "A" }, actor);
    expect(auditEntries().at(-1)).toMatchObject({ action: "UPDATE_MENSAGEM_TEMPLATE", details: { fields: [] } });
  });

  it("auditoria compara o valor normalizado: espaço a mais ou \"\" sobre null não contam como alteração", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "A" }, actor);
    await updateMensagemTemplate(A, { convocacaoTexto: "  A  ", respostaSimTexto: "", respostaNaoTexto: "   " }, actor);
    expect(auditEntries().at(-1)).toMatchObject({ details: { fields: [] } });
    await updateMensagemTemplate(A, { convocacaoTexto: " B ", respostaNaoTexto: "" }, actor);
    expect(auditEntries().at(-1)).toMatchObject({ details: { fields: ["convocacaoTexto"] } });
  });
});

describe("novos campos (SIM sem agenda, permanência mantida, bloqueio confirmado)", () => {
  it("grava os três, mescla com o resto e audita só os alterados", async () => {
    await updateMensagemTemplate(A, { respostaNaoTexto: "Tudo bem!" }, actor);
    const r = await updateMensagemTemplate(
      A,
      { respostaSimSemAgendaTexto: " Escolha outra agenda: {link} ", permanenciaMantidaTexto: "Que bom!", confirmaBloqueioTexto: "Entendido." },
      actor,
    );
    expect(r).toEqual(
      dto({
        respostaNaoTexto: "Tudo bem!",
        respostaSimSemAgendaTexto: "Escolha outra agenda: {link}",
        permanenciaMantidaTexto: "Que bom!",
        confirmaBloqueioTexto: "Entendido.",
      }),
    );
    expect(await getMensagemTemplate(A)).toEqual(r);
    expect(auditEntries().at(-1)).toMatchObject({
      details: { fields: ["respostaSimSemAgendaTexto", "permanenciaMantidaTexto", "confirmaBloqueioTexto"] },
    });
  });

  it("permanência mantida / bloqueio com palavra de comando ou URL: 422 apontando o campo, nada gravado", async () => {
    for (const [campo, texto, trecho] of [
      ["permanenciaMantidaTexto", "Responda SIM para continuar", "palavras de comando"],
      ["confirmaBloqueioTexto", "Pronto, mande PARAR de novo se quiser", "palavras de comando"],
      ["permanenciaMantidaTexto", "Veja https://x.org", "endereços"],
      ["confirmaBloqueioTexto", "www.x.org", "endereços"],
    ] as const) {
      const err = await updateMensagemTemplate(A, { [campo]: texto }, actor).catch((e) => e);
      expect(err, texto).toMatchObject({ status: 422, code: "TEMPLATE_INVALIDO", fields: { [campo]: expect.stringContaining(trecho) } });
    }
    expect(store.rows.has(A)).toBe(false);
  });

  it("SIM sem agenda com variável fora de {link}: 422", async () => {
    await expect(updateMensagemTemplate(A, { respostaSimSemAgendaTexto: "Oi {nome}, {link}" }, actor)).rejects.toMatchObject({
      status: 422,
      fields: { respostaSimSemAgendaTexto: expect.stringContaining("nome") },
    });
  });
});

describe("getMensagemModelo", () => {
  it("estático (sem banco): limite, os seis campos e os textos fixos de reformular", async () => {
    const { MENSAGEM_TEMPLATE_MAX, PREAMBULO_MAX } = await import("../domain/hemovidaMensagemTemplate.ts");
    const { TEMPLATE_CONVOCACAO } = await import("../domain/hemovidaConvocacao.ts");
    const texto = await import("../domain/convocacaoRespostaTexto.ts");
    const m = getMensagemModelo();
    expect(store.delegate.findUnique).not.toHaveBeenCalled();
    expect(m.max).toBe(MENSAGEM_TEMPLATE_MAX);
    expect(Object.keys(m.campos)).toEqual(Object.keys(dto()));
    expect(m.campos.convocacaoTexto).toEqual({
      vars: ["nome", "tipo", "hemocentro"],
      max: MENSAGEM_TEMPLATE_MAX,
      padrao: TEMPLATE_CONVOCACAO,
      sufixoFixo: null,
      nota: null,
    });
    // preâmbulos de sufixo fixo têm teto menor (o sufixo não pode cair no "Ler mais"); os demais usam o da coluna
    expect(Object.fromEntries(Object.entries(m.campos).map(([c, v]) => [c, v.max]))).toEqual({
      convocacaoTexto: MENSAGEM_TEMPLATE_MAX,
      respostaSimTexto: MENSAGEM_TEMPLATE_MAX,
      respostaSimSemAgendaTexto: MENSAGEM_TEMPLATE_MAX,
      respostaNaoTexto: PREAMBULO_MAX,
      permanenciaMantidaTexto: PREAMBULO_MAX,
      confirmaBloqueioTexto: PREAMBULO_MAX,
    });
    expect(m.campos.respostaSimTexto).toMatchObject({ vars: ["link"], padrao: texto.TEMPLATE_RESPOSTA_SIM_COM_LINK, sufixoFixo: null });
    expect(m.campos.respostaSimSemAgendaTexto).toMatchObject({
      vars: ["link"],
      padrao: texto.TEMPLATE_RESPOSTA_SIM_SEM_AGENDA_COM_LINK,
      sufixoFixo: null,
    });
    expect(m.campos.respostaSimTexto.nota).toMatch(/link/);
    // a nota diz a condição real: agenda DESTA convocação indisponível + página geral de agendamento configurada
    expect(m.campos.respostaSimSemAgendaTexto.nota).toMatch(/agenda desta convocação não está mais disponível/);
    expect(m.campos.respostaSimSemAgendaTexto.nota).toMatch(/página geral de agendamento/);
    expect(m.campos.respostaNaoTexto).toMatchObject({ vars: [], sufixoFixo: texto.SUFIXO_RESPOSTA_NAO_FIXO });
    expect(m.campos.permanenciaMantidaTexto).toMatchObject({ vars: [], sufixoFixo: texto.SUFIXO_PERMANENCIA_MANTIDA_FIXO });
    expect(m.campos.confirmaBloqueioTexto).toMatchObject({ vars: [], sufixoFixo: texto.SUFIXO_CONFIRMA_BLOQUEIO_FIXO });
    expect(m.fixos).toEqual({ REFORMULE: texto.textoResposta("REFORMULE"), REFORMULE_PERMANENCIA: texto.textoResposta("REFORMULE_PERMANENCIA") });
  });

  it("consistência com o envio real: padrao + quebra de linha + sufixoFixo == texto enviado sem personalização", async () => {
    const { textoResposta } = await import("../domain/convocacaoRespostaTexto.ts");
    const { campos } = getMensagemModelo();
    const TIPO_DO_CAMPO = { respostaNaoTexto: "RESPOSTA_NAO", permanenciaMantidaTexto: "PERMANENCIA_MANTIDA", confirmaBloqueioTexto: "CONFIRMA_BLOQUEIO" } as const;
    const comSufixo = (Object.keys(campos) as (keyof typeof campos)[]).filter((c) => campos[c].sufixoFixo !== null);
    expect(comSufixo).toEqual(Object.keys(TIPO_DO_CAMPO));
    for (const c of comSufixo) {
      const tipo = TIPO_DO_CAMPO[c as keyof typeof TIPO_DO_CAMPO];
      expect(`${campos[c].padrao}\n${campos[c].sufixoFixo}`, c).toBe(textoResposta(tipo));
    }
  });

  it("devolve cópias: mexer no retorno não altera o próximo", () => {
    const m = getMensagemModelo();
    m.campos.convocacaoTexto.vars.push("x");
    expect(getMensagemModelo().campos.convocacaoTexto.vars).toEqual(["nome", "tipo", "hemocentro"]);
  });
});
