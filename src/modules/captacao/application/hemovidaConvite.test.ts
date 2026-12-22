import { describe, expect, it, vi } from "vitest";
import { CaptacaoError } from "./captacaoErrors.ts";
import { createEnviarConvite, type EnviarConviteDeps } from "./hemovidaDonors.ts";

function setup(over: Partial<EnviarConviteDeps> = {}) {
  const send = vi.fn(async () => undefined);
  const marcarContatado = vi.fn(async () => undefined);
  const deps: EnviarConviteDeps = {
    prefill: vi.fn(async () => ({ nome: "ANA SOUZA", telefone: "5579999990000", dataNascimento: "1990-01-01" })),
    transport: () => ({ send }),
    hasher: { configurado: () => true, calcularChave: () => null, chavesBusca: () => ["k:5579999990000"] },
    bloqueios: { bloqueadas: vi.fn(async () => new Set<string>()) },
    marcarContatado,
    ...over,
  };
  return { deps, send, marcarContatado, enviar: createEnviarConvite(deps) };
}

async function erro(p: Promise<unknown>): Promise<CaptacaoError> {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(CaptacaoError);
  return e as CaptacaoError;
}

describe("createEnviarConvite", () => {
  it("envia pelo telefone do ESPELHO (nunca um telefone vindo de fora) e marca contatado só depois do envio", async () => {
    const { enviar, send, marcarContatado } = setup();
    await enviar(5, "123", "Olá, Ana!");
    expect(send).toHaveBeenCalledWith({ to: "5579999990000", text: "Olá, Ana!" });
    expect(marcarContatado).toHaveBeenCalledWith("123", 5);
  });

  it("WhatsApp desligado => 503 WHATSAPP_DISABLED, nada lido nem gravado", async () => {
    const { deps, enviar } = setup({ transport: () => null });
    const e = await erro(enviar(5, "123", "oi"));
    expect([e.status, e.code]).toEqual([503, "WHATSAPP_DISABLED"]);
    expect(deps.prefill).not.toHaveBeenCalled();
  });

  it("doador fora do espelho => 404", async () => {
    const { enviar } = setup({ prefill: vi.fn(async () => null) });
    const e = await erro(enviar(5, "999", "oi"));
    expect(e.status).toBe(404);
  });

  it("doador sem telefone => 422 SEM_WHATSAPP", async () => {
    const { enviar, send } = setup({ prefill: vi.fn(async () => ({ nome: "X", telefone: "", dataNascimento: null })) });
    const e = await erro(enviar(5, "123", "oi"));
    expect([e.status, e.code]).toEqual([422, "SEM_WHATSAPP"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("contato bloqueado (pediu para parar na convocação) => 409 CONTATO_BLOQUEADO, nada enviado", async () => {
    const { enviar, send, marcarContatado } = setup({
      bloqueios: { bloqueadas: vi.fn(async () => new Set(["k:5579999990000"])) },
    });
    const e = await erro(enviar(5, "123", "oi"));
    expect([e.status, e.code]).toEqual([409, "CONTATO_BLOQUEADO"]);
    expect(send).not.toHaveBeenCalled();
    expect(marcarContatado).not.toHaveBeenCalled();
  });

  it("hasher não configurado (HEMOVIDA_CONTATO_HMAC_KEY ausente): segue sem checar bloqueio (nunca impede envio por config faltando)", async () => {
    const bloqueadas = vi.fn(async () => new Set<string>());
    const { enviar, send } = setup({
      hasher: { configurado: () => false, calcularChave: () => null, chavesBusca: () => { throw new Error("não deveria calcular chave"); } },
      bloqueios: { bloqueadas },
    });
    await enviar(5, "123", "oi");
    expect(bloqueadas).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalled();
  });
});
