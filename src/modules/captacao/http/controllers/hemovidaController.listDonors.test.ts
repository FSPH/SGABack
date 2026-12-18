import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import type { HemovidaDoadorDto } from "../../domain/hemovida.ts";

const getDonors = vi.fn();
vi.mock("../../application/hemovidaDonors.ts", () => ({ getDonors }));

const { HemovidaController } = await import("./hemovidaController.ts");

const EMPRESA_ID = 7;

function withAuth(empresaId: number) {
  return async (c: Parameters<typeof HemovidaController.listDonors>[0], next: () => Promise<void>) => {
    c.set("auth", { empresaId } as unknown as AuthContext);
    await next();
  };
}

function makeApp() {
  const a = new Hono();
  a.use("/donors", withAuth(EMPRESA_ID));
  a.get("/donors", HemovidaController.listDonors);
  return a;
}

function doador(registro: string, nome: string, tipoSanguineo: string): HemovidaDoadorDto {
  return {
    registro, nome, documento: "", idade: 30, tipoSanguineo,
    doacoes: 1, doacoes365: 0, ultimaDoacao: null, proximaDoacao: null,
    diasParaRetorno: null, situacao: "INTERVALO CUMPRIDO",
    telefoneOriginal: "", telefoneNumero: "", telefoneFormatado: "",
    telefoneStatus: "ok", telefoneMotivo: "", whatsapp: "5579999999999",
    contatado: false, contatadoEm: null,
  };
}

describe("HemovidaController.listDonors", () => {
  beforeEach(() => {
    getDonors.mockReset();
  });

  it("CSV com múltiplos tipos retorna a união correta", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ZOE", "A+"),
      doador("2", "ANA", "O-"),
      doador("3", "BIA", "B+"),
    ]);
    const res = await makeApp().request("/donors?tipo=A%2B,O-");
    const body = await res.json();
    expect(body.data.map((d: HemovidaDoadorDto) => d.registro)).toEqual(["2", "1"]);
  });

  it("CSV com 1 tipo só mantém o comportamento atual", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ANA", "A+"),
      doador("2", "BIA", "O-"),
    ]);
    const res = await makeApp().request("/donors?tipo=A%2B");
    const body = await res.json();
    expect(body.data.map((d: HemovidaDoadorDto) => d.registro)).toEqual(["1"]);
  });

  it("ignora tipo inválido no meio do CSV", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ANA", "A+"),
      doador("2", "BIA", "O-"),
      doador("3", "CAIO", "XYZ"),
    ]);
    const res = await makeApp().request("/donors?tipo=A%2B,FOO,O-");
    const body = await res.json();
    expect(body.data.map((d: HemovidaDoadorDto) => d.registro).sort()).toEqual(["1", "2"]);
    expect(body.total).toBe(2);
  });

  it("sem tipo (ou CSV vazio após filtro) não filtra por tipo", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ANA", "A+"),
      doador("2", "BIA", "O-"),
    ]);
    const res = await makeApp().request("/donors?tipo=FOO,BAR");
    const body = await res.json();
    expect(body.total).toBe(2);
  });

  it("ordena por nome (pt-BR) antes de paginar", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ZOE", "A+"),
      doador("2", "ana", "A+"),
      doador("3", "Bia", "A+"),
      doador("4", "Água", "A+"),
    ]);
    const res = await makeApp().request("/donors?pageSize=2&page=0");
    const body = await res.json();
    expect(body.data.map((d: HemovidaDoadorDto) => d.nome)).toEqual(["Água", "ana"]);
  });

  it("CSV com espaços e minúsculas é normalizado (trim + uppercase)", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ANA", "A+"),
      doador("2", "BIA", "B-"),
      doador("3", "CAIO", "O+"),
    ]);
    const res = await makeApp().request(`/donors?tipo=${encodeURIComponent(" a+ , b- ")}`);
    const body = await res.json();
    expect(body.data.map((d: HemovidaDoadorDto) => d.registro).sort()).toEqual(["1", "2"]);
    expect(body.total).toBe(2);
  });

  it("tipos duplicados no CSV não duplicam resultados (dedupe)", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ANA", "A+"),
      doador("2", "BIA", "O-"),
    ]);
    const res = await makeApp().request("/donors?tipo=A%2B,A%2B,A%2B");
    const body = await res.json();
    expect(body.data.map((d: HemovidaDoadorDto) => d.registro)).toEqual(["1"]);
    expect(body.total).toBe(1);
  });

  it("busca por nome combinada com múltiplos tipos", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ANA SILVA", "A+"),
      doador("2", "ANA PEREIRA", "O-"),
      doador("3", "BRUNO SILVA", "A+"),
    ]);
    const res = await makeApp().request("/donors?tipo=A%2B,O-&search=silva");
    const body = await res.json();
    expect(body.data.map((d: HemovidaDoadorDto) => d.registro).sort()).toEqual(["1", "3"]);
    expect(body.total).toBe(2);
  });

  it("nenhum resultado: filtro de tipo válido mas sem correspondência retorna lista vazia", async () => {
    getDonors.mockResolvedValue([
      doador("1", "ANA", "A+"),
      doador("2", "BIA", "B-"),
    ]);
    const res = await makeApp().request("/donors?tipo=O%2B,O-");
    const body = await res.json();
    expect(body.data).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.totalPages).toBe(1);
  });

  it("paginação em fronteira exata: total múltiplo de pageSize não gera página extra vazia indevida", async () => {
    const lista = Array.from({ length: 4 }, (_, i) => doador(String(i + 1), `D${i + 1}`, "A+"));
    getDonors.mockResolvedValue(lista);
    const res = await makeApp().request("/donors?pageSize=2&page=1");
    const body = await res.json();
    expect(body.totalPages).toBe(2);
    expect(body.data).toHaveLength(2);
    expect(body.total).toBe(4);
  });

  it("ordenação é determinística e estável entre chamadas repetidas com os mesmos dados", async () => {
    const lista = [
      doador("1", "Bia", "A+"),
      doador("2", "Ana", "A+"),
      doador("3", "ana", "A+"), // mesmo nome (case-insensitive no localeCompare pt-BR), ordem deve se manter estável por fonte
    ];
    getDonors.mockResolvedValue(lista);
    const res1 = await makeApp().request("/donors");
    const res2 = await makeApp().request("/donors");
    const body1 = await res1.json();
    const body2 = await res2.json();
    expect(body1.data.map((d: HemovidaDoadorDto) => d.registro)).toEqual(body2.data.map((d: HemovidaDoadorDto) => d.registro));
  });

  it("pagina corretamente com múltiplos tipos filtrados", async () => {
    getDonors.mockResolvedValue([
      doador("1", "CARLOS", "A+"),
      doador("2", "ANA", "O-"),
      doador("3", "BRUNO", "A+"),
      doador("4", "DANIEL", "B+"),
      doador("5", "ELIS", "O-"),
    ]);
    const res = await makeApp().request("/donors?tipo=A%2B,O-&pageSize=2&page=1");
    const body = await res.json();
    // filtrado: ANA(O-), BRUNO(A+), CARLOS(A+), ELIS(O-) -> ordenado: ANA, BRUNO, CARLOS, ELIS
    expect(body.total).toBe(4);
    expect(body.data.map((d: HemovidaDoadorDto) => d.nome)).toEqual(["CARLOS", "ELIS"]);
  });
});
