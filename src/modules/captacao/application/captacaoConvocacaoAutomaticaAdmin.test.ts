import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const m = vi.hoisted(() => ({ model: { get: vi.fn(), save: vi.fn() }, audit: vi.fn() }));
vi.mock("../infra/CaptacaoConvocacaoAutomatica.ts", () => ({ CaptacaoConvocacaoAutomaticaModel: m.model }));
vi.mock("./captacaoAudit.ts", () => ({ audit: m.audit }));

const svc = await import("./captacaoConvocacaoAutomaticaAdmin.ts");
const { setWhatsAppTransport } = await import("../../../platform/whatsapp/whatsapp.ts");

const actor = { userId: 7, now: new Date("2026-12-18T12:00:00Z") };
const padrao = { enabled: false, dddPrioritario: "79", updatedAt: null };

beforeEach(() => {
  vi.resetAllMocks();
  m.model.get.mockResolvedValue(padrao);
  setWhatsAppTransport({ send: vi.fn() });
});
afterEach(() => setWhatsAppTransport(undefined));

describe("getConvocacaoAuto", () => {
  it("sem linha: desligada, DDD 79, e diz se a Evolution está configurada", async () => {
    expect(await svc.getConvocacaoAuto()).toEqual({ ...padrao, whatsappConfigured: true });
    setWhatsAppTransport(null);
    expect((await svc.getConvocacaoAuto()).whatsappConfigured).toBe(false);
  });
});

describe("updateConvocacaoAuto", () => {
  it("valida (400 com fields), sem gravar nem auditar", async () => {
    await expect(svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "7" }, actor)).rejects.toMatchObject({ status: 400, fields: { dddPrioritario: expect.any(String) } });
    await expect(svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "79", x: 1 }, actor)).rejects.toMatchObject({ status: 400 });
    await expect(svc.updateConvocacaoAuto({ enabled: "1", dddPrioritario: "79" }, actor)).rejects.toMatchObject({ status: 400 });
    expect(m.model.save).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it("grava e audita só os NOMES dos campos alterados (nunca valores)", async () => {
    const depois = { enabled: true, dddPrioritario: "79", updatedAt: "2026-12-18T12:00:00.000Z" };
    m.model.get.mockResolvedValueOnce(padrao).mockResolvedValueOnce(depois);
    const r = await svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "79" }, actor);
    expect(m.model.save).toHaveBeenCalledWith({ enabled: true, dddPrioritario: "79" }, 7, actor.now, expect.anything());
    expect(m.audit).toHaveBeenCalledWith("UPDATE_CONVOCACAO_AUTOMATICA", 7, actor.now, [{ details: { fields: ["enabled"] } }], expect.anything());
    expect(r).toEqual({ ...depois, whatsappConfigured: true });
  });

  it("sem alteração: não grava nem audita; ligar não dispara envio algum (só config)", async () => {
    await svc.updateConvocacaoAuto({ enabled: false, dddPrioritario: "79" }, actor);
    expect(m.model.save).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it("DDD vazio (sem prioridade) é aceito", async () => {
    await svc.updateConvocacaoAuto({ enabled: false, dddPrioritario: "" }, actor);
    expect(m.audit).toHaveBeenCalledWith("UPDATE_CONVOCACAO_AUTOMATICA", 7, actor.now, [{ details: { fields: ["dddPrioritario"] } }], expect.anything());
  });
});
