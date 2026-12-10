import { describe, expect, it } from "vitest";
import { surfaceOf } from "./surfaceOf.ts";

describe("surfaceOf", () => {
  it.each([
    ["POST", "/api/auth/login", "auth_assinatura"],
    ["GET", "/api/auth/me", "auth_assinatura"],
    ["PUT", "/api/admin/assinatura/modulos", "auth_assinatura"],
    ["GET", "/api/admin/assinatura", "auth_assinatura"],
    ["POST", "/api/operator/call-next", "operacao"],
    ["GET", "/api/tickets/waiting", "operacao"],
    ["GET", "/api/services", "operacao"],
    ["POST", "/api/admin/tickets/9/move", "operacao"],
    ["POST", "/api/admin/rooms/3/release-occupant", "operacao"],
    ["PATCH", "/api/admin/captacao/agendamentos/5/status", "operacao"],
    ["POST", "/api/admin/captacao/agendamentos/dia/busca", "operacao"],
    ["GET", "/api/admin/units", "admin_leitura"],
    ["HEAD", "/api/admin/units", "admin_leitura"],
    ["POST", "/api/admin/doadores/busca", "admin_leitura"],
    ["POST", "/api/admin/units", "admin_escrita"],
    ["PUT", "/api/admin/services/1", "admin_escrita"],
    ["DELETE", "/api/admin/rooms/1", "admin_escrita"],
    ["POST", "/api/admin/usuarios", "admin_escrita"],
    ["POST", "/api/workflows", "admin_escrita"],
    ["GET", "/api/dashboard/summary", "admin_leitura"],
    ["PUT", "/api/analytics/targets", "admin_escrita"],
    ["GET", "/api/live/queue", "admin_leitura"],
  ])("%s %s => %s", (method, path, esperado) => {
    expect(surfaceOf(method, path)).toBe(esperado);
  });

  it("barra final e método em minúsculas são tolerados; prefixo parecido não engana", () => {
    expect(surfaceOf("get", "/api/auth/me/")).toBe("auth_assinatura");
    expect(surfaceOf("post", "/api/operator/")).toBe("operacao");
    expect(surfaceOf("POST", "/api/authx/login")).toBe("admin_escrita");
    expect(surfaceOf("POST", "/api/admin/assinaturas")).toBe("admin_escrita");
  });
});
