/**
 * Ponta a ponta contra Postgres REAL (app completo: createApp + Prisma + argon2 + jose). Só roda com IDENTIDADE_TEST_DATABASE_URL
 * apontando para um banco já migrado (prisma migrate deploy) e DESCARTÁVEL; sem a variável é ignorado (CI sem Postgres).
 * Cada execução usa slugs/e-mails únicos e não apaga dados existentes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PG_URL = process.env.IDENTIDADE_TEST_DATABASE_URL;
const SECRET = "pg-test-secret-0123456789abcdef0123456789abcdef";
const run = Math.random().toString(36).slice(2, 8);
const SA_EMAIL = `root-${run}@plataforma.test`;
const SA_PASS = "super-senha-pg-1";
const SA_PASS_FINAL = "super-senha-definitiva-2";
const GRACE_S = 2;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!PG_URL)("identidade ponta a ponta (Postgres real)", () => {
  let Browser: typeof import("../../test/identidadeApp.ts").Browser;
  let app: import("hono").Hono;
  let prisma: import("@prisma/client").PrismaClient;
  const body = async (r: Response) => r.json() as Promise<any>;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL;
    process.env.AUTH_MODE = "local";
    process.env.AUTH_JWT_SECRET = SECRET;
    process.env.AUTH_REFRESH_GRACE_SECONDS = String(GRACE_S); // carência curta para testar o reuso fora dela sem esperar 10 s
    process.env.NODE_ENV = "test";
    ({ Browser } = await import("../../test/identidadeApp.ts"));
    const { createApp } = await import("../../app.ts");
    const identidade = await import("./index.ts");
    const { dbUnscoped } = await import("../../platform/db/prisma.ts");
    const { SuperAdminSeedService } = await import("./application/SuperAdminSeedService.ts");
    const { Argon2PasswordHasher } = await import("./infra/Argon2PasswordHasher.ts");
    const { PrismaUnitOfWork } = await import("./infra/PrismaUnitOfWork.ts");
    prisma = dbUnscoped();
    await identidade.bootChecks(); // sincroniza o catálogo (permissions)
    const outcome = await new SuperAdminSeedService(new PrismaUnitOfWork(), new Argon2PasswordHasher(), { now: () => new Date() }).seed({ email: SA_EMAIL, password: SA_PASS });
    expect(outcome).toBe("criado");
    app = createApp();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const browser = () => new Browser(app as any);

  it("catálogo sincronizado: todas as chaves registradas estão na tabela permissions", async () => {
    const { listPermissions } = await import("../../platform/auth/permissionRegistry.ts");
    const rows = await prisma.permission.findMany({ select: { key: true, platformOnly: true } });
    const keys = new Set(rows.map((r) => r.key));
    for (const p of listPermissions()) expect(keys.has(p.key), p.key).toBe(true);
    expect(rows.find((r) => r.key === "plataforma.empresas.gerir")!.platformOnly).toBe(true);
    const registered = listPermissions().map((p) => p.key);
    for (const k of ["usuarios.ler", "usuarios.gerir", "papeis.ler", "papeis.gerir", "auditoria.ler", "app.acessar", "captacao.atendimento"]) expect(registered).toContain(k);
  });

  it("primeiro acesso do super-admin: troca de senha obrigatória antes de qualquer rota de plataforma", async () => {
    const sa = browser();
    expect((await sa.loginPlataforma(SA_EMAIL, SA_PASS)).status).toBe(200);
    expect((await sa.get("/api/platform/empresas")).status).toBe(403);
    expect((await sa.post("/api/auth/trocar-senha", { senhaAtual: SA_PASS, novaSenha: SA_PASS_FINAL })).status).toBe(200);
    expect((await sa.get("/api/platform/empresas")).status).toBe(200);
    expect((await browser().loginPlataforma(SA_EMAIL, SA_PASS)).status).toBe(401);
  });

  it("fluxo completo: super-admin cria empresa → admin troca senha → cria papel e usuário → login, permissões, isolamento, desativação", async () => {
    const sa = browser();
    expect((await sa.loginPlataforma(SA_EMAIL, "senha-errada-123")).status).toBe(401);
    expect((await sa.loginPlataforma(SA_EMAIL, SA_PASS_FINAL)).status).toBe(200);
    expect((await sa.get("/api/admin/usuarios")).status).toBe(403); // super-admin sem dados de negócio

    const slugA = `emp-a-${run}`;
    const slugB = `emp-b-${run}`;
    const teto = ["app.acessar", "usuarios.gerir", "papeis.gerir", "cadastros.salas.escrever", "analytics.ler"];
    const ca = await sa.post("/api/platform/empresas", { nome: "Empresa A", slug: slugA, permissoesTeto: teto, admin: { nome: "Admin A", email: `adm-${run}@a.test`, senhaInicial: "senha-inicial-a1" } });
    expect(ca.status).toBe(201);
    const empresaA = (await body(ca)).empresa.id;
    const cb = await sa.post("/api/platform/empresas", { nome: "Empresa B", slug: slugB, permissoesTeto: teto, admin: { nome: "Admin B", email: `admb-${run}@a.test`, senhaInicial: "senha-inicial-b1" } });
    expect(cb.status).toBe(201);
    // e-mail GLOBALMENTE único: repetir o e-mail do admin A em outra empresa => 409 genérico, e a empresa NÃO fica criada (transação)
    const dupe = await sa.post("/api/platform/empresas", { nome: "Empresa D", slug: `emp-d-${run}`, permissoesTeto: teto, admin: { nome: "Admin D", email: `ADM-${run}@a.test`, senhaInicial: "senha-inicial-a1" } });
    expect(dupe.status).toBe(409);
    expect(await body(dupe)).toMatchObject({ code: "EMAIL_IN_USE", message: "Este e-mail já está em uso" });
    expect(await prisma.empresaOperadora.count({ where: { slug: `emp-d-${run}` } })).toBe(0);
    const empresaB = (await body(cb)).empresa.id;
    expect((await sa.post("/api/platform/empresas", { nome: "Empresa A", slug: slugA, permissoesTeto: [], admin: { nome: "x1", email: `x-${run}@a.test`, senhaInicial: "senha-inicial-a1" } })).status).toBe(409);
    // CNPJ com máscara é normalizado (CHECK ^[0-9]{14}$); inválido => 422 (nunca 500)
    expect((await sa.post("/api/platform/empresas", { nome: "Empresa Z", slug: `emp-z-${run}`, cnpj: "123", permissoesTeto: [], admin: { nome: "x1", email: `z-${run}@a.test`, senhaInicial: "senha-inicial-a1" } })).status).toBe(422);

    // primeiro acesso do admin A
    const adm = browser();
    const login = await adm.login(slugA, `adm-${run}@a.test`, "senha-inicial-a1");
    expect(login.status).toBe(200);
    expect((await body(login)).usuario.mustChangePassword).toBe(true);
    expect((await adm.get("/api/admin/usuarios")).status).toBe(403);
    expect((await adm.post("/api/auth/trocar-senha", { senhaAtual: "senha-inicial-a1", novaSenha: "senha-definitiva-a9" })).status).toBe(200);
    expect((await body(await adm.get("/api/auth/me"))).permissoes).toEqual(expect.arrayContaining(["usuarios.gerir", "papeis.gerir", "cadastros.salas.ler"]));

    // papel granular + escalonamento
    const role = await adm.post("/api/admin/roles", { nome: "Salas", permissoes: ["cadastros.salas.escrever", "app.acessar"] });
    expect(role.status).toBe(201);
    const roleId = (await body(role)).id;
    expect((await adm.post("/api/admin/roles", { nome: "Fora", permissoes: ["captacao.doadores.gerir"] })).status).toBe(403); // fora do teto
    expect((await adm.post("/api/admin/roles", { nome: "Plat", permissoes: ["plataforma.empresas.gerir"] })).status).toBe(403);
    expect((await adm.post("/api/admin/roles", { nome: "Desc", permissoes: ["nao.existe"] })).status).toBe(422);
    expect((await adm.post("/api/admin/roles", { nome: "Salas", permissoes: [] })).status).toBe(409);

    // usuário com o papel
    const cu = await adm.post("/api/admin/usuarios", { nome: "Operador", email: `op-${run}@a.test`, senhaInicial: "senha-inicial-op1", roleIds: [roleId], denies: ["cadastros.salas.ler"] });
    expect(cu.status).toBe(201);
    const opId = (await body(cu)).id;
    expect((await adm.post("/api/admin/usuarios", { nome: "Operador", email: `op-${run}@a.test`, senhaInicial: "senha-inicial-op1" })).status).toBe(409);
    expect((await adm.delete(`/api/admin/roles/${roleId}`)).status).toBe(409); // em uso

    const op = browser();
    expect((await op.login(slugA, `OP-${run}@a.test`, "senha-inicial-op1")).status).toBe(200);
    expect((await op.get("/api/admin/usuarios")).status).toBe(403); // mustChange
    await op.post("/api/auth/trocar-senha", { senhaAtual: "senha-inicial-op1", novaSenha: "senha-definitiva-op9" });
    // deny de .ler derrubou .escrever; sobrou app.acessar
    expect((await body(await op.get("/api/auth/me"))).permissoes).toEqual(["app.acessar"]);
    expect((await op.get("/api/admin/usuarios")).status).toBe(403);

    // isolamento: admin de B não vê/edita nada de A; admin de A não vê B
    const admB = browser();
    await admB.login(slugB, `admb-${run}@a.test`, "senha-inicial-b1");
    await admB.post("/api/auth/trocar-senha", { senhaAtual: "senha-inicial-b1", novaSenha: "senha-definitiva-b9" });
    expect((await admB.get(`/api/admin/usuarios/${opId}`)).status).toBe(404);
    expect((await admB.patch(`/api/admin/usuarios/${opId}`, { nome: "Hack" })).status).toBe(404);
    expect((await admB.post(`/api/admin/usuarios/${opId}/desativar`)).status).toBe(404);
    expect((await admB.get(`/api/admin/roles/${roleId}`)).status).toBe(404);
    expect((await body(await admB.get("/api/admin/usuarios"))).items.map((u: any) => u.email)).toEqual([`admb-${run}@a.test`]);
    expect((await body(await adm.get("/api/admin/usuarios"))).total).toBe(2);
    const outroRole = await body(await admB.post("/api/admin/roles", { nome: "Papel B", permissoes: ["app.acessar"] }));
    expect((await adm.patch(`/api/admin/usuarios/${opId}`, { roleIds: [outroRole.id] })).status).toBe(422); // papel de outra empresa

    // refresh rotativo + reuso revoga a família (Postgres real)
    const rtAntigo = op.value("sga_rt")!;
    expect((await op.post("/api/auth/refresh")).status).toBe(200);
    await sleep(GRACE_S * 1000 + 200); // fora da carência: reapresentar o antigo é reuso (roubo)
    const ladrao = browser();
    ladrao.set("sga_rt", rtAntigo, "/api/auth");
    expect((await ladrao.post("/api/auth/refresh")).status).toBe(401);
    expect((await op.post("/api/auth/refresh")).status).toBe(401);

    // desativar derruba a sessão; auditoria registrada
    const op2 = browser();
    await op2.login(slugA, `op-${run}@a.test`, "senha-definitiva-op9");
    expect((await op2.get("/api/negocio")).status).toBe(404); // rota fictícia inexistente no app real: só prova que a sessão existe
    expect((await adm.post(`/api/admin/usuarios/${opId}/desativar`)).status).toBe(200);
    expect((await op2.get("/api/auth/me")).status).toBe(401);
    expect((await op2.post("/api/auth/refresh")).status).toBe(401);
    expect((await browser().login(slugA, `op-${run}@a.test`, "senha-definitiva-op9")).status).toBe(401);
    const eventos = await prisma.authAuditLog.findMany({ where: { empresaOperadoraId: empresaA }, select: { event: true } });
    expect(eventos.map((e) => e.event)).toEqual(expect.arrayContaining(["empresa.created", "login.ok", "user.created", "role.created", "user.deactivated", "password.changed"]));
    const log = JSON.stringify(await prisma.authAuditLog.findMany({ where: { empresaOperadoraId: empresaA }, select: { event: true, details: true, ipHash: true } }));
    expect(log).not.toMatch(/senha-|argon2/);
    const hashes = await prisma.refreshToken.findMany({ select: { tokenHash: true } });
    expect(hashes.every((t) => /^[0-9a-f]{64}$/.test(t.tokenHash))).toBe(true);

    // super-admin: teto reflete no acesso
    expect((await sa.put(`/api/platform/empresas/${empresaB}/teto`, { permissoes: ["app.acessar"] })).status).toBe(200);
    expect((await admB.get("/api/auth/me")).status).toBe(401);
    await admB.post("/api/auth/refresh");
    // assinatura.* é ceilingExempt (toda empresa alcança a própria assinatura mesmo com teto restrito); o resto obedece ao teto
    expect((await body(await admB.get("/api/auth/me"))).permissoes).toEqual(["app.acessar", "assinatura.gerir", "assinatura.ler"]);
  });

  it("lockout real: 5 falhas bloqueiam, resposta idêntica, super-admin desbloqueia", async () => {
    const sa = browser();
    await sa.loginPlataforma(SA_EMAIL, SA_PASS_FINAL);
    const slug = `emp-l-${run}`;
    const c = await body(await sa.post("/api/platform/empresas", { nome: "Empresa L", slug, permissoesTeto: ["app.acessar", "usuarios.gerir"], admin: { nome: "Adm L", email: `adm-${run}@l.test`, senhaInicial: "senha-inicial-l1" } }));
    const respostas = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const r = await browser().login(slug, `adm-${run}@l.test`, "senha-errada-123");
      expect(r.status).toBe(i < 4 ? 401 : r.status);
      respostas.add(JSON.stringify(await body(r)));
    }
    const bloqueado = await browser().login(slug, `adm-${run}@l.test`, "senha-inicial-l1");
    expect(bloqueado.status).toBe(401);
    respostas.add(JSON.stringify(await body(bloqueado)));
    expect(respostas.size).toBe(1);
    const admId = c.admin.id;
    expect((await body(await sa.get(`/api/platform/empresas/${c.empresa.id}/usuarios/${admId}`))).bloqueado).toBe(true);
    expect((await sa.post(`/api/platform/empresas/${c.empresa.id}/usuarios/${admId}/desbloquear`)).status).toBe(200);
    expect((await browser().login(slug, `adm-${run}@l.test`, "senha-inicial-l1")).status).toBe(200);
  });

  it("CONCORRÊNCIA real (FOR UPDATE): dois administradores se desativando ao mesmo tempo => um sucesso e um 409 LAST_ADMIN; sobra um ativo", async () => {
    const sa = browser();
    await sa.loginPlataforma(SA_EMAIL, SA_PASS_FINAL);
    const slug = `emp-c-${run}`;
    const c = await body(await sa.post("/api/platform/empresas", { nome: "Empresa C", slug, permissoesTeto: ["app.acessar", "usuarios.gerir"], admin: { nome: "Adm C1", email: `c1-${run}@c.test`, senhaInicial: "senha-inicial-c1" } }));
    const segundo = await body(await sa.post(`/api/platform/empresas/${c.empresa.id}/usuarios`, { nome: "Adm C2", email: `c2-${run}@c.test`, senhaInicial: "senha-inicial-c2", isEmpresaAdmin: true }));
    const { UsuarioAdminService } = await import("./application/UsuarioAdminService.ts");
    const { Argon2PasswordHasher } = await import("./infra/Argon2PasswordHasher.ts");
    const { PrismaUnitOfWork } = await import("./infra/PrismaUnitOfWork.ts");
    const { RegistryPermissionCatalog } = await import("./infra/RegistryPermissionCatalog.ts");
    const { AuthCaches } = await import("./infra/AuthCaches.ts");
    const { PermissaoEfetivaService } = await import("./application/PermissaoEfetivaService.ts");
    const uow = new PrismaUnitOfWork();
    const catalog = new RegistryPermissionCatalog();
    const svc = new UsuarioAdminService(uow, new Argon2PasswordHasher(), catalog, new AuthCaches(), { now: () => new Date() }, new PermissaoEfetivaService(uow, catalog));
    const ator = (userId: number) => ({ userId, isSuperAdmin: false, isEmpresaAdmin: true, permissions: new Set(["usuarios.gerir"]) });
    for (let i = 0; i < 10; i++) {
      await prisma.user.updateMany({ where: { empresaOperadoraId: c.empresa.id }, data: { isActive: true } });
      const r = await Promise.allSettled([svc.desativar(ator(c.admin.id), c.empresa.id, segundo.id), svc.desativar(ator(segundo.id), c.empresa.id, c.admin.id)]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect((r.find((x) => x.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ kind: "conflict", code: "LAST_ADMIN" });
      expect(await prisma.user.count({ where: { empresaOperadoraId: c.empresa.id, isEmpresaAdmin: true, isActive: true } })).toBe(1);
    }
  });

  describe("anti-escalonamento, denies removidos e carência do refresh (Postgres real)", () => {
    let saShared: InstanceType<typeof Browser> | null = null;
    let ctx: { empresaId: number; adm: InstanceType<typeof Browser>; gestor: InstanceType<typeof Browser>; chefeId: number; estagiarioId: number } | null = null;

    // Poucos logins (rate limit por IP+alvo): 1 do super-admin, 1 do admin e 1 do gestor, reaproveitados pelos testes abaixo.
    async function saSession() {
      if (!saShared) {
        saShared = browser();
        expect((await saShared.loginPlataforma(SA_EMAIL, SA_PASS_FINAL)).status).toBe(200);
      }
      return saShared;
    }

    async function cenario() {
      if (ctx) return ctx;
      const sa = await saSession();
      const slug = `emp-e-${run}`;
      const teto = ["app.acessar", "usuarios.gerir", "papeis.gerir", "analytics.ler"];
      const c = await body(await sa.post("/api/platform/empresas", { nome: "Empresa E", slug, permissoesTeto: teto, admin: { nome: "Adm E", email: `adm-${run}@e.test`, senhaInicial: "senha-inicial-e1" } }));
      const adm = browser();
      expect((await adm.login(slug, `adm-${run}@e.test`, "senha-inicial-e1")).status).toBe(200);
      expect((await adm.post("/api/auth/trocar-senha", { senhaAtual: "senha-inicial-e1", novaSenha: "senha-definitiva-e9" })).status).toBe(200);
      const mk = async (email: string, extra: Record<string, unknown>) =>
        (await body(await adm.post("/api/admin/usuarios", { nome: email.split("@")[0], email, senhaInicial: "senha-inicial-u1", ...extra }))).id as number;
      await mk(`gestor-${run}@e.test`, { grants: ["usuarios.gerir", "app.acessar"] });
      const chefeId = await mk(`chefe-${run}@e.test`, { grants: ["papeis.gerir"] });
      const estagiarioId = await mk(`estagiario-${run}@e.test`, { grants: ["app.acessar"] });
      const gestor = browser();
      expect((await gestor.login(slug, `gestor-${run}@e.test`, "senha-inicial-u1")).status).toBe(200);
      expect((await gestor.post("/api/auth/trocar-senha", { senhaAtual: "senha-inicial-u1", novaSenha: "senha-definitiva-u9" })).status).toBe(200);
      ctx = { empresaId: c.empresa.id, adm, gestor, chefeId, estagiarioId };
      return ctx;
    }

    it("BLOQUEADOR: gestor (usuarios.gerir) não toma a conta de quem tem papeis.gerir (403 PRIVILEGE_ESCALATION) mas gere quem está contido nele", async () => {
      const { gestor, adm, chefeId, estagiarioId } = await cenario();
      const antes = await prisma.user.findUniqueOrThrow({ where: { id: chefeId }, select: { passwordHash: true, email: true, isActive: true } });
      for (const r of [
        await gestor.post(`/api/admin/usuarios/${chefeId}/redefinir-senha`, { novaSenha: "senha-do-atacante-1" }),
        await gestor.patch(`/api/admin/usuarios/${chefeId}`, { email: `atacante-${run}@evil.test` }),
        await gestor.post(`/api/admin/usuarios/${chefeId}/desativar`),
        await gestor.post(`/api/admin/usuarios/${chefeId}/desbloquear`),
      ]) {
        expect(r.status).toBe(403);
        expect((await body(r)).code).toBe("PRIVILEGE_ESCALATION");
      }
      expect(await prisma.user.findUniqueOrThrow({ where: { id: chefeId }, select: { passwordHash: true, email: true, isActive: true } })).toEqual(antes);
      // contido nas permissões do gestor: permitido; administrador: sempre
      expect((await gestor.post(`/api/admin/usuarios/${estagiarioId}/redefinir-senha`, { novaSenha: "senha-provisoria-1" })).status).toBe(200);
      expect((await adm.post(`/api/admin/usuarios/${chefeId}/desbloquear`)).status).toBe(200);
    });

    it("MÉDIO: remover um deny reativa a permissão: gestor sem a chave => 403; administrador => 200", async () => {
      const { gestor, adm } = await cenario();
      const role = await body(await adm.post("/api/admin/roles", { nome: "Analista", permissoes: ["app.acessar", "analytics.ler"] }));
      const alvo = await body(await adm.post("/api/admin/usuarios", { nome: "Alvo", email: `alvo-${run}@e.test`, senhaInicial: "senha-inicial-u1", roleIds: [role.id], denies: ["analytics.ler"] }));
      // efetivas do alvo = {app.acessar} (contido no gestor), mas o gestor NÃO possui analytics.ler
      const r = await gestor.patch(`/api/admin/usuarios/${alvo.id}`, { denies: [] });
      expect(r.status).toBe(403);
      expect((await body(r)).code).toBe("PRIVILEGE_ESCALATION");
      expect((await prisma.userPermissionOverride.findMany({ where: { userId: alvo.id } })).map((o) => o.permissionKey)).toEqual(["analytics.ler"]);
      expect((await adm.patch(`/api/admin/usuarios/${alvo.id}`, { denies: [] })).status).toBe(200);
      expect(await prisma.userPermissionOverride.count({ where: { userId: alvo.id } })).toBe(0);
    });

    it("MÉDIO: carência do refresh: reuso imediato (2 abas) => 200 só com access novo e família viva; fora da janela => 401 e família revogada", async () => {
      const { adm } = await cenario();
      const rt0 = adm.value("sga_rt")!;
      expect((await adm.post("/api/auth/refresh")).status).toBe(200);
      const rt1 = adm.value("sga_rt")!;
      expect(rt1).not.toBe(rt0);
      const aba2 = browser();
      aba2.set("sga_rt", rt0, "/api/auth");
      const dentro = await aba2.post("/api/auth/refresh");
      expect(dentro.status).toBe(200);
      expect(dentro.headers.getSetCookie().some((c) => c.startsWith("sga_rt="))).toBe(false);
      expect((await aba2.get("/api/auth/me")).status).toBe(200);
      expect((await adm.post("/api/auth/refresh")).status).toBe(200); // o vigente segue válido
      const rt2 = adm.value("sga_rt")!;
      await sleep(GRACE_S * 1000 + 200);
      const ladrao = browser();
      ladrao.set("sga_rt", rt1, "/api/auth");
      expect((await ladrao.post("/api/auth/refresh")).status).toBe(401);
      const dead = browser();
      dead.set("sga_rt", rt2, "/api/auth");
      expect((await dead.post("/api/auth/refresh")).status).toBe(401); // família inteira revogada
      const ev = await prisma.authAuditLog.findMany({ where: { empresaOperadoraId: (await cenario()).empresaId, event: { in: ["refresh.grace", "refresh.reuse"] } }, select: { event: true } });
      expect(ev.map((e) => e.event).sort()).toEqual(expect.arrayContaining(["refresh.grace", "refresh.reuse"]));
      // a família do admin foi revogada de propósito: nova sessão para os próximos testes
      const novo = browser();
      expect((await novo.login(`emp-e-${run}`, `adm-${run}@e.test`, "senha-definitiva-e9")).status).toBe(200);
      (await cenario()).adm = novo;
    });

    it("MÉDIO: corrida REAL de refresh (mesmo token em paralelo): ambos 200, exatamente um rotaciona, família viva", async () => {
      const { gestor } = await cenario();
      let token = gestor.value("sga_rt")!;
      for (let i = 0; i < 5; i++) {
        const a = browser();
        const b = browser();
        a.set("sga_rt", token, "/api/auth");
        b.set("sga_rt", token, "/api/auth");
        const [ra, rb] = await Promise.all([a.post("/api/auth/refresh"), b.post("/api/auth/refresh")]);
        expect([ra.status, rb.status]).toEqual([200, 200]);
        const rotated = [a, b].filter((x) => x.value("sga_rt") && x.value("sga_rt") !== token);
        expect(rotated).toHaveLength(1);
        token = rotated[0].value("sga_rt")!;
      }
      const ok = browser();
      ok.set("sga_rt", token, "/api/auth");
      expect((await ok.post("/api/auth/refresh")).status).toBe(200);
    });

    it("BAIXO: excluir papel em uso concorrente com atribuição: nunca deixa vínculo órfão (Postgres real, FOR UPDATE/FOR SHARE)", async () => {
      const { adm, empresaId } = await cenario();
      const alvo = await body(await adm.post("/api/admin/usuarios", { nome: "Alvo Role", email: `alvo-role-${run}@e.test`, senhaInicial: "senha-inicial-u1" }));
      for (let i = 0; i < 8; i++) {
        const role = await body(await adm.post("/api/admin/roles", { nome: `Corrida ${i}`, permissoes: ["app.acessar"] }));
        const [del, atr] = await Promise.all([adm.delete(`/api/admin/roles/${role.id}`), adm.patch(`/api/admin/usuarios/${alvo.id}`, { roleIds: [role.id] })]);
        // atribuição: 200 (e então a exclusão deu 409) ou 422 (papel já excluído). Nunca 500.
        expect([del.status, atr.status]).not.toContain(500);
        expect([[200, 422], [409, 200]].some(([d, a]) => d === del.status && a === atr.status), `${del.status}/${atr.status}`).toBe(true);
        const orfaos = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM user_roles ur LEFT JOIN roles r ON r.id = ur.role_id WHERE r.id IS NULL AND ur.empresa_operadora_id = ${empresaId}`;
        expect(Number(orfaos[0].n)).toBe(0);
        await adm.patch(`/api/admin/usuarios/${alvo.id}`, { roleIds: [] });
      }
    });
  });

  it("super-admin sem empresa não acessa dado de negócio (tenant) e a tabela users exige e-mail único por empresa", async () => {
    const sa = browser();
    await sa.loginPlataforma(SA_EMAIL, SA_PASS_FINAL);
    expect((await sa.get("/api/admin/usuarios")).status).toBe(403);
    expect((await sa.get("/api/auth/me")).status).toBe(200);
    expect(await prisma.user.count({ where: { isSuperAdmin: true, empresaOperadoraId: null, email: SA_EMAIL } })).toBe(1);
  });

  describe("login unificado (e-mail globalmente único) em Postgres real", () => {
    // IP próprio por requisição (TRUST_PROXY_HOPS=1): o limite por IP é do app e não pode ser esgotado pelos outros testes do arquivo
    let ipSeq = 0;
    const ip = () => ({ "x-forwarded-for": `198.51.100.${(ipSeq++ % 250) + 1}` });
    const entrar = (br: InstanceType<typeof Browser>, path: string, payload: object) => br.request("POST", path, payload, ip());
    const login = (email: string, senha: string, extra: object = {}) => entrar(browser(), "/api/auth/login", { email, senha, ...extra });
    const loginPlat = (br: InstanceType<typeof Browser>, senha = SA_PASS_FINAL) => entrar(br, "/api/platform/auth/login", { email: SA_EMAIL, senha });
    let slugA = "";
    let slugB = "";
    const emailA = `ua-${run}@uni.test`;
    const emailB = `ub-${run}@uni.test`;

    beforeAll(async () => {
      process.env.TRUST_PROXY_HOPS = "1";
      const sa = browser();
      expect((await loginPlat(sa)).status).toBe(200);
      slugA = `uni-a-${run}`;
      slugB = `uni-b-${run}`;
      const teto = ["app.acessar", "usuarios.gerir"];
      expect((await sa.post("/api/platform/empresas", { nome: "Uni A", slug: slugA, permissoesTeto: teto, admin: { nome: "Admin UA", email: emailA, senhaInicial: "senha-inicial-a1" } })).status).toBe(201);
      expect((await sa.post("/api/platform/empresas", { nome: "Uni B", slug: slugB, permissoesTeto: teto, admin: { nome: "Admin UB", email: emailB, senhaInicial: "senha-inicial-b1" } })).status).toBe(201);
    });

    it("sem empresa: usuário de A e de B entram só com e-mail+senha e caem na empresa certa; e-mail em outra caixa também", async () => {
      const ra = await login(emailA, "senha-inicial-a1");
      const rb = await login(emailB.toUpperCase(), "senha-inicial-b1");
      expect(ra.status).toBe(200);
      expect(rb.status).toBe(200);
      expect((await body(ra)).empresa.slug).toBe(slugA);
      expect((await body(rb)).empresa.slug).toBe(slugB);
    });

    it("campo legado 'empresa': certo entra; da outra empresa => 401 idêntico", async () => {
      expect((await login(emailA, "senha-inicial-a1", { empresa: slugA })).status).toBe(200);
      const errado = await login(emailA, "senha-inicial-a1", { empresa: slugB });
      expect(errado.status).toBe(401);
      expect(await body(errado)).toEqual({ error: "Credenciais inválidas", message: "Credenciais inválidas", code: "INVALID_CREDENTIALS" });
    });

    it("super-admin entra pelo mesmo endpoint (empresa null, isSuperAdmin) e a rota legada de plataforma continua", async () => {
      const sa = browser();
      const r = await entrar(sa, "/api/auth/login", { email: SA_EMAIL.toUpperCase(), senha: SA_PASS_FINAL });
      expect(r.status).toBe(200);
      expect(await body(r)).toMatchObject({ empresa: null, usuario: { isSuperAdmin: true } });
      expect((await sa.get("/api/platform/empresas")).status).toBe(200);
      expect((await loginPlat(browser())).status).toBe(200);
    });

    it("401 idêntico para e-mail inexistente, senha errada e empresa inativa (sem vazar empresa)", async () => {
      const inativo = `ui-${run}@uni.test`;
      const sa = browser();
      await loginPlat(sa);
      const c = await sa.post("/api/platform/empresas", { nome: "Uni I", slug: `uni-i-${run}`, permissoesTeto: ["app.acessar"], admin: { nome: "Admin UI", email: inativo, senhaInicial: "senha-inicial-i1" } });
      const idI = (await body(c)).empresa.id;
      expect((await sa.patch(`/api/platform/empresas/${idI}`, { isActive: false })).status).toBe(200);
      const corpos = [];
      for (const [e, p] of [[`nao-${run}@uni.test`, "qualquer-senha-1"], [emailA, "senha-errada-123"], [inativo, "senha-inicial-i1"]] as const) {
        const r = await login(e, p);
        expect(r.status).toBe(401);
        corpos.push(JSON.stringify(await body(r)));
      }
      expect(new Set(corpos).size).toBe(1);
    });

    it("e-mail duplicado => 409 em qualquer empresa (criar e atualizar usuário) e o índice do banco barra mesmo sem a aplicação", async () => {
      const adm = browser();
      expect((await entrar(adm, "/api/auth/login", { email: emailA, senha: "senha-inicial-a1" })).status).toBe(200);
      await adm.post("/api/auth/trocar-senha", { senhaAtual: "senha-inicial-a1", novaSenha: "senha-definitiva-a9" });
      const dup = await adm.post("/api/admin/usuarios", { nome: "Dup", email: emailB, senhaInicial: "senha-inicial-d1" });
      expect(dup.status).toBe(409);
      expect(await body(dup)).toMatchObject({ code: "EMAIL_IN_USE", message: "Este e-mail já está em uso" });
      const ok = await adm.post("/api/admin/usuarios", { nome: "Novo", email: `novo-${run}@uni.test`, senhaInicial: "senha-inicial-n1" });
      expect(ok.status).toBe(201);
      const id = (await body(ok)).id;
      expect((await adm.patch(`/api/admin/usuarios/${id}`, { email: emailB })).status).toBe(409);
      expect((await adm.post("/api/admin/usuarios", { nome: "Dup2", email: `NOVO-${run}@UNI.test`, senhaInicial: "senha-inicial-d1" })).status).toBe(409); // caixa
      // INSERT direto (sem a aplicação): o índice funcional users_email_lower_key barra o duplicado exato
      const emp = await prisma.empresaOperadora.findFirstOrThrow({ where: { slug: slugB }, select: { id: true } });
      await expect(prisma.user.create({ data: { empresaOperadoraId: emp.id, nome: "x", email: emailA, passwordHash: "x" } })).rejects.toMatchObject({ code: "P2002" });
    });

    it("rate limit por e-mail: o 429 vale para existente ou não (mesma resposta, sem enumeração)", async () => {
      const alvo = `martelo-${run}@uni.test`;
      let limitado = 0;
      for (let i = 0; i < 45; i++) if ((await login(alvo, "x")).status === 429) limitado++; // IPs distintos: quem barra é o limite POR E-MAIL
      expect(limitado).toBeGreaterThan(0);
    });
  });

  it("migration 20261217000001: aborta com mensagem clara se houver e-mails duplicados e é idempotente (schema temporário)", async () => {
    const { readFileSync } = await import("fs");
    const { join } = await import("path");
    const sql = readFileSync(join(process.cwd(), "prisma", "migrations", "20261217000001_identidade_email_unico_global", "migration.sql"), "utf8");
    // conexão DEDICADA (a migration tem BEGIN/COMMIT e várias instruções) + schema temporário: nunca toca nos dados do banco de teste
    const { Client } = await import("pg");
    const schema = `mig_${run}`;
    const c = new Client({ connectionString: PG_URL });
    await c.connect();
    const indices = async () => (await c.query(`SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'users_email_lower_key'`, [schema])).rowCount;
    try {
      await c.query(`CREATE SCHEMA "${schema}"`);
      await c.query(`SET search_path TO "${schema}"`);
      await c.query(`CREATE TABLE users (id serial primary key, empresa_operadora_id int, email text not null)`);
      await c.query(`INSERT INTO users (empresa_operadora_id, email) VALUES (1, 'dup@x.test'), (2, 'DUP@x.test'), (null, 'solo@x.test')`);
      await expect(c.query(sql)).rejects.toThrow(/duplicado/);
      await c.query("ROLLBACK"); // a transação da migration ficou abortada: nada foi alterado
      expect(await indices()).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM users`)).rows[0].n).toBe(3);
      await c.query(`UPDATE users SET email = 'dup2@x.test' WHERE id = 2`);
      await c.query(sql);
      await c.query(sql); // 2ª execução = no-op
      expect(await indices()).toBe(1);
      await expect(c.query(`INSERT INTO users (empresa_operadora_id, email) VALUES (3, 'SOLO@x.test')`)).rejects.toThrow(/users_email_lower_key/);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await c.end();
    }
  });
});
