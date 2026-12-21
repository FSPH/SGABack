import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";

const prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const m = vi.hoisted(() => ({
  model: { get: vi.fn(), save: vi.fn() },
  audit: vi.fn(),
  agendas: { verificar: vi.fn(), exigir: vi.fn(), listar: vi.fn() },
}));
vi.mock("../infra/CaptacaoConvocacaoAutomatica.ts", () => ({ CaptacaoConvocacaoAutomaticaModel: m.model }));
vi.mock("../infra/hemovida/agendaConvocacaoPrisma.ts", () => ({ agendaConvocavel: m.agendas }));
vi.mock("./captacaoAudit.ts", () => ({ audit: m.audit }));

const svc = await import("./captacaoConvocacaoAutomaticaAdmin.ts");
const { agendaIndisponivel } = await import("./convocacaoAgenda.ts");
const { setWhatsAppTransport } = await import("../../../platform/whatsapp/whatsapp.ts");

/** Empresa padrão do contexto de tenant dos testes (src/test/tenantSetup.ts). */
const EMPRESA = 1;
const actor = { userId: 7, now: new Date("2026-12-18T12:00:00Z") };
const padrao = { enabled: false, dddPrioritario: "79", agendaId: null, updatedAt: null };
const agenda = (id: number, over: Record<string, unknown> = {}) => ({
  id, slug: `agenda-${id}`, name: `Agenda ${id}`, status: "ACTIVE", timezone: null, unidade: "Centro", campanha: null, ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  m.model.get.mockResolvedValue(padrao);
  m.agendas.verificar.mockImplementation(async (_e: number, id: number) => ({ agenda: agenda(id), motivo: null }));
  m.agendas.exigir.mockImplementation(async (_e: number, id: number) => agenda(id));
  m.agendas.listar.mockResolvedValue([agenda(4), agenda(5)]);
  setWhatsAppTransport({ send: vi.fn() });
});
afterEach(() => setWhatsAppTransport(undefined));

describe("getConvocacaoAuto", () => {
  it("sem linha: desligada, DDD 79, sem agenda (bloqueio AGENDA_AUSENTE), agendas elegíveis e se a Evolution está configurada", async () => {
    expect(await svc.getConvocacaoAuto()).toEqual({
      ...padrao,
      agenda: null,
      bloqueio: "AGENDA_AUSENTE",
      agendasElegiveis: [{ id: 4, name: "Agenda 4" }, { id: 5, name: "Agenda 5" }],
      whatsappConfigured: true,
    });
    expect(m.agendas.listar).toHaveBeenCalledWith(EMPRESA);
    setWhatsAppTransport(null);
    expect((await svc.getConvocacaoAuto()).whatsappConfigured).toBe(false);
  });

  it("com agenda convocável: agenda {id,name,slug,status} e sem bloqueio", async () => {
    m.model.get.mockResolvedValue({ ...padrao, enabled: true, agendaId: 4 });
    const r = await svc.getConvocacaoAuto();
    expect(r).toMatchObject({ agendaId: 4, agenda: { id: 4, name: "Agenda 4", slug: "agenda-4", status: "ACTIVE" }, bloqueio: null });
    expect(m.agendas.verificar).toHaveBeenCalledWith(EMPRESA, 4);
  });

  it("agenda salva que deixou de ser convocável: bloqueio AGENDA_INDISPONIVEL (a agenda continua informada)", async () => {
    m.model.get.mockResolvedValue({ ...padrao, enabled: true, agendaId: 4 });
    m.agendas.verificar.mockResolvedValue({ agenda: agenda(4, { status: "INACTIVE" }), motivo: "INATIVA" });
    expect(await svc.getConvocacaoAuto()).toMatchObject({ agenda: { id: 4, status: "INACTIVE" }, bloqueio: "AGENDA_INDISPONIVEL" });
  });

  it("agenda salva que não existe mais na empresa: agenda null e AGENDA_INDISPONIVEL", async () => {
    m.model.get.mockResolvedValue({ ...padrao, enabled: true, agendaId: 4 });
    m.agendas.verificar.mockResolvedValue({ agenda: null, motivo: "NAO_ENCONTRADA" });
    expect(await svc.getConvocacaoAuto()).toMatchObject({ agenda: null, bloqueio: "AGENDA_INDISPONIVEL" });
  });
});

describe("estadoConvocacaoAuto (job)", () => {
  it("desligada: sem bloqueio e sem consultar a agenda", async () => {
    expect(await svc.estadoConvocacaoAuto()).toEqual({ enabled: false, agendaId: null, bloqueio: null });
    expect(m.agendas.verificar).not.toHaveBeenCalled();
  });
  it("ligada: agenda + bloqueio pela mesma regra", async () => {
    m.model.get.mockResolvedValue({ ...padrao, enabled: true, agendaId: 4 });
    expect(await svc.estadoConvocacaoAuto()).toEqual({ enabled: true, agendaId: 4, bloqueio: null });
    m.agendas.verificar.mockResolvedValue({ agenda: null, motivo: "FORA_DA_JANELA" });
    expect((await svc.estadoConvocacaoAuto()).bloqueio).toBe("AGENDA_INDISPONIVEL");
    m.model.get.mockResolvedValue({ ...padrao, enabled: true, agendaId: null });
    expect((await svc.estadoConvocacaoAuto()).bloqueio).toBe("AGENDA_AUSENTE");
  });
});

describe("updateConvocacaoAuto", () => {
  it("valida (400 com fields), sem gravar nem auditar", async () => {
    await expect(svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "7", agendaId: 4 }, actor)).rejects.toMatchObject({ status: 400, fields: { dddPrioritario: expect.any(String) } });
    await expect(svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "79", x: 1 }, actor)).rejects.toMatchObject({ status: 400 });
    await expect(svc.updateConvocacaoAuto({ enabled: "1", dddPrioritario: "79" }, actor)).rejects.toMatchObject({ status: 400 });
    expect(m.model.save).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it("ligar sem agenda (nem na entrada nem salva) => 400 em agendaId; null junto com enabled=true também", async () => {
    await expect(svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "79" }, actor)).rejects.toMatchObject({ status: 400, fields: { agendaId: expect.any(String) } });
    await expect(svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "79", agendaId: null }, actor)).rejects.toMatchObject({ status: 400, fields: { agendaId: expect.any(String) } });
    expect(m.model.save).not.toHaveBeenCalled();
  });

  it("ligar com agenda salva (agendaId ausente) mantém a salva, revalidando-a", async () => {
    m.model.get.mockResolvedValue({ ...padrao, agendaId: 4, updatedAt: "x" });
    await svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "79" }, actor);
    expect(m.agendas.exigir).toHaveBeenCalledWith(EMPRESA, 4);
    expect(m.model.save).toHaveBeenCalledWith({ enabled: true, dddPrioritario: "79", agendaId: 4 }, 7, actor.now, expect.anything());
    expect(m.audit).toHaveBeenCalledWith("UPDATE_CONVOCACAO_AUTOMATICA", 7, actor.now, [{ details: { fields: ["enabled"] } }], expect.anything());
  });

  it.each(["NAO_ENCONTRADA", "INATIVA", "CAMPANHA_FECHADA", "FORA_DA_JANELA"] as const)(
    "agenda %s => 422 AGENDA_INDISPONIVEL (mesmo erro do disparo manual), nada gravado",
    async (motivo) => {
      m.agendas.exigir.mockRejectedValue(agendaIndisponivel(motivo));
      await expect(svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "79", agendaId: 9 }, actor)).rejects.toMatchObject({
        status: 422,
        code: "AGENDA_INDISPONIVEL",
        fields: { agendaId: expect.any(String) },
        extra: { motivo },
      });
      expect(m.agendas.exigir).toHaveBeenCalledWith(EMPRESA, 9);
      expect(m.model.save).not.toHaveBeenCalled();
    },
  );

  it("desligada: trocar a agenda valida a nova; manter a salva (ausente) não revalida; null remove", async () => {
    m.model.get.mockResolvedValue({ ...padrao, agendaId: 4, updatedAt: "x" });
    await svc.updateConvocacaoAuto({ enabled: false, dddPrioritario: "11" }, actor);
    expect(m.agendas.exigir).not.toHaveBeenCalled();
    expect(m.model.save).toHaveBeenLastCalledWith({ enabled: false, dddPrioritario: "11", agendaId: 4 }, 7, actor.now, expect.anything());

    await svc.updateConvocacaoAuto({ enabled: false, dddPrioritario: "79", agendaId: 5 }, actor);
    expect(m.agendas.exigir).toHaveBeenCalledWith(EMPRESA, 5);

    await svc.updateConvocacaoAuto({ enabled: false, dddPrioritario: "79", agendaId: null }, actor);
    expect(m.model.save).toHaveBeenLastCalledWith({ enabled: false, dddPrioritario: "79", agendaId: null }, 7, actor.now, expect.anything());
    expect(m.audit).toHaveBeenLastCalledWith("UPDATE_CONVOCACAO_AUTOMATICA", 7, actor.now, [{ details: { fields: ["agendaId"] } }], expect.anything());
  });

  it("grava e audita só os NOMES dos campos alterados (nunca valores), agendaId incluído", async () => {
    const depois = { enabled: true, dddPrioritario: "79", agendaId: 4, updatedAt: "2026-12-18T12:00:00.000Z" };
    m.model.get.mockResolvedValueOnce(padrao).mockResolvedValueOnce(depois);
    const r = await svc.updateConvocacaoAuto({ enabled: true, dddPrioritario: "79", agendaId: 4 }, actor);
    expect(m.model.save).toHaveBeenCalledWith({ enabled: true, dddPrioritario: "79", agendaId: 4 }, 7, actor.now, expect.anything());
    expect(m.audit).toHaveBeenCalledWith("UPDATE_CONVOCACAO_AUTOMATICA", 7, actor.now, [{ details: { fields: ["enabled", "agendaId"] } }], expect.anything());
    expect(r).toMatchObject({ ...depois, bloqueio: null, whatsappConfigured: true });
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
