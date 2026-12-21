import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Prisma } from "@prisma/client";
import { CAPTACAO_SCOPED_MODELS, CHAMADA_SCOPED_MODELS, SCOPED_MODELS, TENANT_SCOPE, TenantScopeError, scopeArgs, tenantFilter } from "./tenantScope.ts";

const models = Prisma.dmmf.datamodel.models;
const schema = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");

/** O dmmf de runtime não traz obrigatoriedade/lista: lê a linha do campo no schema (`campo  Tipo`, sem `?` nem `[]`). */
function relationIsRequiredSingular(model: string, field: string, type: string): boolean {
  const block = schema.match(new RegExp(String.raw`^model ${model} \{([\s\S]*?)^\}`, "m"))?.[1] ?? "";
  return new RegExp(String.raw`^\s*${field}\s+${type}(\s|$)`, "m").test(block);
}

describe("TENANT_SCOPE x schema (dmmf)", () => {
  it("TODO model do schema está classificado (e não sobra entrada órfã)", () => {
    const names = models.map((m) => m.name).sort();
    expect(Object.keys(TENANT_SCOPE).sort()).toEqual(names);
  });

  it("direct => o model tem a coluna empresaOperadoraId; model com a coluna nunca é global", () => {
    for (const m of models) {
      const hasColumn = m.fields.some((f) => f.name === "empresaOperadoraId");
      const entry = TENANT_SCOPE[m.name];
      if (entry.kind === "direct") expect(hasColumn, m.name).toBe(true);
      if (hasColumn) expect(entry.kind, m.name).not.toBe("global");
      if (entry.kind === "global") expect(entry.reason.length, m.name).toBeGreaterThan(5);
    }
  });

  it("via => relação obrigatória, singular, para o pai declarado; a cadeia termina num model direct", () => {
    for (const m of models) {
      const entry = TENANT_SCOPE[m.name];
      if (entry.kind !== "via") continue;
      const field = m.fields.find((f) => f.name === entry.relation);
      expect(field, `${m.name}.${entry.relation}`).toBeDefined();
      expect(field!.kind).toBe("object");
      expect(relationIsRequiredSingular(m.name, entry.relation, entry.parent), `${m.name}.${entry.relation} deve ser obrigatória e singular`).toBe(true);
      expect(field!.type).toBe(entry.parent);

      let cur = entry;
      for (let i = 0; i < 10 && cur.kind === "via"; i++) cur = TENANT_SCOPE[cur.parent] as typeof entry;
      expect(cur.kind, `${m.name} deve terminar em direct`).toBe("direct");
    }
  });

  it("a Chamada inteira está escopada: todo model da Chamada classificado direct/via está em SCOPED_MODELS (fatia 4)", () => {
    const chamada = Object.keys(TENANT_SCOPE).filter((n) => !/^(Captacao|Hemovida|Billing|User|Role|UserRole|UserPermissionOverride|RefreshToken|RolePermission|AuthAuditLog|EmpresaOperadora|Permission)/.test(n));
    expect(chamada.sort()).toEqual([...CHAMADA_SCOPED_MODELS].sort());
    for (const name of CHAMADA_SCOPED_MODELS) expect(SCOPED_MODELS.has(name), name).toBe(true);
  });

  it("a Captação inteira está escopada: todo model Captacao*/Hemovida* não-global está em SCOPED_MODELS, e só o catálogo de ações, o espelho de doadores e o bloqueio/inbox do WhatsApp do Hemovida são globais (fatia 5)", () => {
    const captacao = Object.keys(TENANT_SCOPE).filter((n) => n.startsWith("Captacao") || n.startsWith("Hemovida"));
    const globals = captacao.filter((n) => TENANT_SCOPE[n].kind === "global");
    // O espelho de doadores do Hemovida (e o estado/log do sync dele) é base compartilhada: global, sem empresa_operadora_id.
    // O bloqueio de contato (opt-out vale para todas as empresas) e o inbox do webhook (dedupe por hash) também (20261225000001).
    expect(globals).toEqual([
      "CaptacaoAuditAction", "HemovidaBloqueioContato", "HemovidaWhatsappInbox", "HemovidaDoadorEspelho", "HemovidaDoadorSyncEstado",
      "HemovidaDoadorSyncExecucao",
    ]);
    for (const name of globals.filter((n) => n.startsWith("Hemovida"))) {
      expect(models.find((m) => m.name === name)!.fields.some((f) => f.name === "empresaOperadoraId"), name).toBe(false);
    }
    expect(captacao.filter((n) => !globals.includes(n)).sort()).toEqual([...CAPTACAO_SCOPED_MODELS].sort());
    for (const name of CAPTACAO_SCOPED_MODELS) expect(SCOPED_MODELS.has(name), name).toBe(true);
    expect(SCOPED_MODELS.has("CaptacaoAuditAction")).toBe(false);
  });

  it("a cobrança inteira é GLOBAL (billing_*: empresa explícita no repositório, dbUnscoped só em cobranca/infra) e fora de SCOPED_MODELS", () => {
    const billing = Object.keys(TENANT_SCOPE).filter((n) => n.startsWith("Billing"));
    expect(billing.sort()).toEqual([
      "BillingAuditLog", "BillingConta", "BillingInvoice", "BillingModule", "BillingModulePrice", "BillingRegua", "BillingStateHistory", "BillingStripeEvent",
      "BillingSubscription", "BillingSubscriptionItem",
    ]);
    for (const name of billing) {
      expect(TENANT_SCOPE[name].kind, name).toBe("global");
      expect(SCOPED_MODELS.has(name), name).toBe(false);
      // a empresa é `empresaId` (NUNCA `empresaOperadoraId`: isso a faria "direct" e a extensão de tenant a filtraria)
      expect(models.find((m) => m.name === name)!.fields.some((f) => f.name === "empresaOperadoraId"), name).toBe(false);
    }
  });

  it("SCOPED_MODELS só contém models classificados e não-globais", () => {
    for (const name of SCOPED_MODELS) {
      expect(TENANT_SCOPE[name], name).toBeDefined();
      expect(TENANT_SCOPE[name].kind, name).not.toBe("global");
    }
  });
});

describe("tenantFilter", () => {
  it("direct, via (recursivo) e global", () => {
    expect(tenantFilter("Unit", 5)).toEqual({ empresaOperadoraId: 5 });
    expect(tenantFilter("WorkflowStepRoom", 5)).toEqual({ workflowStep: { workflow: { empresaOperadoraId: 5 } } });
    expect(tenantFilter("Permission", 5)).toBeNull();
  });

  it("model desconhecido lança", () => {
    expect(() => tenantFilter("Nope", 1)).toThrow(TenantScopeError);
  });
});

describe("scopeArgs", () => {
  const E = 3;

  it("model global: args inalterados (mesma referência)", () => {
    const args = { where: { key: "x" } };
    expect(scopeArgs("Permission", "findMany", args, E)).toBe(args);
    expect(scopeArgs("EmpresaOperadora", "create", { data: {} }, E)).toEqual({ data: {} });
  });

  it("leituras: AND com o filtro, sem perder o where original (inclusive seletor único)", () => {
    expect(scopeArgs("Unit", "findMany", undefined, E)).toEqual({ where: { AND: [{ empresaOperadoraId: E }] } });
    expect(scopeArgs("Unit", "findUnique", { where: { id: 1 } }, E)).toEqual({ where: { id: 1, AND: [{ empresaOperadoraId: E }] } });
    expect(scopeArgs("Unit", "findFirst", { where: { AND: { isActive: true } }, take: 1 }, E)).toEqual({
      where: { AND: [{ isActive: true }, { empresaOperadoraId: E }] },
      take: 1,
    });
    expect(scopeArgs("Unit", "count", { where: { AND: [{ a: 1 }] } }, E)).toEqual({ where: { AND: [{ a: 1 }, { empresaOperadoraId: E }] } });
  });

  it("não muta os argumentos recebidos", () => {
    const args = Object.freeze({ where: Object.freeze({ id: 1 }) });
    expect(() => scopeArgs("Unit", "delete", args, E)).not.toThrow();
    expect(args.where).toEqual({ id: 1 });
  });

  it("model via filtra pela relação do pai", () => {
    expect(scopeArgs("RoomOccupancy", "findMany", { where: { roomId: 1 } }, E)).toEqual({
      where: { roomId: 1, AND: [{ room: { empresaOperadoraId: E } }] },
    });
  });

  it.each(["update", "updateMany", "delete", "deleteMany", "aggregate", "groupBy", "findUniqueOrThrow", "findFirstOrThrow"])(
    "%s é filtrado",
    (op) => {
      const out = scopeArgs("Service", op, { where: { id: 2 }, data: { name: "x" } }, E)!;
      expect(out.where.AND).toEqual([{ empresaOperadoraId: E }]);
    },
  );

  it("create: grava a empresa do contexto (forma unchecked)", () => {
    expect(scopeArgs("Unit", "create", { data: { name: "A" } }, E)).toEqual({ data: { name: "A", empresaOperadoraId: E } });
  });

  it("create com relações no dado usa a forma checked (connect)", () => {
    const out = scopeArgs("Totem", "create", { data: { name: "T", unit: { connect: { id: 1 } } } }, E)!;
    expect(out.data.empresaOperadora).toEqual({ connect: { id: E } });
    expect(out.data.empresaOperadoraId).toBeUndefined();
  });

  it("create com relação INVERSA (lista aninhada) mantém a forma unchecked: escalares de FK + empresaOperadoraId", () => {
    const out = scopeArgs("Workflow", "create", { data: { name: "W", serviceId: 4, steps: { create: [{ serviceId: 4, stepOrder: 1 }] } } }, E)!;
    expect(out.data.empresaOperadoraId).toBe(E);
    expect(out.data.empresaOperadora).toBeUndefined();
    expect(out.data.serviceId).toBe(4);
    expect(out.data.steps).toEqual({ create: [{ serviceId: 4, stepOrder: 1 }] });
  });

  it("create/update recusam outra empresa ou empresa por relação", () => {
    expect(() => scopeArgs("Unit", "create", { data: { empresaOperadoraId: 9 } }, E)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Unit", "create", { data: { empresaOperadora: { connect: { id: 3 } } } }, E)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Unit", "update", { where: { id: 1 }, data: { empresaOperadoraId: 9 } }, E)).toThrow(TenantScopeError);
    expect(() => scopeArgs("Unit", "updateMany", { data: { empresaOperadora: { connect: { id: 1 } } } }, E)).toThrow(TenantScopeError);
    expect(scopeArgs("Unit", "create", { data: { empresaOperadoraId: E, name: "ok" } }, E)).toEqual({ data: { empresaOperadoraId: E, name: "ok" } });
  });

  it("createMany / createManyAndReturn (array e objeto único)", () => {
    expect(scopeArgs("Unit", "createMany", { data: [{ name: "a" }, { name: "b" }] }, E)).toEqual({
      data: [{ name: "a", empresaOperadoraId: E }, { name: "b", empresaOperadoraId: E }],
    });
    expect(scopeArgs("Unit", "createManyAndReturn", { data: { name: "a" } }, E)).toEqual({ data: { name: "a", empresaOperadoraId: E } });
  });

  it("createMany recusa linha de outra empresa", () => {
    expect(() => scopeArgs("Unit", "createMany", { data: [{ name: "a", empresaOperadoraId: 8 }] }, E)).toThrow(TenantScopeError);
  });

  it("create em model via não é reescrito (o pai/referências são checados na aplicação; só user_roles e tickets.priority_type têm FK composta)", () => {
    const args = { data: { roomId: 1 } };
    expect(scopeArgs("RoomOccupancy", "create", args, E)).toBe(args);
  });

  it("upsert filtra o where, grava a empresa no create e recusa troca no update", () => {
    const out = scopeArgs("Unit", "upsert", { where: { id: 1 }, create: { name: "n" }, update: { name: "m" } }, E)!;
    expect(out.where).toEqual({ id: 1, AND: [{ empresaOperadoraId: E }] });
    expect(out.create).toEqual({ name: "n", empresaOperadoraId: E });
    expect(out.update).toEqual({ name: "m" });
    expect(() => scopeArgs("Unit", "upsert", { where: { id: 1 }, create: {}, update: { empresaOperadoraId: 2 } }, E)).toThrow(TenantScopeError);
    const v = scopeArgs("RoomOccupancy", "upsert", { where: { id: 1 }, create: { roomId: 1 }, update: {} }, E)!;
    expect(v.create).toEqual({ roomId: 1 });
  });

  it("operação desconhecida num model escopado lança (fail-closed)", () => {
    expect(() => scopeArgs("Unit", "mongoFind", {}, E)).toThrow(TenantScopeError);
  });
});
