/**
 * Referências de tenant em ESCRITAS (heurística documentada; lê o código-fonte, não executa nada).
 *
 * Contexto: só `user_roles` e `tickets.priority_type` têm FK composta com a empresa; nas demais tabelas as FKs são simples (id) e o
 * Postgres aceitaria um id de relação de OUTRA empresa. A proteção é aplicativa: `assertTenantRefs`/`requireInTenant` (Chamada) e as
 * checagens por `findById` escopado / `assertServiceBelongsToUnit` / `assert*InTenant` (Captação). Este teste tenta impedir que uma
 * escrita nova grave um id de relação vindo do cliente sem passar por uma checagem.
 *
 * Dois níveis (nenhum é exaustivo — ver LIMITES):
 *  1. INVENTÁRIO de campos `*Id`/`*Ids` nos schemas zod de entrada da Captação: todo campo precisa estar registrado em ZOD_REF_FIELDS com o
 *     arquivo/marcador que o valida (ou `readOnlyFilter`, quando só filtra uma leitura já escopada por db()). Campo novo => falha até alguém
 *     decidir e registrar a checagem; o marcador registrado precisa existir no arquivo indicado.
 *  2. ARQUIVOS de escrita (Chamada e Captação, camadas http/application/infra): se o arquivo faz create/update/upsert com chave de relação
 *     (campos `<rel>Id` para models com tenant, derivados do schema Prisma) FORA do `where`, ele precisa conter um marcador de checagem
 *     (TENANT_CHECK_MARKERS) ou estar em WRITE_FILE_ALLOWLIST com o motivo (id vem de linha já lida no tenant, do contexto, de rota
 *     que resolve o tenant pelo próprio recurso, etc.).
 *
 * LIMITES (registrados de propósito): a checagem do nível 2 é por ARQUIVO (um marcador qualquer no arquivo satisfaz; não prova que cada
 * campo foi checado), não segue chamadas entre arquivos e não enxerga ids montados dinamicamente (spread de `body`). O nível 1 cobre o
 * que é validado por zod na Captação; a Chamada valida o corpo à mão (sem zod), então só o nível 2 a alcança. Revisão humana continua
 * necessária para escritas fora desses padrões. `responsibleUserId` (campanha) é um id de usuário do authz externo/identidade, sem
 * tabela de relação aqui: está registrado como `external` (sem checagem de tenant no banco local) — ver docs/captacao.md.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { TENANT_SCOPE } from "./platform/tenant/tenantScope.ts";

const SRC = join(process.cwd(), "src");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const full = join(dir, n);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
const rel = (full: string) => relative(SRC, full).split(sep).join("/");
const read = (r: string) => readFileSync(join(SRC, r), "utf8");
const stripComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const files = walk(SRC)
  .map(rel)
  .filter((r) => r.endsWith(".ts") && !r.endsWith(".test.ts") && !r.startsWith("test/"));

// ─── Nível 1: inventário dos campos de relação nos schemas zod da Captação ───────────────────────────────────────────────────────────
type ZodRef = { marker: RegExp; in: string } | { readOnlyFilter: true } | { external: string };

/** Chave = `<arquivo de domínio>:<campo>`. `in` = arquivo que valida; `marker` = trecho que precisa existir nele. */
const ZOD_REF_FIELDS: Record<string, ZodRef> = {
  "modules/captacao/domain/captacao.ts:unitId": { in: "modules/captacao/application/captacaoAgendaAdmin.ts", marker: /chamada\.findUnit\(/ },
  "modules/captacao/domain/captacao.ts:serviceId": { in: "modules/captacao/application/captacaoAgendaAdmin.ts", marker: /chamada\.findService\(/ },
  "modules/captacao/domain/captacaoCampanha.ts:actionTypeId": { in: "modules/captacao/application/captacaoCampanhaAdmin.ts", marker: /CaptacaoTipoAcaoModel\.findById\(actionTypeId/ },
  "modules/captacao/domain/captacaoCampanha.ts:unitId": { in: "modules/captacao/application/captacaoCampanhaAdmin.ts", marker: /assertServiceBelongsToUnit\(/ },
  "modules/captacao/domain/captacaoCampanha.ts:serviceId": { in: "modules/captacao/application/captacaoCampanhaAdmin.ts", marker: /assertServiceBelongsToUnit\(/ },
  "modules/captacao/domain/captacaoCampanha.ts:partnerId": { in: "modules/captacao/application/captacaoCampanhaAdmin.ts", marker: /CaptacaoParceiroModel\.findById\(partnerId/ },
  "modules/captacao/domain/captacaoCampanha.ts:responsibleUserId": { external: "id de usuário do authz externo; sem tabela local para checar o tenant (risco registrado)" },
  "modules/captacao/domain/convocacaoAutomatica.ts:agendaId": { in: "modules/captacao/application/captacaoConvocacaoAutomaticaAdmin.ts", marker: /agendaConvocavel\.exigir\(currentEmpresaId\(\)/ },
  "modules/captacao/domain/captacaoPagina.ts:serviceIds": { in: "modules/captacao/application/captacaoPaginaAdmin.ts", marker: /assertServicesInTenant\(/ },
};

describe("refs de tenant: inventário de campos de relação nos schemas zod da Captação", () => {
  // chave `*Id`/`*Ids` com validador zod (positiveInt/bodyId/queryId/opt(...)/z.number/z.array) — tipos TS (`campo: number;`) não casam
  const ZOD_REF = /^\s*(\w+Ids?)\s*:\s*(?:opt\(\s*)?(?:positiveInt|bodyId|queryId|z\.(?:number|array))/gm;
  const domainFiles = files.filter((r) => r.startsWith("modules/captacao/domain/"));
  const found = new Set<string>();
  for (const f of domainFiles) for (const m of stripComments(read(f)).matchAll(ZOD_REF)) found.add(`${f}:${m[1]}`);

  it("todo campo *Id/*Ids de entrada está registrado (campo novo exige decidir e registrar a checagem de tenant)", () => {
    expect([...found].filter((k) => !(k in ZOD_REF_FIELDS))).toEqual([]);
  });

  it("não sobra registro obsoleto", () => {
    expect(Object.keys(ZOD_REF_FIELDS).filter((k) => !found.has(k))).toEqual([]);
  });

  it.each(Object.entries(ZOD_REF_FIELDS))("%s: o marcador de checagem existe no arquivo indicado", (_key, ref) => {
    if ("readOnlyFilter" in ref || "external" in ref) return;
    expect(stripComments(read(ref.in))).toMatch(ref.marker);
  });
});

// ─── Nível 2: arquivos de escrita com chave de relação ───────────────────────────────────────────────────────────────────────────────
/** `<rel>Id` de models com tenant cuja relação `<rel>` aponta para outro model com tenant (derivado do schema; ex.: unitId, serviceId, roomId). */
function relationIdFields(): Set<string> {
  const out = new Set<string>();
  for (const m of Prisma.dmmf.datamodel.models) {
    if (!TENANT_SCOPE[m.name] || TENANT_SCOPE[m.name].kind === "global") continue;
    const scalars = new Set(m.fields.filter((f) => f.kind !== "object").map((f) => f.name));
    for (const f of m.fields) {
      if (f.kind !== "object" || !scalars.has(`${f.name}Id`)) continue;
      const target = TENANT_SCOPE[f.type];
      if (!target || target.kind === "global") continue; // empresaOperadora é do contexto, não do corpo
      out.add(`${f.name}Id`);
    }
  }
  return out;
}

const TENANT_CHECK_MARKERS =
  /assertTenantRefs\(|requireInTenant\(|assertServiceBelongsToUnit\(|assertServicesInTenant\(|assertPartnerUsable\(|usableActionTypeCode\(|requireAgenda\(|requireCampaign\(|withLockedAgenda\(|\.findById\(|chamada\.find(?:Unit|Service)\(/;

/** Escritas cujo id de relação NÃO vem do corpo/rota do cliente sem checagem. Chave = arquivo; valor = por que é seguro. */
const INFRA_ROW_IDS = "infra de persistência: recebe ids de linhas JÁ lidas/travadas no tenant pela camada application (que valida via findById escopado)";
const FROM_AUTH = "userId vem do AuthContext (token), nunca do corpo";
const WRITE_FILE_ALLOWLIST: Record<string, string> = {
  "modules/captacao/application/captacaoConsentSeed.ts": FROM_AUTH,
  "modules/captacao/infra/CaptacaoGlobalConsent.ts": FROM_AUTH,
  "modules/captacao/infra/CaptacaoPaginaAgendamento.ts": FROM_AUTH,
  "modules/captacao/infra/CaptacaoNotificacaoInterna.ts": `${FROM_AUTH}; updatedBy/createdBy são só o operador (sem relação)`,
  "modules/captacao/infra/CaptacaoNotificacaoWhatsapp.ts": `${FROM_AUTH}; updatedBy/createdBy são só o operador (sem relação)`,
  "modules/captacao/infra/CaptacaoConvocacaoAutomatica.ts": `${FROM_AUTH}; updatedBy é só o operador (sem relação)`,
  "modules/captacao/infra/CaptacaoAgenda.ts": INFRA_ROW_IDS,
  "modules/captacao/infra/CaptacaoAgendamento.ts": INFRA_ROW_IDS,
  "modules/captacao/infra/CaptacaoAuditLog.ts": `${INFRA_ROW_IDS}; auditoria grava ids de linhas já resolvidas`,
  "modules/captacao/infra/CaptacaoCampanhaMeta.ts": INFRA_ROW_IDS,
  "modules/captacao/infra/CaptacaoEmailOutbox.ts": INFRA_ROW_IDS,
  "modules/captacao/infra/CaptacaoQuestionario.ts": INFRA_ROW_IDS,
  "modules/captacao/infra/hemovida/HemovidaConvocacaoRepository.ts":
    "convocacaoId é o da convocação criada na MESMA transação (nunca do corpo); criadoPorUserId vem do AuthContext (token)",
  "modules/captacao/infra/hemovida/convocacaoEnvioConversaPrisma.ts":
    "SENT da convocação: empresaOperadoraId é a do contexto do worker e convocacaoId/registro/telefoneChave vêm do envio lido na MESMA transação (filtrado por id + empresa + SENDING); envioId é o do próprio envio; nunca de entrada externa",
  "modules/captacao/infra/hemovida/convocacaoRespostaPrisma.ts":
    "webhook de respostas: empresaOperadoraId/convocacaoId/conversaId vêm da conversa TRAVADA (FOR UPDATE) na mesma transação, achada pela chave HMAC do telefone; nunca do corpo do webhook",
  "modules/chamada/application/TicketService.ts":
    "ids (serviço/unidade/totem) validados no tenant por parsePublicTicketRequest (db().x.findUnique escopado) e, no check-in, vêm de agenda/agendamento já lidos no tenant; o workflow é buscado por db() escopado",
  "modules/chamada/application/TicketStepAdminService.ts": "roomId/ticketId vêm da senha lida por db() escopado (nunca do corpo)",
};

function skipBalanced(code: string, open: number): number {
  const pair: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (pair[ch]) stack.push(pair[ch]);
    else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return code.length - 1;
}

/** Argumentos de cada chamada de escrita do Prisma, sem os blocos `where: {...}` (filtro não grava). */
export function writeCallArgs(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/\.(?:create|createMany|createManyAndReturn|update|updateMany|upsert)\s*\(/g)) {
    const open = m.index! + m[0].length - 1;
    let args = code.slice(open, skipBalanced(code, open) + 1);
    for (let w = args.search(/\bwhere\s*:\s*\{/); w !== -1; w = args.search(/\bwhere\s*:\s*\{/)) {
      args = args.slice(0, w) + args.slice(skipBalanced(args, args.indexOf("{", w)) + 1);
    }
    out.push(args);
  }
  return out;
}

export function relationKeysWritten(code: string, fields: Set<string>): string[] {
  const hit = new Set<string>();
  for (const args of writeCallArgs(code)) {
    for (const f of fields) if (new RegExp(`\\b${f}\\b\\s*(?::|,|\\})`).test(args)) hit.add(f);
  }
  return [...hit];
}

describe("refs de tenant: escritas da Chamada/Captação com id de relação passam por uma checagem", () => {
  const fields = relationIdFields();
  const LAYER = /^modules\/(?:chamada|captacao)\/(?:http|application|infra)\//;
  const writers = files
    .filter((r) => LAYER.test(r))
    .map((r) => ({ r, code: stripComments(read(r)) }))
    .map((x) => ({ ...x, keys: relationKeysWritten(x.code, fields) }))
    .filter((x) => x.keys.length > 0);

  it("o conjunto de campos de relação derivado do schema é o esperado (sanidade da heurística)", () => {
    for (const f of ["unitId", "serviceId", "roomId", "totemId", "workflowId", "agendaId", "campanhaId"]) expect(fields.has(f), f).toBe(true);
    expect(fields.has("empresaOperadoraId")).toBe(false);
  });

  it("a heurística detecta o padrão (autoteste)", () => {
    expect(relationKeysWritten("db().ticket.create({ data: { serviceId: body.service_id } })", fields)).toEqual(["serviceId"]);
    expect(relationKeysWritten("db().ticket.updateMany({ where: { serviceId }, data: { status: 'x' } })", fields)).toEqual([]);
    expect(relationKeysWritten("db().room.create({ data: { unitId, name } })", fields)).toEqual(["unitId"]);
  });

  it("escrita sem checagem seria reprovada (autoteste do marcador)", () => {
    const bad = "export const x = (b) => db().room.create({ data: { unitId: b.unit_id, name: b.name } });";
    expect(relationKeysWritten(bad, fields)).toEqual(["unitId"]);
    expect(TENANT_CHECK_MARKERS.test(bad)).toBe(false);
    expect(TENANT_CHECK_MARKERS.test(`await assertTenantRefs({ unit: [b.unit_id] }); ${bad}`)).toBe(true);
  });

  it.each(writers.map((w) => [w.r, w.keys.join(", ")]))("%s (grava: %s) tem checagem de tenant ou está na allowlist", (r) => {
    const w = writers.find((x) => x.r === r)!;
    if (r in WRITE_FILE_ALLOWLIST) return;
    expect(TENANT_CHECK_MARKERS.test(w.code), `${r} grava ids de relação sem assertTenantRefs/requireInTenant/checagem equivalente`).toBe(true);
  });

  it("a allowlist não tem entrada obsoleta", () => {
    for (const r of Object.keys(WRITE_FILE_ALLOWLIST)) expect(writers.some((w) => w.r === r), r).toBe(true);
  });
});
