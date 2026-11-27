/**
 * Fronteiras entre módulos (lido do código-fonte, sem executar nada):
 * - platform/** (infra comum: db, http, auth, mail) não importa modules/**;
 * - modules/chamada/** não importa modules/captacao/**;
 * - modules/captacao/** só importa da Chamada via modules/chamada/public/** (Facade/Port);
 * - só src/app.ts e src/index.ts importam modules/<m>/index.ts (composição);
 * - arquivos da Captação não usam os delegates Prisma / tabelas da Chamada (ticket, service, unit, operatorDirectory).
 *
 * Enquanto a reorganização em pastas não termina, os arquivos ainda nos caminhos antigos são classificados
 * por nome (ver `moduleOf`). As violações conhecidas ficam em BASELINE_* e o teste exige igualdade: violação nova
 * falha, e violação corrigida obriga a tirar da baseline.
 * Testes (*.test.ts) e src/test/** ficam fora: podem montar cenários entre módulos.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

type Owner = "root" | "platform" | "chamada" | "chamada-public" | "captacao";

const SRC = join(process.cwd(), "src");

/** Caminhos antigos que já são infra comum (viram src/platform/**). */
const LEGACY_PLATFORM = new Set(["lib/prisma.ts", "services/mailer.ts"]);
/** Caminhos antigos da Captação cujo nome não contém "captacao". */
const LEGACY_CAPTACAO = new Set(["services/emailWorker.ts", "services/emailTemplates.ts"]);

export function moduleOf(rel: string): Owner {
  if (rel === "app.ts" || rel === "index.ts") return "root";
  if (rel.startsWith("modules/chamada/public/")) return "chamada-public";
  if (rel.startsWith("modules/chamada/")) return "chamada";
  if (rel.startsWith("modules/captacao/")) return "captacao";
  if (rel.startsWith("platform/")) return "platform";
  // Caminhos antigos (pré-módulos)
  if (LEGACY_PLATFORM.has(rel) || rel.startsWith("utils/")) return "platform";
  if (LEGACY_CAPTACAO.has(rel) || /captacao/i.test(posix.basename(rel))) return "captacao";
  return "chamada";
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

/** Violações conhecidas (caminhos atuais). Esvaziar conforme a reorganização avança. */
const BASELINE_IMPORTS: string[] = [
  "controllers/captacaoAdmin.ts -> lib/utils.ts",
  "services/captacaoAgendaAdmin.ts -> models/Service.ts",
  "services/captacaoAgendaAdmin.ts -> models/Unit.ts",
  "services/captacaoAgendaAdmin.ts -> services/TicketService.ts",
  "services/captacaoAgendaAdmin.ts -> shared/types.ts",
  "services/captacaoConsentGlobal.ts -> models/OperatorDirectory.ts",
  "utils/requireAdmin.ts -> lib/utils.ts",
];

const BASELINE_DELEGATES: string[] = [
  "models/CaptacaoAgenda.ts",
  "models/CaptacaoAgendamento.ts",
  "services/captacaoAgendaAdmin.ts",
];

describe("arquitetura: fronteiras entre módulos", () => {
  it("encontra os arquivos-fonte", () => {
    expect(sourceFiles).toContain("app.ts");
    expect(sourceFiles.length).toBeGreaterThan(50);
  });

  it("imports entre módulos respeitam as fronteiras (fora a baseline)", () => {
    expect(currentViolations()).toEqual([...BASELINE_IMPORTS].sort());
  });

  it("Captação não usa delegates Prisma nem tabelas da Chamada (fora a baseline)", () => {
    expect(currentDelegateUses()).toEqual([...BASELINE_DELEGATES].sort());
  });
});

describe("arquitetura: classificador e parser de imports", () => {
  it("classifica caminhos novos e antigos", () => {
    expect(moduleOf("app.ts")).toBe("root");
    expect(moduleOf("platform/db/prisma.ts")).toBe("platform");
    expect(moduleOf("modules/chamada/public/index.ts")).toBe("chamada-public");
    expect(moduleOf("modules/chamada/infra/Ticket.ts")).toBe("chamada");
    expect(moduleOf("modules/captacao/http/captacaoAuth.ts")).toBe("captacao");
    expect(moduleOf("utils/requireAdmin.ts")).toBe("platform");
    expect(moduleOf("lib/prisma.ts")).toBe("platform");
    expect(moduleOf("services/emailWorker.ts")).toBe("captacao");
    expect(moduleOf("models/CaptacaoAgenda.ts")).toBe("captacao");
    expect(moduleOf("models/Ticket.ts")).toBe("chamada");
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
  });

  it("detecta delegate da Chamada", () => {
    expect(CHAMADA_DELEGATE_RE.test("await tx.ticket.findUnique({")).toBe(true);
    expect(CHAMADA_DELEGATE_RE.test('UPDATE "tickets" SET')).toBe(true);
    expect(CHAMADA_DELEGATE_RE.test("db().unit.findMany(")).toBe(true);
    expect(CHAMADA_DELEGATE_RE.test("row.service.name")).toBe(false);
  });
});
