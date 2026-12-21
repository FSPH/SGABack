/**
 * Fronteiras entre módulos (lido do código-fonte, sem executar nada):
 * - platform/** (infra comum: db, http, auth, mail) não importa modules/**;
 * - modules/chamada/** não importa modules/captacao/**;
 * - modules/captacao/** só importa da Chamada via modules/chamada/public/** (Facade/Port);
 * - modules/identidade/** só importa platform/** (nunca Chamada/Captação) e Chamada/Captação não importam a identidade;
 * - modules/cobranca/** só importa platform/** (nunca Chamada/Captação/Identidade) e ninguém importa a cobrança (só a composição: app.ts/index.ts);
 * - dbUnscoped() (client sem filtro de tenant) só em identidade/infra, cobranca/infra, platform/tenant|db, resolvers públicos revisados e scripts (allowlist abaixo);
 * - raw SQL ($queryRaw/$executeRaw/Prisma.sql) sobre tabela escopada por tenant cita `empresa_operadora_id` ou o marcador `tenant-ok` (abaixo);
 * - só src/app.ts e src/index.ts importam modules/<m>/index.ts (composição);
 * - o SDK `stripe` só é importado em modules/cobranca/infra/StripeGateway.ts (Adapter da porta PaymentGateway);
 * - /api/webhooks (webhook do Stripe, autenticado por assinatura) nunca entra na lista de CSRF de app.ts;
 * - arquivos da Captação não usam os delegates Prisma / tabelas da Chamada (ticket, service, unit, operatorDirectory).
 *
 * Todo arquivo-fonte pertence a um dono (raiz, platform ou um módulo); sem baseline: qualquer violação falha.
 * O mesmo vale no lint (no-restricted-imports em eslint.config.js, nível "error").
 * Testes (*.test.ts) e src/test/** ficam fora: podem montar cenários entre módulos.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { SCOPED_MODELS } from "./platform/tenant/tenantScope.ts";

type Owner = "root" | "platform" | "chamada" | "chamada-public" | "captacao" | "identidade" | "cobranca" | "unknown";

const SRC = join(process.cwd(), "src");

export function moduleOf(rel: string): Owner {
  if (rel === "app.ts" || rel === "index.ts") return "root";
  if (rel.startsWith("modules/chamada/public/")) return "chamada-public";
  if (rel.startsWith("modules/chamada/")) return "chamada";
  if (rel.startsWith("modules/captacao/")) return "captacao";
  if (rel.startsWith("modules/identidade/")) return "identidade";
  if (rel.startsWith("modules/cobranca/")) return "cobranca";
  if (rel.startsWith("platform/")) return "platform";
  return "unknown";
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const toRel = (full: string) => relative(SRC, full).split(sep).join("/");

const sourceFiles = walk(SRC)
  .map(toRel)
  .filter((rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts") && !rel.startsWith("test/"));

/** from "x" | import("x") | import "x" (inclusive `export ... from`, imports em várias linhas e `import type`). */
const IMPORT_RE = /\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gm;

export function importsOf(code: string): string[] {
  return [...code.matchAll(IMPORT_RE)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/** Resolve um especificador relativo para o caminho relativo a src/ (com .ts). Pacotes => null. */
export function resolveImport(fromRel: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const target = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  return /\.[cm]?[jt]s$/.test(target) ? target : `${target}.ts`;
}

const MODULE_INDEX_RE = /^modules\/[^/]+\/index\.ts$/;

export function violationOf(fromRel: string, toRel: string): string | null {
  const from = moduleOf(fromRel);
  const to = moduleOf(toRel);
  if (MODULE_INDEX_RE.test(toRel) && from !== "root") return "index de módulo fora da composição";
  if (from === "platform" && to !== "platform" && to !== "root") return "platform importa módulo";
  if (from === "chamada" && to === "captacao") return "chamada importa captacao";
  if (from === "chamada-public" && to === "captacao") return "chamada importa captacao";
  if (from === "captacao" && to === "chamada") return "captacao importa internals da chamada";
  if (from === "identidade" && to !== "identidade" && to !== "platform") return "identidade importa fora de platform";
  if (to === "identidade" && from !== "identidade" && from !== "root") return "módulo importa a identidade";
  if (from === "cobranca" && to !== "cobranca" && to !== "platform") return "cobranca importa fora de platform";
  if (to === "cobranca" && from !== "cobranca" && from !== "root") return "módulo importa a cobranca";
  return null;
}

function currentViolations(): string[] {
  const out: string[] = [];
  for (const rel of sourceFiles) {
    const code = readFileSync(join(SRC, rel), "utf8");
    for (const spec of importsOf(code)) {
      const target = resolveImport(rel, spec);
      if (!target || target.startsWith("../")) continue;
      if (violationOf(rel, target)) out.push(`${rel} -> ${target}`);
    }
  }
  return [...new Set(out)].sort();
}

/** Delegates Prisma / tabela da Chamada que a Captação não pode tocar (deve passar pela porta). */
const CHAMADA_DELEGATE_RE = /\.(ticket|service|unit|operatorDirectory)\.(?:find|create|update|upsert|delete|count|aggregate|groupBy)\w*\(|"tickets"/;

function currentDelegateUses(): string[] {
  return sourceFiles
    .filter((rel) => moduleOf(rel) === "captacao")
    .flatMap((rel) =>
      readFileSync(join(SRC, rel), "utf8")
        .split(/\r?\n/)
        .flatMap((line, i) => (CHAMADA_DELEGATE_RE.test(line) ? [`${rel}:${i + 1}`] : [])),
    )
    .map((loc) => loc.replace(/:\d+$/, ""))
    .filter((v, i, all) => all.indexOf(v) === i)
    .sort();
}

/**
 * Quem pode chamar dbUnscoped() (sem filtro de tenant): identidade/infra (login/refresh/super-admin, empresaId sempre explícito),
 * cobranca/infra (tabelas billing_* GLOBAIS da plataforma; empresaId explícito quando é de uma empresa), a infra de tenant e de db da platform e scripts (fora de src). Resolvers públicos futuros (ticket/painel/totem/agenda por id/slug)
 * entram AQUI, um a um, com revisão explícita — qualquer outro uso é falha de isolamento.
 */
export const DBUNSCOPED_ALLOWLIST: readonly string[] = [
  "modules/identidade/infra/",
  "modules/cobranca/infra/",
  "platform/tenant/",
  "platform/db/",
  // Resolver das rotas PÚBLICAS da Chamada: lê só empresaOperadoraId/isActive do recurso (totem, painel, senha, serviço, unidade) ou a empresa por slug.
  "modules/chamada/http/middleware/publicTenant.ts",
  // Resolver das rotas PÚBLICAS da Captação: só empresaOperadoraId/slug/isActive do token do agendamento (hash) ou do código curto do convite.
  "modules/captacao/http/middleware/publicTenant.ts",
  // Webhook de respostas do WhatsApp (Evolution): mesma situação do resolver público (sem empresa no contexto). A conversa é achada pela
  // chave HMAC do telefone (única entre conversas abertas, global por desenho) e TODA escrita usa a empresa da conversa travada.
  "modules/captacao/infra/hemovida/convocacaoRespostaPrisma.ts",
  // SENT da convocação (worker): a conversa é única por telefone em TODAS as empresas, então a conversa aberta da mesma chave HMAC em
  // outra empresa vira SUBSTITUIDA na mesma transação. O envio é filtrado pela empresa do contexto (explícita) e a conversa nova grava a
  // empresa/convocação do envio lido; a única escrita cross-empresa é a troca de estado das conversas abertas da mesma chave.
  "modules/captacao/infra/hemovida/convocacaoEnvioConversaPrisma.ts",
];
const DBUNSCOPED_RE = /\bdbUnscoped\b/;

export function dbUnscopedOutsideAllowlist(files: ReadonlyArray<{ rel: string; code: string }>): string[] {
  return files
    .filter(({ rel, code }) => DBUNSCOPED_RE.test(code) && !DBUNSCOPED_ALLOWLIST.some((prefix) => rel.startsWith(prefix)))
    .map(({ rel }) => rel)
    .sort();
}

/**
 * Raw SQL e tenant: `$queryRaw/$executeRaw` NÃO passam pela extensão do Prisma, então todo statement que cita uma tabela escopada
 * (SCOPED_MODELS) precisa filtrar/gravar `empresa_operadora_id` (direto, ou via join com o pai nas tabelas "via") ou carregar o marcador
 * `tenant-ok: <motivo>` (ex.: advisory lock, sem tabela). "Statement" = o template literal mais externo (com os aninhados): o SQL montado
 * em pedaços fora dele deve repetir o filtro dentro do próprio literal.
 */
const TENANT_MARKER = /tenant-ok\s*:/;
const TENANT_COLUMN = /empresa_operadora_id/;

/** Nomes físicos (@@map) das tabelas dos models escopados, lidos do schema.prisma. */
export function scopedTables(schema: string, scoped: ReadonlySet<string> = SCOPED_MODELS): string[] {
  const tables: string[] = [];
  for (const m of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const map = m[2].match(/@@map\("([^"]+)"\)/);
    if (scoped.has(m[1]) && map) tables.push(map[1]);
  }
  return tables.sort();
}

/** Texto (parte literal, sem as expressões ${...}) de cada template literal MAIS EXTERNO do código, incluindo os aninhados. */
export function outerTemplateLiterals(code: string): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = [];
  let i = 0;
  const lineAt = (pos: number) => code.slice(0, pos).split("\n").length;

  /** Consome um template a partir do '`' em `start`; devolve [texto (inclui aninhados), índice após o '`' final]. */
  function template(start: number): [string, number] {
    let text = "";
    let p = start + 1;
    while (p < code.length) {
      const ch = code[p];
      if (ch === "\\") { text += code.slice(p, p + 2); p += 2; continue; }
      if (ch === "`") return [text, p + 1];
      if (ch === "$" && code[p + 1] === "{") {
        let depth = 1;
        p += 2;
        while (p < code.length && depth > 0) {
          const c = code[p];
          if (c === "`") { const [inner, next] = template(p); text += " " + inner + " "; p = next; continue; }
          if (c === '"' || c === "'") {
            const quote = c; p++;
            while (p < code.length && code[p] !== quote) p += code[p] === "\\" ? 2 : 1;
            p++; continue;
          }
          if (c === "{") depth++;
          else if (c === "}") depth--;
          p++;
        }
        text += " ";
        continue;
      }
      text += ch;
      p++;
    }
    return [text, p];
  }

  while (i < code.length) {
    const ch = code[i];
    if (ch === "/" && code[i + 1] === "/") { while (i < code.length && code[i] !== "\n") i++; continue; }
    if (ch === "/" && code[i + 1] === "*") { const end = code.indexOf("*/", i + 2); i = end === -1 ? code.length : end + 2; continue; }
    if (ch === '"' || ch === "'") {
      const quote = ch; i++;
      while (i < code.length && code[i] !== quote && code[i] !== "\n") i += code[i] === "\\" ? 2 : 1;
      i++; continue;
    }
    if (ch === "`") { const [text, next] = template(i); out.push({ text, line: lineAt(i) }); i = next; continue; }
    i++;
  }
  return out;
}

/** Statements com tabela escopada sem `empresa_operadora_id` nem `tenant-ok`. */
export function rawSqlWithoutTenant(files: ReadonlyArray<{ rel: string; code: string }>, tables: readonly string[]): string[] {
  if (tables.length === 0) return [];
  const ref = new RegExp(String.raw`\b(?:FROM|JOIN|UPDATE|INTO)\s+"?(?:${tables.join("|")})"?(?![\w])`, "i");
  return files
    .flatMap(({ rel, code }) =>
      outerTemplateLiterals(code)
        .filter(({ text }) => ref.test(text) && !TENANT_COLUMN.test(text) && !TENANT_MARKER.test(text))
        .map(({ line }) => `${rel}:${line}`),
    )
    .sort();
}

describe("arquitetura: fronteiras entre módulos", () => {
  it("encontra os arquivos-fonte", () => {
    expect(sourceFiles).toContain("app.ts");
    expect(sourceFiles.length).toBeGreaterThan(50);
  });

  it("todo arquivo-fonte tem dono (raiz, platform ou módulo)", () => {
    expect(sourceFiles.filter((rel) => moduleOf(rel) === "unknown")).toEqual([]);
  });

  it("imports entre módulos respeitam as fronteiras", () => {
    expect(currentViolations()).toEqual([]);
  });

  it("dbUnscoped só é usado na allowlist (identidade/infra, cobranca/infra, platform/tenant|db)", () => {
    const files = sourceFiles.map((rel) => ({ rel, code: readFileSync(join(SRC, rel), "utf8") }));
    expect(dbUnscopedOutsideAllowlist(files)).toEqual([]);
  });

  it("allowlist de dbUnscoped: só os resolvers públicos da Chamada e da Captação, o webhook de respostas do WhatsApp e a abertura da conversa no SENT são arquivos de módulo de negócio permitidos", () => {
    expect(DBUNSCOPED_ALLOWLIST.filter((p) => p.startsWith("modules/") && !p.startsWith("modules/identidade/") && !p.startsWith("modules/cobranca/infra/"))).toEqual([
      "modules/chamada/http/middleware/publicTenant.ts",
      "modules/captacao/http/middleware/publicTenant.ts",
      "modules/captacao/infra/hemovida/convocacaoRespostaPrisma.ts",
      "modules/captacao/infra/hemovida/convocacaoEnvioConversaPrisma.ts",
    ]);
  });

  it("allowlist de dbUnscoped: da cobrança só a infra (diretório), nunca application/domain/http", () => {
    expect(DBUNSCOPED_ALLOWLIST.filter((p) => p.startsWith("modules/cobranca/"))).toEqual(["modules/cobranca/infra/"]);
  });

  it("sem tenant padrão embutido: DEFAULT_EMPRESA_ID/defaultEmpresa não existem mais (a empresa Padrão do barramento vem do slug)", () => {
    const offenders = sourceFiles.filter((rel) => !rel.endsWith("architecture.test.ts") && /DEFAULT_EMPRESA_ID|defaultEmpresa/.test(readFileSync(join(SRC, rel), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("allowlist de dbUnscoped acusa uso fora dela", () => {
    expect(dbUnscopedOutsideAllowlist([
      { rel: "modules/chamada/infra/Ticket.ts", code: "dbUnscoped().ticket.findMany()" },
      { rel: "modules/identidade/infra/prismaDb.ts", code: "dbUnscoped()" },
      { rel: "modules/identidade/application/Login.ts", code: "import { dbUnscoped } from 'x'" },
      { rel: "modules/cobranca/infra/prismaDb.ts", code: "dbUnscoped()" },
      { rel: "modules/cobranca/application/CatalogoService.ts", code: "dbUnscoped()" },
      { rel: "platform/tenant/tenantContext.ts", code: "dbUnscoped()" },
      { rel: "modules/captacao/infra/a.ts", code: "db()" },
    ])).toEqual(["modules/chamada/infra/Ticket.ts", "modules/cobranca/application/CatalogoService.ts", "modules/identidade/application/Login.ts"]);
  });

  it("raw SQL sobre tabela escopada cita empresa_operadora_id ou tenant-ok", () => {
    const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
    // platform/db = diagnóstico operacional SOMENTE LEITURA, deliberadamente global (só contagens; mesma exceção de dbUnscoped).
    const files = sourceFiles
      .filter((rel) => !DBUNSCOPED_ALLOWLIST.some((p) => p.startsWith("platform/") && rel.startsWith(p)))
      .map((rel) => ({ rel, code: readFileSync(join(SRC, rel), "utf8") }));
    expect(scopedTables(schema)).toEqual(
      expect.arrayContaining(["tickets", "rooms", "room_occupancies", "ticket_events", "operator_directory", "captacao_agendas", "captacao_agendamentos", "captacao_email_outbox", "captacao_global_consent_head", "captacao_agendamento_metas"]),
    );
    expect(rawSqlWithoutTenant(files, scopedTables(schema))).toEqual([]);
  });

  it("o scanner de raw SQL acusa statement sem filtro, aceita filtro/marcador e entende templates aninhados", () => {
    const tables = ["tickets", "room_occupancies"];
    const bad = 'await db().$queryRaw`SELECT * FROM "tickets" WHERE id = ${id}`;';
    const good = 'await db().$queryRaw`SELECT * FROM tickets WHERE empresa_operadora_id = ${e} AND id = ${id}`;';
    const marked = 'await tx.$executeRaw`/* tenant-ok: advisory lock */ SELECT pg_advisory_xact_lock(${n}) FROM tickets`;';
    const nested = 'const q = Prisma.sql`SELECT 1 FROM tickets t WHERE ${join([Prisma.sql`t.empresa_operadora_id = ${e}`, Prisma.sql`x = ${"a`b"}`])}`;';
    const split = 'const a = Prisma.sql`SELECT 1 FROM tickets t`; const b = Prisma.sql`t.empresa_operadora_id = ${e}`;';
    const other = 'await db().$queryRaw`SELECT 1 FROM unrelated_table`; // FROM tickets (comentário)';
    const viaTable = 'await db().$queryRaw`DELETE FROM "room_occupancies" o WHERE ${x}`;';
    const got = rawSqlWithoutTenant(
      [bad, good, marked, nested, split, other, viaTable].map((code, i) => ({ rel: `f${i}.ts`, code })),
      tables,
    );
    expect(got).toEqual(["f0.ts:1", "f4.ts:1", "f6.ts:1"]);
  });

  it("scopedTables lê o @@map dos models escopados", () => {
    const schema = 'model Ticket {\n  id Int\n  @@map("tickets")\n}\nmodel Other {\n  @@map("others")\n}\n';
    expect(scopedTables(schema, new Set(["Ticket"]))).toEqual(["tickets"]);
  });

  it("Captação não usa delegates Prisma nem tabelas da Chamada", () => {
    expect(currentDelegateUses()).toEqual([]);
  });
});

describe("arquitetura: classificador e parser de imports", () => {
  it("classifica os caminhos", () => {
    expect(moduleOf("app.ts")).toBe("root");
    expect(moduleOf("platform/db/prisma.ts")).toBe("platform");
    expect(moduleOf("modules/chamada/public/index.ts")).toBe("chamada-public");
    expect(moduleOf("modules/chamada/infra/Ticket.ts")).toBe("chamada");
    expect(moduleOf("modules/captacao/http/middleware/guards.ts")).toBe("captacao");
    expect(moduleOf("index.ts")).toBe("root");
    expect(moduleOf("modules/captacao/infra/emailWorker.ts")).toBe("captacao");
    expect(moduleOf("modules/identidade/infra/PrismaUsuarioRepository.ts")).toBe("identidade");
    expect(moduleOf("modules/cobranca/infra/PrismaCatalogoRepository.ts")).toBe("cobranca");
    expect(moduleOf("modules/cobranca/index.ts")).toBe("cobranca");
    expect(moduleOf("services/Ticket.ts")).toBe("unknown");
  });

  it("lê imports estáticos, multilinha, type, reexport, side-effect e dinâmicos", () => {
    const code = [
      'import { a } from "./a.ts";',
      "import {",
      "  b,",
      '} from "../b";',
      'import type { C } from "./c.ts";',
      'export { d } from "./d.ts";',
      'import "./e.ts";',
      'const f = await import("./f.ts");',
      'import x from "hono";',
    ].join("\n");
    expect(importsOf(code).sort()).toEqual(["./a.ts", "../b", "./c.ts", "./d.ts", "./e.ts", "./f.ts", "hono"].sort());
  });

  it("resolve relativo (com/sem extensão) e ignora pacotes", () => {
    expect(resolveImport("services/x.ts", "../lib/dateUtils")).toBe("lib/dateUtils.ts");
    expect(resolveImport("modules/captacao/application/a.ts", "../../chamada/public/index.ts")).toBe("modules/chamada/public/index.ts");
    expect(resolveImport("app.ts", "hono")).toBeNull();
  });

  it("aplica as regras", () => {
    expect(violationOf("platform/http/a.ts", "modules/chamada/infra/b.ts")).not.toBeNull();
    expect(violationOf("modules/chamada/infra/a.ts", "modules/captacao/infra/b.ts")).not.toBeNull();
    expect(violationOf("modules/captacao/infra/a.ts", "modules/chamada/infra/b.ts")).not.toBeNull();
    expect(violationOf("modules/captacao/infra/a.ts", "modules/chamada/public/index.ts")).toBeNull();
    expect(violationOf("modules/captacao/infra/a.ts", "platform/db/prisma.ts")).toBeNull();
    expect(violationOf("modules/chamada/http/a.ts", "modules/chamada/index.ts")).not.toBeNull();
    expect(violationOf("app.ts", "modules/chamada/index.ts")).toBeNull();
    expect(violationOf("index.ts", "modules/captacao/index.ts")).toBeNull();
    // identidade só importa platform; ninguém (exceto a composição) importa a identidade
    expect(violationOf("modules/identidade/infra/a.ts", "platform/db/prisma.ts")).toBeNull();
    expect(violationOf("modules/identidade/application/a.ts", "modules/identidade/domain/b.ts")).toBeNull();
    expect(violationOf("modules/identidade/application/a.ts", "modules/chamada/infra/b.ts")).not.toBeNull();
    expect(violationOf("modules/identidade/application/a.ts", "modules/chamada/public/index.ts")).not.toBeNull();
    expect(violationOf("modules/identidade/application/a.ts", "modules/captacao/infra/b.ts")).not.toBeNull();
    expect(violationOf("modules/chamada/infra/a.ts", "modules/identidade/domain/b.ts")).not.toBeNull();
    expect(violationOf("modules/captacao/infra/a.ts", "modules/identidade/domain/b.ts")).not.toBeNull();
    expect(violationOf("platform/auth/a.ts", "modules/identidade/domain/b.ts")).not.toBeNull();
    expect(violationOf("app.ts", "modules/identidade/index.ts")).toBeNull();
    expect(violationOf("modules/chamada/http/a.ts", "modules/identidade/index.ts")).not.toBeNull();
    // cobranca só importa platform; ninguém (exceto a composição) importa a cobranca
    expect(violationOf("modules/cobranca/infra/a.ts", "platform/db/prisma.ts")).toBeNull();
    expect(violationOf("modules/cobranca/application/a.ts", "modules/cobranca/domain/b.ts")).toBeNull();
    expect(violationOf("modules/cobranca/application/a.ts", "modules/chamada/infra/b.ts")).not.toBeNull();
    expect(violationOf("modules/cobranca/application/a.ts", "modules/chamada/public/index.ts")).not.toBeNull();
    expect(violationOf("modules/cobranca/application/a.ts", "modules/captacao/infra/b.ts")).not.toBeNull();
    expect(violationOf("modules/cobranca/application/a.ts", "modules/identidade/domain/b.ts")).not.toBeNull();
    expect(violationOf("modules/chamada/infra/a.ts", "modules/cobranca/domain/b.ts")).not.toBeNull();
    expect(violationOf("modules/captacao/infra/a.ts", "modules/cobranca/domain/b.ts")).not.toBeNull();
    expect(violationOf("modules/identidade/application/a.ts", "modules/cobranca/domain/b.ts")).not.toBeNull();
    expect(violationOf("platform/auth/a.ts", "modules/cobranca/domain/b.ts")).not.toBeNull();
    expect(violationOf("app.ts", "modules/cobranca/index.ts")).toBeNull();
    expect(violationOf("index.ts", "modules/cobranca/index.ts")).toBeNull();
    expect(violationOf("modules/chamada/http/a.ts", "modules/cobranca/index.ts")).not.toBeNull();
  });

  it("detecta delegate da Chamada", () => {
    expect(CHAMADA_DELEGATE_RE.test("await tx.ticket.findUnique({")).toBe(true);
    expect(CHAMADA_DELEGATE_RE.test('UPDATE "tickets" SET')).toBe(true);
    expect(CHAMADA_DELEGATE_RE.test("db().unit.findMany(")).toBe(true);
    expect(CHAMADA_DELEGATE_RE.test("row.service.name")).toBe(false);
  });
});

describe("cobrança: pontos de registro da platform", () => {
  /** Só a composição da cobrança registra gate, entitlements e hook de empresa (os demais módulos só CONSULTAM a porta). */
  const REGISTRADORES = /\b(registerAccessGate|registerEntitlementPort|registerEmpresaLifecycle)\s*\(/;

  it("registerAccessGate/registerEntitlementPort/registerEmpresaLifecycle só em modules/cobranca/index.ts (e na própria porta)", () => {
    const donos = sourceFiles
      .filter((rel) => REGISTRADORES.test(readFileSync(join(SRC, rel), "utf8")))
      .filter((rel) => rel !== "modules/cobranca/index.ts" && !rel.startsWith("platform/billing/"));
    expect(donos).toEqual([]);
  });

  it("o authMiddleware consulta o gate (e o super-admin não passa por ele: ver authMiddleware.billing.test.ts)", () => {
    const code = readFileSync(join(SRC, "platform/auth/authMiddleware.ts"), "utf8");
    expect(code).toMatch(/checkAccess\(/);
    expect(code.indexOf("checkAccess(")).toBeLessThan(code.indexOf("runWithTenant(empresaId"));
  });

  it("platform/billing não importa módulos nem o Prisma (a porta é pura)", () => {
    const viol = sourceFiles
      .filter((rel) => rel.startsWith("platform/billing/"))
      .flatMap((rel) => importsOf(readFileSync(join(SRC, rel), "utf8")).filter((spec) => /modules\/|prisma/.test(spec)).map((spec) => `${rel} -> ${spec}`));
    expect(viol).toEqual([]);
  });
});

describe("cobrança: SDK do Stripe e webhook", () => {
  /** Único arquivo de produção que pode importar o SDK. */
  const STRIPE_GATEWAY = "modules/cobranca/infra/StripeGateway.ts";
  const isStripeSdk = (spec: string) => spec === "stripe" || spec.startsWith("stripe/");

  function stripeImportsOutsideGateway(files: ReadonlyArray<{ rel: string; code: string }>): string[] {
    return files.filter(({ rel, code }) => rel !== STRIPE_GATEWAY && importsOf(code).some(isStripeSdk)).map(({ rel }) => rel).sort();
  }

  it("só o StripeGateway importa o SDK do Stripe (e ele de fato o importa)", () => {
    const files = sourceFiles.map((rel) => ({ rel, code: readFileSync(join(SRC, rel), "utf8") }));
    expect(stripeImportsOutsideGateway(files)).toEqual([]);
    expect(files.find((f) => f.rel === STRIPE_GATEWAY)?.code).toMatch(/from "stripe"/);
  });

  it("o scanner acusa import do SDK fora do gateway (import, import type, subcaminho e dinâmico)", () => {
    const got = stripeImportsOutsideGateway([
      { rel: "modules/cobranca/application/a.ts", code: 'import Stripe from "stripe";' },
      { rel: "modules/chamada/b.ts", code: "import type { Stripe } from 'stripe';" },
      { rel: "platform/c.ts", code: 'import x from "stripe/cjs/stripe.core";' },
      { rel: "app.ts", code: 'const s = await import("stripe");' },
      { rel: "modules/cobranca/infra/StripeGateway.ts", code: 'import Stripe from "stripe";' },
      { rel: "modules/cobranca/infra/ok.ts", code: 'import x from "./stripeModelos.ts"; import y from "stripe-fake-lib";' },
    ]);
    expect(got).toEqual(["app.ts", "modules/chamada/b.ts", "modules/cobranca/application/a.ts", "platform/c.ts"]);
  });

  it("app.ts: /api/webhooks fica FORA do csrfOriginGuard e monta o webhook sem authMiddleware", () => {
    const app = readFileSync(join(SRC, "app.ts"), "utf8");
    const csrfPrefixes = [...app.matchAll(/app\.use\(\s*"([^"]+)"\s*,\s*csrfOriginGuard\s*\)/g)].map((m) => m[1]);
    expect(csrfPrefixes.length).toBeGreaterThan(3);
    expect(csrfPrefixes.filter((p) => p.startsWith("/api/webhooks") || p === "/api/*" || p === "*")).toEqual([]);
    expect(app).toMatch(/app\.route\("\/api\/webhooks\/stripe", cobranca\.routers\.webhookStripe\)/);
    expect(app).not.toMatch(/app\.use\("\/api\/webhooks[^)]*authMiddleware/);
  });

  it("app.ts: /api/webhooks/evolution (respostas do WhatsApp) montado logo após o Stripe, sem authMiddleware e fora do CSRF", () => {
    const app = readFileSync(join(SRC, "app.ts"), "utf8");
    const evolution = app.indexOf('app.route("/api/webhooks/evolution", captacao.routers.webhookWhatsapp)');
    expect(evolution).toBeGreaterThan(app.indexOf('app.route("/api/webhooks/stripe"'));
    expect(app.indexOf("app.route(", app.indexOf('app.route("/api/webhooks/stripe"') + 1)).toBe(evolution);
    expect(app).not.toMatch(/app\.use\("\/api\/webhooks\/evolution[^)]*(authMiddleware|csrfOriginGuard)/);
    const route = readFileSync(join(SRC, "modules/captacao/http/routes/whatsappWebhook.ts"), "utf8");
    expect(importsOf(route).filter((spec) => /authMiddleware|originGuard/.test(spec))).toEqual([]);
  });
});
