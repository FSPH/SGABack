import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptacaoError } from "../../application/captacaoErrors.ts";
import type { ConvocarInput, ConvocarResult } from "../../application/hemovidaConvocacao.ts";
import type { EstoqueCriticoEvent } from "../../domain/estoqueAlerta.ts";
import { ConvocacaoEstoqueNotifier, type ConvocacaoAutoDeps } from "./estoqueAlertaConvocacao.ts";

const ev = (tipo: string, evento: EstoqueCriticoEvent["evento"] = "estoque.critico"): EstoqueCriticoEvent => ({
  tipoSanguineo: tipo, situacao: "CRITICO", situacaoAnterior: null, quantidade: 3, minimo: 10, ideal: 30, detectadoEm: new Date("2026-12-18T12:00:00Z"), evento,
});
const ok = (id = 1): ConvocarResult => ({ id, totalDestinatarios: 5, ignorados: 0, ignoradosPorMotivo: {} });

function setup(convocar: (i: ConvocarInput) => Promise<ConvocarResult>, ativo = true) {
  const noTenant = vi.fn();
  const notifier = new ConvocacaoEstoqueNotifier({ empresaId: 7, convocar, noTenant: ((id: number, fn: () => Promise<unknown>) => { noTenant(id); return fn(); }) as ConvocacaoAutoDeps["noTenant"], ativo: () => ativo });
  return { noTenant, notifier };
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("ConvocacaoEstoqueNotifier", () => {
  it("desligado: não convoca nada", async () => {
    const convocar = vi.fn(async () => ok());
    await setup(convocar, false).notifier.notificar([ev("O-")]);
    expect(convocar).not.toHaveBeenCalled();
  });

  it("ligado: convoca em modo TODOS, na empresa e no tenant da gestora, um por tipo crítico; ignora normalização e tipo inválido", async () => {
    const convocar = vi.fn(async (i: ConvocarInput) => ok(i.tipoSanguineo === "O-" ? 1 : 2));
    const { notifier, noTenant } = setup(convocar);
    await notifier.notificar([ev("O-"), ev("A+", "estoque.normalizado"), ev("XX"), ev("B+", "estoque.emergencia")]);
    expect(convocar.mock.calls.map(([i]) => i)).toEqual([
      { empresaId: 7, userId: null, tipoSanguineo: "O-", modo: "TODOS" },
      { empresaId: 7, userId: null, tipoSanguineo: "B+", modo: "TODOS" },
    ]);
    expect(noTenant).toHaveBeenCalledTimes(2);
    expect(noTenant.mock.calls[0][0]).toBe(7);
  });

  it.each(["SEM_DESTINATARIOS", "ESTOQUE_NAO_CRITICO", "DEMO_MODE"])("%s é normal: não lança nem registra erro", async (code) => {
    const convocar = vi.fn(async () => { throw new CaptacaoError(422, code, "x"); });
    await expect(setup(convocar).notifier.notificar([ev("O-")])).resolves.toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("falha de um tipo não derruba os demais, nunca lança e o log não traz PII", async () => {
    const convocar = vi.fn(async (i: ConvocarInput) => {
      if (i.tipoSanguineo === "O-") throw Object.assign(new Error("falha com telefone 5579999999999 e nome Maria"), { code: "ECONNRESET" });
      return ok();
    });
    await expect(setup(convocar).notifier.notificar([ev("O-"), ev("A+")])).resolves.toBeUndefined();
    expect(convocar).toHaveBeenCalledTimes(2);
    const logado = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logado).not.toContain("5579999999999");
    expect(logado).not.toContain("Maria");
  });
});
