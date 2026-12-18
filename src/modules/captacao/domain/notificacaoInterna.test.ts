import { describe, it, expect } from "vitest";
import {
  AddRecipientsSchema, NOME_MAX, NOTIFICACAO_CONFIG_DEFAULTS, NotificacaoConfigInputSchema, UpdateRecipientSchema, changedConfigFields, fillNotificacaoTemplate, isWithinWindow, maskEmail,
  normalizeEmail, normalizeNome, parseRecipientsCsv, randomDelayMs, sendBudget, unknownNotificacaoVars,
} from "./notificacaoInterna.ts";

const valid = { ...NOTIFICACAO_CONFIG_DEFAULTS, enabled: true };
const fieldsOf = (input: unknown) => {
  const r = NotificacaoConfigInputSchema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
};

describe("NotificacaoConfigInputSchema", () => {
  it("aceita os padrões", () => {
    expect(NotificacaoConfigInputSchema.safeParse(valid).success).toBe(true);
  });
  it.each([
    ["delayMaxMs menor que o mínimo", { delayMinMs: 5000, delayMaxMs: 1000 }, "delayMaxMs"],
    ["delay acima de 10 min", { delayMaxMs: 600_001 }, "delayMaxMs"],
    ["lote 0", { batchSize: 0 }, "batchSize"],
    ["lote 201", { batchSize: 201 }, "batchSize"],
    ["teto/hora 0", { maxPerHour: 0 }, "maxPerHour"],
    ["janela fora do formato", { windowStart: "8:00" }, "windowStart"],
    ["janela 24:00", { windowEnd: "24:00" }, "windowEnd"],
    ["janela vazia (início = fim)", { windowStart: "08:00", windowEnd: "08:00" }, "windowEnd"],
    ["fuso inválido", { timezone: "Marte/Olympus" }, "timezone"],
    ["assunto com quebra de linha", { subject: "a\nb: Bcc: x@y.z" }, "subject"],
    ["variável desconhecida no corpo", { body: "Olá {{apelido}}" }, "body"],
    ["corpo gigante", { body: "x".repeat(5001) }, "body"],
  ])("recusa %s", (_n, patch, field) => {
    expect(fieldsOf({ ...valid, ...patch })).toContain(field);
  });
  it("recusa campo extra (strict)", () => {
    expect(NotificacaoConfigInputSchema.safeParse({ ...valid, smtpPassword: "x" }).success).toBe(false);
  });
  it("janela que atravessa a meia-noite é válida", () => {
    expect(NotificacaoConfigInputSchema.safeParse({ ...valid, windowStart: "22:00", windowEnd: "06:00" }).success).toBe(true);
  });
  it("changedConfigFields lista só os nomes que mudaram", () => {
    expect(changedConfigFields(valid, { ...valid, enabled: false, batchSize: 5 }).sort()).toEqual(["batchSize", "enabled"]);
  });
});

describe("template", () => {
  it("preenche {{var}} (com espaços) e mantém o que não conhece", () => {
    expect(fillNotificacaoTemplate("{{ tipoSanguineo }} {{x}}", { tipoSanguineo: "O-" })).toBe("O- {{x}}");
    expect(unknownNotificacaoVars("{{tipoSanguineo}} {{foo}} {{foo}}")).toEqual(["foo"]);
  });
});

describe("parseRecipientsCsv", () => {
  it("lê válidos, com cabeçalho, e reporta duplicados (case-insensitive) e inválidos com a linha do arquivo", () => {
    const r = parseRecipientsCsv("email\nAna@Fundacao.org\nbob@fundacao.org\nana@fundacao.org\nnao-e-email\n\ncarla@x.com");
    expect(r.accepted).toEqual(["ana@fundacao.org", "bob@fundacao.org", "carla@x.com"]);
    expect(r.duplicates).toEqual([4]);
    expect(r.rejected).toEqual([{ line: 5, reason: "INVALID_EMAIL" }]);
    expect(r.totalLines).toBe(5);
  });
  it("sem cabeçalho usa a 1ª coluna", () => {
    expect(parseRecipientsCsv("a@x.com\nb@x.com").accepted).toEqual(["a@x.com", "b@x.com"]);
  });
  it("separador ponto e vírgula e coluna 'email' fora da primeira", () => {
    const r = parseRecipientsCsv("nome;E-mail\nAna;ana@x.com\nBob;bob@x.com");
    expect(r.accepted).toEqual(["ana@x.com", "bob@x.com"]);
  });
  it("separador vírgula com aspas", () => {
    expect(parseRecipientsCsv('nome,email\n"Silva, Ana",ana@x.com').accepted).toEqual(["ana@x.com"]);
  });
  it("ignora BOM e CRLF", () => {
    const r = parseRecipientsCsv("﻿email\r\na@x.com\r\nb@x.com\r\n");
    expect(r.accepted).toEqual(["a@x.com", "b@x.com"]);
    expect(r.rejected).toEqual([]);
  });
  it("vazio", () => {
    expect(parseRecipientsCsv("")).toEqual({ accepted: [], nomes: new Map(), duplicates: [], rejected: [], totalLines: 0 });
    expect(parseRecipientsCsv("\n  \n").totalLines).toBe(0);
    expect(parseRecipientsCsv("email\n").totalLines).toBe(0);
  });
  it("limite de linhas: o excedente é rejeitado", () => {
    const r = parseRecipientsCsv("a@x.com\nb@x.com\nc@x.com", 2);
    expect(r.accepted).toEqual(["a@x.com", "b@x.com"]);
    expect(r.rejected).toEqual([{ line: 3, reason: "TOO_MANY_ROWS" }]);
  });
});

describe("nome do destinatário", () => {
  it("normalizeNome: espaços, controle, tamanho; vazio e não-texto => null", () => {
    expect(normalizeNome("  Maria   da\tSilva\n")).toBe("Maria da Silva");
    expect(normalizeNome("   ")).toBeNull();
    expect(normalizeNome(null)).toBeNull();
    expect(normalizeNome(42)).toBeNull();
    expect(normalizeNome("x".repeat(500))).toHaveLength(NOME_MAX);
  });
  it("CSV com cabeçalho nome/email em qualquer ordem, e sem cabeçalho (2ª coluna é o nome)", () => {
    const a = parseRecipientsCsv("Nome;E-mail\nAna Souza;ana@x.com\n;bob@x.com\n");
    expect(a.accepted).toEqual(["ana@x.com", "bob@x.com"]);
    expect([...a.nomes]).toEqual([["ana@x.com", "Ana Souza"]]);
    const b = parseRecipientsCsv('ana@x.com,"Souza, Ana"\nbob@x.com\ncy@x.com,dy@x.com');
    expect([...b.nomes]).toEqual([["ana@x.com", "Souza, Ana"]]);
  });
  it("o nome da 1ª ocorrência vale; repetido não sobrescreve", () => {
    const r = parseRecipientsCsv("email,nome\na@x.com,Primeiro\nA@x.com,Segundo");
    expect(r.nomes.get("a@x.com")).toBe("Primeiro");
    expect(r.duplicates).toEqual([3]);
  });
  it("AddRecipientsSchema aceita texto e objeto; UpdateRecipientSchema exige optOut ou nome", () => {
    expect(AddRecipientsSchema.safeParse({ emails: ["a@x.com", { email: "b@x.com", nome: "B" }, { email: "c@x.com" }] }).success).toBe(true);
    expect(AddRecipientsSchema.safeParse({ emails: [{ email: "b@x.com", extra: 1 }] }).success).toBe(false);
    expect(UpdateRecipientSchema.safeParse({}).success).toBe(false);
    expect(UpdateRecipientSchema.safeParse({ nome: null }).success).toBe(true);
    expect(UpdateRecipientSchema.safeParse({ optOut: true, nome: "Ana" }).success).toBe(true);
  });
});

describe("e-mail", () => {
  it("normaliza e mascara", () => {
    expect(normalizeEmail("  Ana@X.com ")).toBe("ana@x.com");
    expect(normalizeEmail("ana@")).toBeNull();
    expect(maskEmail("joao.silva@dominio.com")).toBe("j***@dominio.com");
    expect(maskEmail("sem-arroba")).toBe("***");
  });
});

describe("decisões do worker", () => {
  const w = { windowStart: "08:00", windowEnd: "20:00", timezone: "America/Maceio" };
  // Maceió = UTC-3: 12:00Z = 09:00 local.
  it("janela normal (no fuso configurado)", () => {
    expect(isWithinWindow(new Date("2026-12-17T12:00:00Z"), w)).toBe(true);
    expect(isWithinWindow(new Date("2026-12-17T10:59:00Z"), w)).toBe(false); // 07:59
    expect(isWithinWindow(new Date("2026-12-17T11:00:00Z"), w)).toBe(true); // 08:00
    expect(isWithinWindow(new Date("2026-12-17T23:00:00Z"), w)).toBe(false); // 20:00 (fim exclusivo)
  });
  it("janela noturna", () => {
    const n = { ...w, windowStart: "22:00", windowEnd: "06:00" };
    expect(isWithinWindow(new Date("2026-12-18T02:00:00Z"), n)).toBe(true); // 23:00
    expect(isWithinWindow(new Date("2026-12-17T12:00:00Z"), n)).toBe(false);
  });
  it("orçamento: menor entre lote e o que resta do teto/hora", () => {
    expect(sendBudget({ batchSize: 20, maxPerHour: 100 }, 0)).toBe(20);
    expect(sendBudget({ batchSize: 20, maxPerHour: 100 }, 90)).toBe(10);
    expect(sendBudget({ batchSize: 20, maxPerHour: 100 }, 100)).toBe(0);
    expect(sendBudget({ batchSize: 20, maxPerHour: 100 }, 150)).toBe(0);
  });
  it("espera aleatória fica em [min, max]", () => {
    const cfg = { delayMinMs: 1000, delayMaxMs: 3000 };
    expect(randomDelayMs(cfg, () => 0)).toBe(1000);
    expect(randomDelayMs(cfg, () => 0.999999)).toBe(3000);
    expect(randomDelayMs({ delayMinMs: 500, delayMaxMs: 500 }, () => 0.7)).toBe(500);
  });
});
