import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  isAdminUser,
  extractGroupIds,
  decodeJwtPayload,
  clearAdminCache,
  BarramentoUnavailableError,
  hasAppAccess,
} from "./barramentoPermissions.ts";


const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (payload: unknown) => `h.${b64url(payload)}.s`;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });


const adminLinks = [{ id_application: 9, path: " /Admin " }];

beforeEach(() => {
  process.env.URL_AUTH_BARRAMENTO = "http://barramento.local/";
  clearAdminCache();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("isAdminUser", () => {
  const token = jwt({ groups_ids: [3] });

  it("aceita /administrador e item de rota em string, e resposta {data: []}", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ data: ["/ADMINISTRADOR"] })));
    // string pura não tem id_application => negado; objeto com app 9 => ok
    expect((await isAdminUser(token, {})).admin).toBe(false);

    clearAdminCache();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ data: [{ applicationId: "9", route: "/administrador" }] })));
    expect((await isAdminUser(token, {})).admin).toBe(true);
  });

  it("ignora links de outra aplicação", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json([{ id_application: 2, path: "/admin" }])));
    expect((await isAdminUser(token, {})).admin).toBe(false);
  });

  it("usa SOMENTE os grupos do user quando houver (ignora o JWT)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);

    const result = await isAdminUser(token, { user: { id_group: 8 } });

    expect(result.admin).toBe(true);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "http://barramento.local/permissionsLinksGroups/byGroup/8",
    ]);
  });

  it("usa o JWT como fallback se o user não trouxer grupos", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    await isAdminUser(token, { id: 1 });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "http://barramento.local/permissionsLinksGroups/byGroup/3",
    ]);
  });

  it("consulta os grupos em paralelo, limita a 20 e envia signal de timeout", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json([]));
    vi.stubGlobal("fetch", fetchMock);
    const ids = Array.from({ length: 30 }, (_, i) => i + 1);
    await isAdminUser(token, { groups_ids: ids });
    expect(fetchMock).toHaveBeenCalledTimes(20);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("basta um grupo conceder /admin", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json([{ id_application: 9, path: "/operador" }]))
      .mockResolvedValueOnce(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    expect((await isAdminUser(token, { groups_ids: [3, 8] })).admin).toBe(true);
  });

  it("rejeita token com caracteres perigosos sem chamar o barramento", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await isAdminUser("abc; auth_token=evil", { groups_ids: [3] });
    expect(r.admin).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("limita o cache a 1000 entradas", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(adminLinks));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 1; i <= 1005; i++) await isAdminUser(token, { id: i, groups_ids: [3] });
    expect(fetchMock).toHaveBeenCalledTimes(1005);
    // o mais antigo (id 1) foi descartado => nova consulta; o mais recente continua em cache
    await isAdminUser(token, { id: 1005, groups_ids: [3] });
    expect(fetchMock).toHaveBeenCalledTimes(1005);
    await isAdminUser(token, { id: 1, groups_ids: [3] });
    expect(fetchMock).toHaveBeenCalledTimes(1006);
  });

  it("nega (fail-closed) sem grupos", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await isAdminUser("nao-jwt", {});
    expect(r).toEqual({ admin: false, reason: "usuário sem grupos" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("nega quando o barramento responde 4xx ou JSON inválido para o grupo", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({}, 403)));
    expect((await isAdminUser(token, {})).admin).toBe(false);

    clearAdminCache();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>", { status: 200 })));
    expect((await isAdminUser(token, {})).admin).toBe(false);
  });

  it("lança BarramentoUnavailableError em erro de rede", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    await expect(isAdminUser(token, {})).rejects.toBeInstanceOf(BarramentoUnavailableError);
  });
});

describe("helpers", () => {
  it("decodeJwtPayload decodifica base64url e tolera lixo", () => {
    expect(decodeJwtPayload(jwt({ a: 1 }))).toEqual({ a: 1 });
    expect(decodeJwtPayload("abc")).toBeNull();
    expect(decodeJwtPayload("a.%%%.c")).toBeNull();
  });

  it("extractGroupIds cobre as mesmas chaves do front (raiz e .user)", () => {
    expect(extractGroupIds({ groups_ids: ["1", 2] })).toEqual([1, 2]);
    expect(extractGroupIds({ user: { groupIds: [4] } })).toEqual([4]);
    expect(extractGroupIds({ groups: [{ id: 7 }, { group_id: 8 }] })).toEqual([7, 8]);
    expect(extractGroupIds({ user: { groups: [{ groupId: 9 }] } })).toEqual([9]);
    expect(extractGroupIds({ id_grupo: 5 })).toEqual([5]);
    expect(extractGroupIds({ user: { grupo_id: 6 } })).toEqual([6]);
    expect(extractGroupIds({})).toEqual([]);
    expect(extractGroupIds(null)).toEqual([]);
  });
});

