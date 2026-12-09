/**
 * App Hono de teste da identidade: mesmos prefixos/ordem de app.ts (+ csrfOriginGuard), sobre o módulo montado com fakes
 * (identidadeFakes.ts), e um "navegador" mínimo (cookie jar que respeita Path e remoção). Só testes importam.
 */
import { Hono } from "hono";
import authMiddleware from "../platform/auth/authMiddleware.ts";
import { requirePermission } from "../platform/auth/requirePermission.ts";
import { errorHandler } from "../platform/http/errorHandler.ts";
import { csrfOriginGuard } from "../platform/http/originGuard.ts";
import { currentEmpresaId } from "../platform/tenant/tenantContext.ts";
import type { Harness } from "./identidadeFakes.ts";

export function createTestApp(h: Harness) {
  const r = h.identidade.routers;
  const app = new Hono();
  app.use("/api/admin/*", csrfOriginGuard);
  app.use("/api/auth/*", csrfOriginGuard);
  app.use("/api/platform/*", csrfOriginGuard);
  app.route("/api/auth", r.auth);
  app.route("/api/platform", r.platform);
  app.route("/api/admin/usuarios", r.adminUsuarios);
  app.route("/api/admin/roles", r.adminRoles);
  app.route("/api/admin/permissoes", r.adminPermissoes);
  app.route("/api/admin/auditoria", r.adminAuditoria);
  // Rotas "de negócio" fictícias: provam o contexto de tenant e que o super-admin não chega nelas.
  app.get("/api/negocio", authMiddleware, requirePermission("app.acessar"), (c) => c.json({ empresaId: currentEmpresaId() }));
  app.get("/api/aberto-autenticado", authMiddleware, (c) => c.json({ empresaId: currentEmpresaId() }));
  app.onError(errorHandler);
  return app;
}

/** Cookie jar: guarda os cookies da resposta e só reenvia o que casa com o Path (sga_rt só em /api/auth). */
export class Browser {
  private cookies = new Map<string, { value: string; path: string; raw: string }>();
  constructor(private readonly app: Hono, private readonly origin?: string) {}

  raw(name: string): string | undefined {
    return this.cookies.get(name)?.raw;
  }
  value(name: string): string | undefined {
    return this.cookies.get(name)?.value;
  }
  set(name: string, value: string, path = "/"): void {
    this.cookies.set(name, { value, path, raw: `${name}=${value}` });
  }

  private store(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";").map((s) => s.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const path = attrs.find((a) => a.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
      const maxAge = attrs.find((a) => a.toLowerCase().startsWith("max-age="));
      if (value === "" || maxAge === "Max-Age=0") this.cookies.delete(name);
      else this.cookies.set(name, { value, path, raw: line });
    }
  }

  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const cookie = [...this.cookies.entries()]
      .filter(([, c]) => path.startsWith(c.path))
      .map(([n, c]) => `${n}=${c.value}`)
      .join("; ");
    const res = await this.app.request(path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}),
        ...(this.origin ? { origin: this.origin } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.store(res);
    return res;
  }

  get = (path: string) => this.request("GET", path);
  post = (path: string, body: unknown = {}) => this.request("POST", path, body);
  patch = (path: string, body: unknown = {}) => this.request("PATCH", path, body);
  put = (path: string, body: unknown = {}) => this.request("PUT", path, body);
  delete = (path: string) => this.request("DELETE", path);

  async login(slug: string | undefined, email: string, senha: string): Promise<Response> {
    return this.post("/api/auth/login", { ...(slug ? { slug } : {}), email, senha });
  }
  /** Login unificado: só e-mail + senha (a empresa é reconhecida pelo e-mail). */
  async loginUnificado(email: string, senha: string): Promise<Response> {
    return this.post("/api/auth/login", { email, senha });
  }
  async loginPlataforma(email: string, senha: string): Promise<Response> {
    return this.post("/api/platform/auth/login", { email, senha });
  }
}
