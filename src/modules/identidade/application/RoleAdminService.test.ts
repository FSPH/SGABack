import { beforeEach, describe, expect, it } from "vitest";
import { createHarness, seedEmpresa, seedSuperAdmin, seedUsuario, type Harness } from "../../../test/identidadeFakes.ts";
import type { Ator } from "./ator.ts";
import { AUTH_AUDIT } from "../domain/auditEvents.ts";

let h: Harness;
let A: number;
let B: number;
let admin: Ator;
let gestor: Ator;
let root: Ator;
const svc = () => h.identidade.services.roles;

async function atorDe(id: number, empresaId: number): Promise<Ator> {
  const me = await h.identidade.services.me.obter(id, empresaId);
  return h.identidade.services.atores.resolver({ userId: id, empresaId, isSuperAdmin: false, permissions: new Set(me.permissoes) });
}

beforeEach(async () => {
  h = createHarness();
  A = (await seedEmpresa(h, "acme")).id;
  B = (await seedEmpresa(h, "beta")).id;
  const adminId = (await seedUsuario(h, A, "admin@acme.com", { isEmpresaAdmin: true })).id;
  const gestorId = (await seedUsuario(h, A, "gestor@acme.com", { grants: ["papeis.gerir", "app.acessar", "cadastros.salas.ler"] })).id;
  const sa = await seedSuperAdmin(h);
  admin = await atorDe(adminId, A);
  gestor = await atorDe(gestorId, A);
  root = await h.identidade.services.atores.resolver({ userId: sa.id, empresaId: null, isSuperAdmin: true, permissions: new Set() });
});

describe("RoleAdminService", () => {
  it("cria papel com permissões granulares e audita", async () => {
    const r = await svc().criar(admin, A, { nome: "Recepção", descricao: " atendimento ", permissoes: ["app.acessar", "cadastros.salas.ler", "app.acessar"] });
    expect(r).toMatchObject({ nome: "Recepção", descricao: "atendimento", permissoes: ["app.acessar", "cadastros.salas.ler"], usuarios: 0 });
    expect(h.store.auditEvents(AUTH_AUDIT.ROLE_CREATED)).toHaveLength(1);
  });

  it("não há papéis semente: a lista nasce vazia", async () => {
    expect(await svc().listar(A)).toEqual([]);
  });

  it("valida nome; nome duplicado na empresa => 409 (em outra empresa pode)", async () => {
    await expect(svc().criar(admin, A, { nome: "x", permissoes: [] })).rejects.toMatchObject({ kind: "validation" });
    await svc().criar(admin, A, { nome: "Op", permissoes: [] });
    await expect(svc().criar(admin, A, { nome: "Op", permissoes: [] })).rejects.toMatchObject({ kind: "conflict", code: "ROLE_NAME_IN_USE" });
    const adminB = await seedUsuario(h, B, "admin@beta.com", { isEmpresaAdmin: true });
    await expect(svc().criar(await atorDe(adminB.id, B), B, { nome: "Op", permissoes: [] })).resolves.toBeTruthy();
  });

  it("ESCALONAMENTO: gestor não cria papel com o que não tem (403); desconhecida 422; platformOnly 403; fora do teto 403; nada gravado", async () => {
    await expect(svc().criar(gestor, A, { nome: "Poder", permissoes: ["captacao.doadores.gerir"] })).rejects.toMatchObject({ kind: "forbidden", code: "PRIVILEGE_ESCALATION" });
    await expect(svc().criar(admin, A, { nome: "P2", permissoes: ["x.y"] })).rejects.toMatchObject({ kind: "invalid", code: "UNKNOWN_PERMISSION" });
    await expect(svc().criar(admin, A, { nome: "P3", permissoes: ["plataforma.empresas.gerir"] })).rejects.toMatchObject({ code: "PLATFORM_ONLY_PERMISSION" });
    await h.uow.repos.empresas.update(A, { permissoesTeto: ["app.acessar"] });
    await expect(svc().criar(admin, A, { nome: "P4", permissoes: ["analytics.ler"] })).rejects.toMatchObject({ code: "OUTSIDE_CEILING" });
    expect(h.store.roles.size).toBe(0);
  });

  it("super-admin cria papel de qualquer empresa com qualquer combinação do catálogo dentro do teto", async () => {
    const r = await svc().criar(root, A, { nome: "Tudo", permissoes: ["usuarios.gerir", "captacao.doadores.gerir", "analytics.ler"] });
    expect(r.permissoes).toHaveLength(3);
    await h.uow.repos.empresas.update(B, { permissoesTeto: ["app.acessar"] });
    await expect(svc().criar(root, B, { nome: "Fora", permissoes: ["analytics.ler"] })).rejects.toMatchObject({ code: "OUTSIDE_CEILING" });
    await expect(svc().criar(root, A, { nome: "Plat", permissoes: ["plataforma.empresas.gerir"] })).rejects.toMatchObject({ code: "PLATFORM_ONLY_PERMISSION" });
  });

  it("atualizar: troca permissões, incrementa a versão dos usuários do papel e audita o diff", async () => {
    const role = await svc().criar(admin, A, { nome: "Op", permissoes: ["app.acessar"] });
    const u = await seedUsuario(h, A, "op@acme.com", { roleIds: [role.id] });
    const outro = await seedUsuario(h, A, "sem@acme.com");
    const r = await svc().atualizar(admin, A, role.id, { permissoes: ["cadastros.salas.escrever"], nome: "Operador" });
    expect(r).toMatchObject({ nome: "Operador", permissoes: ["cadastros.salas.escrever"], usuarios: 1 });
    expect(h.store.users.get(u.id)!.permissionsVersion).toBe(1);
    expect(h.store.users.get(outro.id)!.permissionsVersion).toBe(0);
    expect(h.store.auditEvents(AUTH_AUDIT.ROLE_UPDATED).at(-1)!.details).toMatchObject({ permissoes: { added: ["cadastros.salas.escrever"], removed: ["app.acessar"] } });
  });

  it("atualizar só o nome não incrementa versões; adicionar o que não tem => 403 e nada muda", async () => {
    const role = await svc().criar(admin, A, { nome: "Op", permissoes: ["app.acessar"] });
    const u = await seedUsuario(h, A, "op@acme.com", { roleIds: [role.id] });
    await svc().atualizar(gestor, A, role.id, { nome: "Op2", descricao: null });
    expect(h.store.users.get(u.id)!.permissionsVersion).toBe(0);
    await expect(svc().atualizar(gestor, A, role.id, { permissoes: ["app.acessar", "captacao.doadores.gerir"] })).rejects.toMatchObject({ code: "PRIVILEGE_ESCALATION" });
    expect((await svc().obter(A, role.id)).permissoes).toEqual(["app.acessar"]);
    await expect(svc().atualizar(gestor, A, role.id, { permissoes: [] })).resolves.toMatchObject({ permissoes: [] });
  });

  it("excluir papel em uso => 409; sem uso exclui e audita", async () => {
    const role = await svc().criar(admin, A, { nome: "Op", permissoes: [] });
    const u = await seedUsuario(h, A, "op@acme.com", { roleIds: [role.id] });
    await expect(svc().excluir(admin, A, role.id)).rejects.toMatchObject({ kind: "conflict", code: "ROLE_IN_USE" });
    expect(h.store.roles.has(role.id)).toBe(true);
    await h.uow.repos.usuarios.replaceRoles(A, u.id, [], null);
    await svc().excluir(admin, A, role.id);
    expect(h.store.roles.has(role.id)).toBe(false);
    expect(h.store.auditEvents(AUTH_AUDIT.ROLE_DELETED)).toHaveLength(1);
  });

  it("excluir: papel travado (FOR UPDATE) e inexistente/de outra empresa => 404; checagem de uso é transacional", async () => {
    await expect(svc().excluir(admin, A, 9999)).rejects.toMatchObject({ kind: "not_found" });
    const outra = await svc().criar(await atorDe((await seedUsuario(h, B, "adm@beta.com", { isEmpresaAdmin: true })).id, B), B, { nome: "Op", permissoes: [] });
    await expect(svc().excluir(admin, A, outra.id)).rejects.toMatchObject({ kind: "not_found" });
    expect(h.store.roles.has(outra.id)).toBe(true);
  });

  it("CONCORRÊNCIA: excluir um papel enquanto ele é atribuído a um usuário nunca deixa vínculo órfão (409 ROLE_IN_USE ou 422 UNKNOWN_ROLE)", async () => {
    for (let i = 0; i < 20; i++) {
      const role = await svc().criar(admin, A, { nome: `Op${i}`, permissoes: ["app.acessar"] });
      const u = await seedUsuario(h, A, `u${i}@acme.com`);
      const adminAtor = await atorDe((await h.uow.repos.usuarios.findByEmailGlobal("admin@acme.com"))!.id, A);
      const [del, atr] = await Promise.allSettled([
        svc().excluir(admin, A, role.id),
        h.identidade.services.usuarios.atualizar(adminAtor, A, u.id, { roleIds: [role.id] }),
      ]);
      expect([del.status, atr.status].filter((x) => x === "fulfilled")).toHaveLength(1);
      const rej = [del, atr].find((x) => x.status === "rejected") as PromiseRejectedResult;
      expect(["ROLE_IN_USE", "UNKNOWN_ROLE"]).toContain(rej.reason.code);
      for (const v of h.store.userRoles) expect(h.store.roles.has(v.roleId)).toBe(true);
    }
  });

  it("clonar: cópia editável (nome padrão ou informado); conflito de nome 409; exige poder conceder o original", async () => {
    const role = await svc().criar(admin, A, { nome: "Op", descricao: "d", permissoes: ["app.acessar"] });
    const copia = await svc().clonar(admin, A, role.id);
    expect(copia).toMatchObject({ nome: "Op (cópia)", descricao: "d", permissoes: ["app.acessar"], usuarios: 0 });
    expect(copia.id).not.toBe(role.id);
    await expect(svc().clonar(admin, A, role.id)).rejects.toMatchObject({ code: "ROLE_NAME_IN_USE" });
    await expect(svc().clonar(admin, A, role.id, "Outro")).resolves.toMatchObject({ nome: "Outro" });
    const forte = await svc().criar(admin, A, { nome: "Forte", permissoes: ["captacao.doadores.gerir"] });
    await expect(svc().clonar(gestor, A, forte.id)).rejects.toMatchObject({ code: "PRIVILEGE_ESCALATION" });
    expect(h.store.auditEvents(AUTH_AUDIT.ROLE_CLONED)).toHaveLength(2);
  });

  it("ISOLAMENTO: papel de outra empresa => 404 em obter/atualizar/excluir/clonar; lista só a própria", async () => {
    const adminB = await seedUsuario(h, B, "admin@beta.com", { isEmpresaAdmin: true });
    const roleB = await svc().criar(await atorDe(adminB.id, B), B, { nome: "B-role", permissoes: ["app.acessar"] });
    await expect(svc().obter(A, roleB.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().atualizar(admin, A, roleB.id, { nome: "hack" })).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().excluir(admin, A, roleB.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(svc().clonar(admin, A, roleB.id)).rejects.toMatchObject({ kind: "not_found" });
    expect(await svc().listar(A)).toEqual([]);
    expect(h.store.roles.get(roleB.id)!.nome).toBe("B-role");
  });
});
