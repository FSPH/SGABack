import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
const resolveSlug = vi.fn<(slug: string) => Promise<number | null>>();
vi.mock("../../tenant/empresaResolver.ts", () => ({ resolveActiveEmpresaBySlug: (s: string) => resolveSlug(s) }));

import { barramentoProvider, clearPadraoEmpresaCache, mapLinksToPermissions, REDACTED_BODY, resolvePadraoEmpresaId } from "./barramentoProvider.ts";
import { clearAdminCache } from "./barramentoPermissions.ts";
import { AuthUnavailableError, type AuthRequest } from "../authPort.ts";
import { clearPermissionRegistry, listPermissions, registerPermissions } from "../permissionRegistry.ts";
import { CHAMADA_PERMISSION_DEFS } from "../../../modules/chamada/domain/permissions.ts";
import { CAPTACAO_PERMISSION_DEFS } from "../../../modules/captacao/domain/permissions.ts";

const registerCatalog = () => {
  clearPermissionRegistry();
  registerPermissions("chamada", CHAMADA_PERMISSION_DEFS);
  registerPermissions("captacao", CAPTACAO_PERMISSION_DEFS);
  registerPermissions("identidade", [{ key: "plataforma.empresas.gerir", descricao: "x", platformOnly: true }, { key: "usuarios.gerir", descricao: "y" }]);
};

const links = (...routes: string[]) => ({ hasAppLink: true, routes: new Set(routes) });
const map = (l: ReturnType<typeof links>) => mapLinksToPermissions(l, listPermissions());
const APP_KEYS = ["app.acessar", "chamada.operar", "chamada.fila.ler", "admin.referencias.ler"];

describe("mapLinksToPermissions (rota do barramento -> catálogo)", () => {
  beforeEach(registerCatalog);

  it("sem link da aplicação: nada (fail-closed)", () => {
    expect(map({ hasAppLink: false, routes: new Set(["/admin"]) }).size).toBe(0);
  });

  it("qualquer link da aplicação: acesso básico, sem admin nem recepção", () => {
    const p = map(links("/operator"));
    expect([...p].sort()).toEqual([...APP_KEYS].sort());
  });

  it.each(["/admin", "/administrador"])("%s: todo o catálogo administrativo + Captação + recepção, sem usuarios/plataforma", (route) => {
    const p = map(links(route));
    for (const k of APP_KEYS) expect(p.has(k)).toBe(true);
    for (const k of ["cadastros.salas.liberar", "dispositivos.paineis.escrever", "sistema.configuracoes.escrever", "sistema.consentimento.gerir",
      "analytics.exportar", "acompanhamento.fluxo.mover", "captacao.atendimento", "captacao.campanhas.gerir", "chamada.recepcao"]) {
      expect(p.has(k), k).toBe(true);
    }
    expect(p.has("usuarios.gerir")).toBe(false);
    expect(p.has("plataforma.empresas.gerir")).toBe(false);
  });

  it.each(["/captacao", "/capitacao"])("%s: só captacao.* (+ recepção), NUNCA sistema.consentimento.gerir nem admin", (route) => {
    const p = map(links(route));
    expect(p.has("captacao.agendas.gerir")).toBe(true);
    expect(p.has("captacao.agendamentos.ler")).toBe(true);
    expect(p.has("captacao.atendimento")).toBe(true);
    expect(p.has("chamada.recepcao")).toBe(true);
    expect(p.has("sistema.consentimento.gerir")).toBe(false);
    expect(p.has("cadastros.unidades.escrever")).toBe(false);
  });

  it.each(["/captacao/atendimento", "/capitacao/atendimento"])("%s: só atendimento (+ recepção)", (route) => {
    const p = map(links(route));
    expect(p.has("captacao.atendimento")).toBe(true);
    expect(p.has("chamada.recepcao")).toBe(true);
    expect(p.has("captacao.agendas.gerir")).toBe(false);
  });

  it.each(["/captacao/campanhas", "/capitacao/campanhas"])("%s: campanhas.gerir + atendimento (+ recepção), sem outras gestões", (route) => {
    const p = map(links(route));
    expect(p.has("captacao.campanhas.gerir")).toBe(true);
    expect(p.has("captacao.atendimento")).toBe(true);
    expect(p.has("chamada.recepcao")).toBe(true);
    expect(p.has("captacao.agendas.gerir")).toBe(false);
    expect(p.has("captacao.agendamentos.gerir")).toBe(false);
    expect(p.has("sistema.consentimento.gerir")).toBe(false);
  });

  it("só concede chaves registradas (módulo ausente não vira permissão fantasma)", () => {
    clearPermissionRegistry();
    registerPermissions("captacao", CAPTACAO_PERMISSION_DEFS);
    const p = map(links("/admin"));
    expect(p.has("cadastros.unidades.escrever")).toBe(false);
    expect(p.has("captacao.atendimento")).toBe(true);
  });

  it("toda chave referenciada pelo mapeamento existe no catálogo dos módulos", () => {
    const all = new Set(listPermissions().map((p) => p.key));
    for (const k of [...APP_KEYS, "chamada.recepcao", "captacao.atendimento"]) expect(all.has(k), k).toBe(true);
  });
});

// ── authenticate ─────────────────────────────────────────────────────────────

function req(over: Partial<{ method: string; url: string; headers: Record<string, string>; body: string }> = {}): AuthRequest {
  const headers = Object.fromEntries(Object.entries(over.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    method: over.method ?? "GET",
    url: over.url ?? "http://x/api/admin/units",
    header: (n) => headers[n.toLowerCase()],
    bodyText: async () => over.body ?? "",
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const TOKEN = `h.${Buffer.from(JSON.stringify({ groups_ids: [3] })).toString("base64url")}.s`;

describe("barramentoProvider.authenticate", () => {
  beforeEach(() => {
    registerCatalog();
    clearAdminCache();
    clearPadraoEmpresaCache();
    resolveSlug.mockReset();
    resolveSlug.mockResolvedValue(5);
    process.env.URL_AUTH_BARRAMENTO = "http://barramento.local";
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sem token / token inválido => unauthenticated", async () => {
    expect(await barramentoProvider.authenticate(req())).toEqual({ kind: "unauthenticated", message: "No token provided" });
    expect(await barramentoProvider.authenticate(req({ headers: { authorization: "Bearer a;b" } }))).toEqual({ kind: "unauthenticated", message: "Token inválido" });
  });

  it("test-token só vale em NODE_ENV=test", async () => {
    const ok = await barramentoProvider.authenticate(req({ headers: { authorization: "Bearer test-token" } }));
    expect(ok.kind).toBe("ok");
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ message: "negado" }, 401)));
    const denied = await barramentoProvider.authenticate(req({ headers: { authorization: "Bearer test-token" } }));
    process.env.NODE_ENV = prev;
    expect(denied).toMatchObject({ kind: "unauthenticated", status: 401, message: "negado" });
  });

  it("sem URL do barramento => unavailable", async () => {
    delete process.env.URL_AUTH_BARRAMENTO;
    expect(await barramentoProvider.authenticate(req({ headers: { authorization: `Bearer ${TOKEN}` } }))).toEqual({ kind: "unavailable" });
  });

  it("corpo declarado > 1MB => 413 (exceto multipart)", async () => {
    const big = { authorization: `Bearer ${TOKEN}`, "content-length": String(2 * 1024 * 1024) };
    expect(await barramentoProvider.authenticate(req({ headers: big }))).toMatchObject({ kind: "unauthenticated", status: 413 });
    const fetchMock = vi.fn().mockResolvedValue(json({ user: { id: 1 } }));
    vi.stubGlobal("fetch", fetchMock);
    const mp = await barramentoProvider.authenticate(req({ headers: { ...big, "content-type": "multipart/form-data; boundary=x" } }));
    expect(mp.kind).toBe("ok");
    const sent = fetchMock.mock.calls[0][1].headers["x-original-body"];
    expect(Buffer.from(sent, "base64").toString()).toBe("[Upload de arquivo - Ignorado na auditoria]");
  });

  it("ok: contexto da empresa Padrão, vars legadas, headers do barramento e permissões sob demanda", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes("/auth/validar")) {
        return json({ user: { id: 7, name: "Ana", groups_ids: [3] } }, 200, { "x-new-token": "novo" });
      }
      return json([{ id_application: 9, path: "/captacao/atendimento" }]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const r = await barramentoProvider.authenticate(req({ headers: { authorization: `Bearer ${TOKEN}`, "user-agent": "UA" } }));
    if (r.kind !== "ok") throw new Error("esperava ok");
    expect(r.context).toMatchObject({ userId: 7, empresaId: 5, isSuperAdmin: false, displayName: "Ana", source: "barramento" });
    expect(r.context.permissions.size).toBe(0);
    expect(r.contextVars).toMatchObject({ authToken: TOKEN, barraURL: "http://barramento.local/auth/auditoria/confirmar" });
    expect(r.contextVars?.user).toEqual({ id: 7, name: "Ana", groups_ids: [3] });
    expect(r.headers).toEqual([
      { name: "x-new-token", value: "novo" },
      { name: "Access-Control-Expose-Headers", value: "x-new-token" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1); // permissões NÃO são buscadas na autenticação

    const perms = await r.context.loadPermissions!();
    expect([...perms].sort()).toEqual([...APP_KEYS, "captacao.atendimento", "chamada.recepcao"].sort());
    await r.context.loadPermissions!();
    expect(fetchMock).toHaveBeenCalledTimes(2); // memoizado
  });

  it("loadPermissions: barramento fora => AuthUnavailableError (503, não 403)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/auth/validar")) return json({ user: { id: 8, groups_ids: [3] } });
      throw new Error("rede");
    }));
    const r = await barramentoProvider.authenticate(req({ headers: { authorization: `Bearer ${TOKEN}` } }));
    if (r.kind !== "ok") throw new Error("esperava ok");
    await expect(r.context.loadPermissions!()).rejects.toBeInstanceOf(AuthUnavailableError);
  });

  it("erro do barramento na validação: repassa status/mensagem e headers; falha de rede => unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ message: "expirou" }, 401, { "x-new-token": "t2" })));
    const r = await barramentoProvider.authenticate(req({ headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(r).toMatchObject({ kind: "unauthenticated", status: 401, message: "expirou" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("rede")));
    expect(await barramentoProvider.authenticate(req({ headers: { authorization: `Bearer ${TOKEN}` } }))).toEqual({ kind: "unavailable" });
  });

  it("erro sem mensagem usa 'Token inválido'", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 403 })));
    expect(await barramentoProvider.authenticate(req({ headers: { authorization: `Bearer ${TOKEN}` } }))).toMatchObject({ status: 403, message: "Token inválido" });
  });

  it("auditoria só em POST/PUT/PATCH/DELETE 2xx, fora da exclusão (heartbeat) e com corpo redigido na Captação", async () => {
    const fetchMock = vi.fn(async (..._a: any[]) => json({ user: { id: 1, user: "ana" } }));
    vi.stubGlobal("fetch", fetchMock);
    const auth = { authorization: `Bearer ${TOKEN}` };

    const run = async (method: string, url: string, status: number) => {
      fetchMock.mockClear();
      const r = await barramentoProvider.authenticate(req({ method, url, headers: auth, body: "segredo" }));
      if (r.kind !== "ok") throw new Error("esperava ok");
      r.afterResponse?.({ status });
      await new Promise((res) => setTimeout(res, 0));
      return fetchMock.mock.calls.length - 1; // descontando a validação
    };

    expect(await run("POST", "http://x/api/operator/rooms/1/claim", 200)).toBe(1);
    expect(await run("POST", "http://x/api/operator/rooms/1/heartbeat", 200)).toBe(0);
    expect(await run("GET", "http://x/api/live", 200)).toBe(0);
    expect(await run("POST", "http://x/api/live", 500)).toBe(0);

    await run("DELETE", "http://x/api/admin/captacao/doadores/1", 204);
    const audit = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(audit).toMatchObject({ method: "DELETE", finalStatus: 204, username: "ana", originalBody: REDACTED_BODY });

    // PUT também é auditado; o telefone do doador (Hemovida) nunca sai no corpo (nem na validação nem na auditoria).
    expect(await run("PUT", "http://x/api/admin/captacao/hemovida/doadores/123/telefone", 200)).toBe(1);
    const sentBody = Buffer.from(fetchMock.mock.calls[0][1].headers["x-original-body"], "base64").toString();
    expect(sentBody).toBe(REDACTED_BODY);
    const putAudit = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(putAudit).toMatchObject({ method: "PUT", finalStatus: 200, originalBody: REDACTED_BODY });
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("segredo");
    expect(await run("PUT", "http://x/api/admin/captacao/hemovida/doadores/123/telefone", 400)).toBe(0);
  });

  it("falha ao enviar auditoria é só logada", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ user: { id: 1 } })).mockRejectedValueOnce(new Error("falhou"));
    vi.stubGlobal("fetch", fetchMock);
    const r = await barramentoProvider.authenticate(req({ method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "x" }));
    if (r.kind !== "ok") throw new Error("esperava ok");
    r.afterResponse?.({ status: 200 });
    await new Promise((res) => setTimeout(res, 0));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Falha ao enviar auditoria: falhou"));
  });
});

describe("empresa Padrão do modo barramento (por slug, com cache)", () => {
  beforeEach(() => {
    clearPadraoEmpresaCache();
    resolveSlug.mockReset();
  });

  it("resolve pelo slug 'padrao' e cacheia o id ativo", async () => {
    resolveSlug.mockResolvedValue(5);
    expect(await resolvePadraoEmpresaId()).toBe(5);
    expect(await resolvePadraoEmpresaId()).toBe(5);
    expect(resolveSlug).toHaveBeenCalledTimes(1);
    expect(resolveSlug).toHaveBeenCalledWith("padrao");
  });

  it("não cacheia a ausência (empresa inexistente/inativa => null a cada consulta)", async () => {
    resolveSlug.mockResolvedValue(null);
    expect(await resolvePadraoEmpresaId()).toBeNull();
    expect(await resolvePadraoEmpresaId()).toBeNull();
    expect(resolveSlug).toHaveBeenCalledTimes(2);
  });

  it("autenticar sem empresa Padrão ativa: 403 (fail-closed); DB fora: indisponível", async () => {
    vi.stubEnv("NODE_ENV", "test");
    resolveSlug.mockResolvedValue(null);
    const r1 = await barramentoProvider.authenticate(req({ headers: { authorization: `Bearer test-token` } }));
    expect(r1).toMatchObject({ kind: "unauthenticated", status: 403 });
    resolveSlug.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r2 = await barramentoProvider.authenticate(req({ headers: { authorization: `Bearer test-token` } }));
    expect(r2.kind).toBe("unavailable");
    vi.unstubAllEnvs();
  });

  it("hasCredentials: só com o cookie auth_token", () => {
    expect(barramentoProvider.hasCredentials!(req({ headers: { cookie: `auth_token=${TOKEN}` } }))).toBe(true);
    expect(barramentoProvider.hasCredentials!(req({ headers: {} }))).toBe(false);
  });
});
