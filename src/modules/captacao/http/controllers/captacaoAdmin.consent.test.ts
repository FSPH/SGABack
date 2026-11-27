import { describe, it, expect, vi, beforeEach } from "vitest";

const updateConsentConfig = vi.fn();
vi.mock("../../application/captacaoConsentGlobal.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../application/captacaoConsentGlobal.ts")>()),
  updateConsentConfig,
}));

const { CaptacaoAdminController } = await import("./captacaoAdmin.ts");

/** Contexto mínimo do Hono: usuário do barramento, corpo JSON e c.json. */
function ctx(user: unknown) {
  return {
    get: (k: string) => (k === "user" ? user : undefined),
    req: { json: async () => ({ ifVersion: null }) },
    json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
  } as any;
}

beforeEach(() => updateConsentConfig.mockReset().mockResolvedValue({ consentVersion: "G-1" }));

describe("PUT consent-config: fail-closed na trilha de auditoria", () => {
  it.each([undefined, null, {}, { id: 0 }, { id: -1 }, { id: "" }, { id: "abc" }])(
    "operador não identificável (%j) => 403 OPERATOR_NOT_IDENTIFIED e nada é gravado",
    async (user) => {
      const res = await CaptacaoAdminController.updateConsentConfig(ctx(user));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "OPERATOR_NOT_IDENTIFIED" });
      expect(updateConsentConfig).not.toHaveBeenCalled();
    },
  );

  it("operador identificado: delega com o userId real", async () => {
    const res = await CaptacaoAdminController.updateConsentConfig(ctx({ id: 12 }));
    expect(res.status).toBe(200);
    expect(updateConsentConfig).toHaveBeenCalledWith({ ifVersion: null }, expect.objectContaining({ userId: 12 }));
  });
});
