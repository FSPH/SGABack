/**
 * Integração em memória do fluxo de textos de WhatsApp (service REAL hemovidaMensagemTemplate + domain REAL de validação).
 * Só o delegate Prisma `hemovidaMensagemTemplate` (upsert por empresa) e `captacaoAuditLog.createMany` são fakes com estado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

type Row = { empresaOperadoraId: number; convocacaoTexto: string | null; respostaSimTexto: string | null; respostaNaoTexto: string | null };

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

const { getMensagemTemplate, updateMensagemTemplate } = await import("./hemovidaMensagemTemplate.ts");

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
  it("sem linha: devolve os três campos null", async () => {
    expect(await getMensagemTemplate(A)).toEqual({ convocacaoTexto: null, respostaSimTexto: null, respostaNaoTexto: null });
  });

  it("com linha existente: devolve os textos gravados", async () => {
    store.rows.set(A, { empresaOperadoraId: A, convocacaoTexto: "Oi {nome}", respostaSimTexto: null, respostaNaoTexto: "Tudo bem!" });
    expect(await getMensagemTemplate(A)).toEqual({ convocacaoTexto: "Oi {nome}", respostaSimTexto: null, respostaNaoTexto: "Tudo bem!" });
  });
});

describe("updateMensagemTemplate", () => {
  it("cria a linha (upsert) no 1º PATCH e audita os campos alterados", async () => {
    const r = await updateMensagemTemplate(A, { convocacaoTexto: "Fala {nome}, falta {tipo} no {hemocentro}!" }, actor);
    expect(r).toEqual({ convocacaoTexto: "Fala {nome}, falta {tipo} no {hemocentro}!", respostaSimTexto: null, respostaNaoTexto: null });
    expect(store.rows.get(A)).toMatchObject({ convocacaoTexto: "Fala {nome}, falta {tipo} no {hemocentro}!" });
    expect(auditEntries()).toEqual([
      expect.objectContaining({ action: "UPDATE_MENSAGEM_TEMPLATE", details: { fields: ["convocacaoTexto"] } }),
    ]);
  });

  it("PATCH parcial mescla com o que já existe (não apaga o outro campo)", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "A" }, actor);
    await updateMensagemTemplate(A, { respostaSimTexto: "Agende aqui: {link}" }, actor);
    expect(await getMensagemTemplate(A)).toEqual({ convocacaoTexto: "A", respostaSimTexto: "Agende aqui: {link}", respostaNaoTexto: null });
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
    expect(await getMensagemTemplate(A)).toEqual({ convocacaoTexto: null, respostaSimTexto: null, respostaNaoTexto: null });
    expect(auditEntries()).toEqual([]);
  });

  it("rejeita variável não permitida na resposta SIM (422)", async () => {
    await expect(updateMensagemTemplate(A, { respostaSimTexto: "Oi {nome}" }, actor)).rejects.toMatchObject({
      status: 422,
      code: "TEMPLATE_INVALIDO",
      fields: { respostaSimTexto: expect.stringContaining("nome") },
    });
  });

  it("grava a resposta ao NÃO (mescla com os outros campos e audita o campo)", async () => {
    await updateMensagemTemplate(A, { convocacaoTexto: "A" }, actor);
    const r = await updateMensagemTemplate(A, { respostaNaoTexto: "  Sem problema, entendemos.  " }, actor);
    expect(r).toEqual({ convocacaoTexto: "A", respostaSimTexto: null, respostaNaoTexto: "Sem problema, entendemos." });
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
      expect(r, JSON.stringify(vazio)).toEqual({ convocacaoTexto: "A", respostaSimTexto: "Agende: {link}", respostaNaoTexto: null });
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
    expect(await getMensagemTemplate(A)).toEqual({ convocacaoTexto: "Antigo", respostaSimTexto: null, respostaNaoTexto: null });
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
