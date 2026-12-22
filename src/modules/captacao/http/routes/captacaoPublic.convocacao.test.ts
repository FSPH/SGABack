import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import type { RegistroEspelho } from "../../domain/hemovidaDoador.ts";

// GET /e/:empresa/convocacao/:token (link da convocação por WhatsApp): agenda + prefill do doador lido do espelho.
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
const espelho = vi.hoisted(() => ({ listar: vi.fn() }));
vi.mock("../../infra/hemovida/HemovidaDoadorEspelhoRepository.ts", () => ({
  hemovidaDoadorEspelhoRepository: { listar: espelho.listar, contar: vi.fn(), substituirTudo: vi.fn() },
  buscarCandidatosPorNascimento: vi.fn(async () => []),
}));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { generateToken, hashToken } = await import("../../infra/captacaoToken.ts");

const MOUNT = "/api/public/captacao";
const TOKEN = generateToken();
let ipSeq = 0;

function get(path: string, ip = `10.9.0.${++ipSeq}`) {
  const a = new Hono();
  a.route(MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a.request(`${MOUNT}${path}`, { headers: { "x-forwarded-for": ip } });
}

const doador = (over: Partial<RegistroEspelho> = {}): RegistroEspelho =>
  ({
    registro: "R1", nome: "ANA SOUZA", dtNasc: "1990-12-21", tipoSanguineo: "O+", doacoes: 3, doacoes365: 1, ultimaDoacao: null,
    proximaDoacao: null, telefoneOriginal: "79999887766", telefoneNumero: "79999887766", telefoneFormatado: "(79) 99988-7766",
    telefoneStatus: "ok", telefoneMotivo: "", whatsapp: "5579999887766", ddd: "79", busca: "ana souza", ...over,
  }) as RegistroEspelho;

beforeEach(() => {
  prismaMock = createPrismaMock();
  prismaMock.hemovidaAjusteTelefone = { findMany: vi.fn(async () => []) };
  prismaMock.hemovidaConvocacaoConversa.findFirst.mockResolvedValue({ registro: "R1", convocacao: { agenda: { slug: "doacao-centro" } } });
  espelho.listar.mockReset().mockResolvedValue([doador()]);
  resetPublicRateLimits();
  process.env.TRUST_PROXY_HOPS = "1";
});

describe("GET /e/:empresa/convocacao/:token", () => {
  it("200: agenda + prefill (nome, telefone, nascimento), sem CPF/e-mail; busca pelo HASH na empresa do caminho e só link válido", async () => {
    const res = await get(`/e/padrao/convocacao/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ agendaSlug: "doacao-centro", prefill: { name: "ANA SOUZA", phone: "79999887766", birthDate: "1990-12-21" } });
    const { where } = prismaMock.hemovidaConvocacaoConversa.findFirst.mock.calls[0][0];
    // link já usado num agendamento (link_usado_em) não acha: o prefill para de expor os dados depois do uso
    expect(where).toEqual({ linkTokenHash: hashToken(TOKEN), empresaOperadoraId: 1, linkExpiraEm: { gt: expect.any(Date) }, linkUsadoEm: null });
    expect(JSON.stringify(where)).not.toContain(TOKEN); // o token em claro nunca vai ao banco
    expect(espelho.listar).toHaveBeenCalledWith({ registros: ["R1"] });
  });

  it("telefone ajustado pela empresa vence o do espelho", async () => {
    prismaMock.hemovidaAjusteTelefone.findMany.mockResolvedValue([{ registro: "R1", numero: "79 98888-7777" }]);
    expect((await (await get(`/e/padrao/convocacao/${TOKEN}`)).json()).prefill.phone).toBe("79988887777");
    expect(prismaMock.hemovidaAjusteTelefone.findMany).toHaveBeenCalledWith({ where: { empresaOperadoraId: 1 } });
  });

  it("doador que saiu do espelho: 200 com prefill vazio", async () => {
    espelho.listar.mockResolvedValue([]);
    const res = await get(`/e/padrao/convocacao/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agendaSlug: "doacao-centro", prefill: {} });
  });

  it("token inexistente/expirado/usado/revogado/de outra empresa, mal formado ou convocação sem agenda: o MESMO 404 LINK_INVALIDO", async () => {
    const corpos: Array<[number, unknown]> = [];
    const chamar = async (path: string) => {
      const res = await get(path);
      corpos.push([res.status, await res.json()]);
    };
    prismaMock.hemovidaConvocacaoConversa.findFirst.mockResolvedValueOnce(null); // inexistente, expirado, usado, revogado ou de outra empresa
    await chamar(`/e/padrao/convocacao/${TOKEN}`);
    await chamar("/e/padrao/convocacao/curto"); // mal formado
    prismaMock.hemovidaConvocacaoConversa.findFirst.mockResolvedValueOnce({ registro: "R1", convocacao: { agenda: null } }); // sem agenda
    await chamar(`/e/padrao/convocacao/${TOKEN}`);
    expect(corpos).toEqual(Array(3).fill([404, { error: "Link inválido ou expirado", code: "LINK_INVALIDO" }]));
    expect(espelho.listar).not.toHaveBeenCalled();
    // mal formado não consulta o banco
    expect(prismaMock.hemovidaConvocacaoConversa.findFirst).toHaveBeenCalledTimes(2);
  });

  it("empresa inexistente no caminho: 404 do resolver de tenant, sem consultar a conversa", async () => {
    expect((await get(`/e/outra/convocacao/${TOKEN}`)).status).toBe(404);
    expect(prismaMock.hemovidaConvocacaoConversa.findFirst).not.toHaveBeenCalled();
  });

  it("rate limit por rede: 429 depois do teto, antes de resolver a empresa", async () => {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await get(`/e/padrao/convocacao/${TOKEN}`, "10.99.0.1")).status;
    expect(last).toBe(429);
  });

  it("sem a empresa no caminho a rota não existe", async () => {
    expect((await get(`/convocacao/${TOKEN}`)).status).toBe(404);
  });
});
