import { describe, it, expect, vi, beforeEach } from "vitest";
import { MENSAGEM_TEMPLATE_MAX } from "../../domain/hemovidaMensagemTemplate.ts";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";

const getMensagemTemplate = vi.fn();
const updateMensagemTemplate = vi.fn();
const getMensagemModelo = vi.fn();
vi.mock("../../application/hemovidaMensagemTemplate.ts", () => ({ getMensagemModelo, getMensagemTemplate, updateMensagemTemplate }));

/** DTO com os seis campos: os não informados ficam null. */
const dto = (campos: Record<string, string | null> = {}) => ({
  convocacaoTexto: null,
  respostaSimTexto: null,
  respostaSimSemAgendaTexto: null,
  respostaNaoTexto: null,
  permanenciaMantidaTexto: null,
  confirmaBloqueioTexto: null,
  ...campos,
});
const CAMPOS = Object.keys(dto());

const { HemovidaController } = await import("./hemovidaController.ts");

const EMPRESA_ID = 7;
const USER_ID = 42;

function withAuth(empresaId: number) {
  return async (c: Parameters<typeof HemovidaController.patchMensagemTemplate>[0], next: () => Promise<void>) => {
    c.set("auth", { empresaId } as unknown as AuthContext);
    c.set("user", { id: USER_ID });
    await next();
  };
}

function makeApp(empresaId = EMPRESA_ID) {
  const a = new Hono();
  a.use("/mensagens", withAuth(empresaId));
  a.get("/mensagens", HemovidaController.getMensagemTemplate);
  a.get("/mensagens/modelo", HemovidaController.getMensagemModelo);
  a.patch("/mensagens", HemovidaController.patchMensagemTemplate);
  return a;
}

const patch = (body: unknown, empresaId = EMPRESA_ID) =>
  makeApp(empresaId).request("/mensagens", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

beforeEach(() => {
  getMensagemTemplate.mockReset().mockResolvedValue(dto());
  updateMensagemTemplate.mockReset();
});

describe("HemovidaController mensagens", () => {
  it("GET devolve os textos DA EMPRESA do token", async () => {
    getMensagemTemplate.mockResolvedValue(dto({ convocacaoTexto: "Oi {nome}", respostaNaoTexto: "Tudo bem!" }));
    const res = await makeApp().request("/mensagens");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(dto({ convocacaoTexto: "Oi {nome}", respostaNaoTexto: "Tudo bem!" }));
    expect(getMensagemTemplate).toHaveBeenCalledWith(EMPRESA_ID);
  });

  it("PATCH chama o caso de uso com empresa, patch e actor (userId/now)", async () => {
    updateMensagemTemplate.mockResolvedValue(dto({ convocacaoTexto: "novo" }));
    const res = await patch({ convocacaoTexto: "novo" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(dto({ convocacaoTexto: "novo" }));
    expect(updateMensagemTemplate).toHaveBeenCalledWith(EMPRESA_ID, { convocacaoTexto: "novo" }, { userId: USER_ID, now: expect.any(Date) });
  });

  it("PATCH com corpo vazio => 400 (ao menos um campo)", async () => {
    const res = await patch({});
    expect(res.status).toBe(400);
    expect(updateMensagemTemplate).not.toHaveBeenCalled();
  });

  it("PATCH com campo desconhecido => 400 (strict)", async () => {
    const res = await patch({ foo: "bar" });
    expect(res.status).toBe(400);
  });

  it("PATCH propaga erro 422 do caso de uso (template inválido)", async () => {
    const { CaptacaoError } = await import("../../application/captacaoErrors.ts");
    updateMensagemTemplate.mockRejectedValue(new CaptacaoError(422, "TEMPLATE_INVALIDO", "Variável não permitida", { convocacaoTexto: "Variável não permitida" }));
    const res = await patch({ convocacaoTexto: "Oi {foo}" });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "TEMPLATE_INVALIDO" });
  });

  it("PATCH aceita null (volta ao padrão)", async () => {
    updateMensagemTemplate.mockResolvedValue(dto());
    const res = await patch({ convocacaoTexto: null });
    expect(res.status).toBe(200);
    expect(updateMensagemTemplate).toHaveBeenCalledWith(EMPRESA_ID, { convocacaoTexto: null }, expect.anything());
  });

  it("PATCH aceita respostaNaoTexto e repassa ao caso de uso", async () => {
    const texto = "Obrigado por nos avisar.";
    updateMensagemTemplate.mockResolvedValue(dto({ respostaNaoTexto: texto }));
    const res = await patch({ respostaNaoTexto: texto });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(dto({ respostaNaoTexto: texto }));
    expect(updateMensagemTemplate).toHaveBeenCalledWith(EMPRESA_ID, { respostaNaoTexto: texto }, expect.anything());
  });

  it("PATCH com respostaNaoTexto acima do limite ou de tipo errado => 400 (zod), sem chamar o caso de uso", async () => {
    expect((await patch({ respostaNaoTexto: "a".repeat(MENSAGEM_TEMPLATE_MAX + 1) })).status).toBe(400);
    expect((await patch({ respostaNaoTexto: 123 })).status).toBe(400);
    expect(updateMensagemTemplate).not.toHaveBeenCalled();
  });

  it("PATCH com respostaNaoTexto rejeitado pelo domínio => 422 com o campo", async () => {
    const { CaptacaoError } = await import("../../application/captacaoErrors.ts");
    const msg = "Não use endereços (http://, www., mailto:, tel:) neste texto";
    updateMensagemTemplate.mockRejectedValue(new CaptacaoError(422, "TEMPLATE_INVALIDO", msg, { respostaNaoTexto: msg }));
    const res = await patch({ respostaNaoTexto: "Tudo bem! https://x.org" });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "TEMPLATE_INVALIDO" });
  });

  it("PATCH aceita os três campos novos e repassa ao caso de uso", async () => {
    const novos = { respostaSimSemAgendaTexto: "Outra agenda: {link}", permanenciaMantidaTexto: "Que bom!", confirmaBloqueioTexto: null };
    updateMensagemTemplate.mockResolvedValue(dto(novos));
    const res = await patch(novos);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(dto(novos));
    expect(updateMensagemTemplate).toHaveBeenCalledWith(EMPRESA_ID, novos, expect.anything());
  });

  it.each(CAMPOS)("PATCH com %s acima do limite ou de tipo errado => 400 (zod)", async (campo) => {
    expect((await patch({ [campo]: "a".repeat(MENSAGEM_TEMPLATE_MAX + 1) })).status).toBe(400);
    expect((await patch({ [campo]: 123 })).status).toBe(400);
    expect(updateMensagemTemplate).not.toHaveBeenCalled();
  });

  it("GET /mensagens/modelo devolve o modelo estático (sem empresa)", async () => {
    const modelo = { max: MENSAGEM_TEMPLATE_MAX, campos: {}, fixos: { REFORMULE: "r" } };
    getMensagemModelo.mockReturnValue(modelo);
    const res = await makeApp().request("/mensagens/modelo");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(modelo);
    expect(getMensagemModelo).toHaveBeenCalledWith();
    expect(getMensagemTemplate).not.toHaveBeenCalled();
  });
});
