import { describe, it, expect } from "vitest";
import {
  AddWhatsappRecipientsSchema, WHATSAPP_CONFIG_DEFAULTS, WhatsappConfigInputSchema, changedWhatsappFields, maskPhone, normalizeWhatsappPhone,
  parseWhatsappCsv,
} from "./notificacaoWhatsapp.ts";

describe("normalizeWhatsappPhone", () => {
  it("aceita máscara, aspas do Excel, DDI e zero de tronco; devolve 55+DDD+celular", () => {
    for (const raw of ["(82) 99999-8888", "82999998888", "+55 82 99999-8888", "5582999998888", '="82999998888"', "'082 99999 8888", "0082 99999-8888"]) {
      expect(normalizeWhatsappPhone(raw), raw).toBe("5582999998888");
    }
  });
  it("corrige o 9 faltante (celular antigo de 10 dígitos)", () => {
    expect(normalizeWhatsappPhone("82 9999-8888")).toBe("5582999998888");
  });
  it("recusa fixo, sem DDD, curto, repetido, DDD inexistente e vários números juntos", () => {
    for (const raw of ["82 3333-4444", "99999-8888", "999998888", "123", "", null, undefined, "82 11111-1111", "10 99999-8888", "82999998888 / 82988887777"]) {
      expect(normalizeWhatsappPhone(raw), String(raw)).toBeNull();
    }
  });
});

describe("maskPhone", () => {
  it("mantém DDI+DDD e os 4 últimos", () => {
    expect(maskPhone("5582999998888")).toBe("5582*****8888");
    expect(maskPhone("123")).toBe("***");
  });
});

describe("WhatsappConfigInputSchema", () => {
  const ok = { ...WHATSAPP_CONFIG_DEFAULTS };
  it("defaults conservadores e válidos", () => {
    expect(WHATSAPP_CONFIG_DEFAULTS).toMatchObject({ enabled: false, delayMinMs: 8000, delayMaxMs: 20000, batchSize: 10, maxPerHour: 30, windowStart: "08:00", windowEnd: "20:00", timezone: "America/Maceio" });
    expect(WhatsappConfigInputSchema.safeParse(ok).success).toBe(true);
  });
  it("limites: delay 0..600000, lote 1..100, teto 1..2000, corpo 3..1000, sem assunto", () => {
    const bad = (over: object) => WhatsappConfigInputSchema.safeParse({ ...ok, ...over }).success;
    expect(bad({ delayMaxMs: 600_001 })).toBe(false);
    expect(bad({ delayMinMs: 9000, delayMaxMs: 8000 })).toBe(false);
    expect(bad({ batchSize: 0 })).toBe(false);
    expect(bad({ batchSize: 101 })).toBe(false);
    expect(bad({ batchSize: 100, maxPerHour: 2000 })).toBe(true);
    expect(bad({ maxPerHour: 2001 })).toBe(false);
    expect(bad({ body: "ab" })).toBe(false);
    expect(bad({ body: "x".repeat(1001) })).toBe(false);
    expect(bad({ body: "x".repeat(1000) })).toBe(true);
    expect(bad({ subject: "algo" })).toBe(false);
    expect(bad({ windowStart: "08:00", windowEnd: "08:00" })).toBe(false);
  });
  it("variável desconhecida no corpo é recusada", () => {
    const r = WhatsappConfigInputSchema.safeParse({ ...ok, body: "Oi {{apelido}}" });
    expect(r.success).toBe(false);
  });
  it("changedWhatsappFields devolve só nomes", () => {
    expect(changedWhatsappFields(ok, { ...ok, enabled: true, body: "Outro corpo {{tipoSanguineo}}" })).toEqual(["enabled", "body"]);
  });
});

describe("AddWhatsappRecipientsSchema", () => {
  it("1..200 entradas: texto ou { telefone, nome }", () => {
    expect(AddWhatsappRecipientsSchema.safeParse({ telefones: [] }).success).toBe(false);
    expect(AddWhatsappRecipientsSchema.safeParse({ telefones: Array(201).fill("1") }).success).toBe(false);
    expect(AddWhatsappRecipientsSchema.safeParse({ telefones: ["82999998888", { telefone: "82999998888", nome: null }] }).success).toBe(true);
  });
});

describe("parseWhatsappCsv", () => {
  it("cabeçalho em qualquer ordem, com nome; telefone com máscara/aspas; duplicado e inválido com linha", () => {
    const csv = 'Nome;Celular\nAna Souza;(82) 99999-8888\nBob;="82988887777"\nDup;82999998888\nRuim;123\n';
    const r = parseWhatsappCsv(csv);
    expect(r.accepted).toEqual(["5582999998888", "5582988887777"]);
    expect(r.nomes.get("5582999998888")).toBe("Ana Souza");
    expect(r.duplicates).toEqual([4]);
    expect(r.rejected).toEqual([{ line: 5, reason: "INVALID_PHONE" }]);
    expect(r.totalLines).toBe(4);
  });
  it("sem cabeçalho: 1ª coluna telefone, 2ª nome (2ª coluna que parece telefone não vira nome)", () => {
    const r = parseWhatsappCsv("82999998888,Ana\n82988887777,82977776666\n");
    expect(r.accepted).toHaveLength(2);
    expect(r.nomes.get("5582999998888")).toBe("Ana");
    expect(r.nomes.has("5582988887777")).toBe(false);
  });
  it("cabeçalhos alternativos, BOM e TOO_MANY_ROWS", () => {
    const r = parseWhatsappCsv("﻿whatsapp,contato\n82999998888,Ana\n82988887777,Bob\n", 1);
    expect(r.accepted).toEqual(["5582999998888"]);
    expect(r.rejected).toEqual([{ line: 3, reason: "TOO_MANY_ROWS" }]);
  });
  it("arquivo vazio", () => {
    expect(parseWhatsappCsv("  \n").totalLines).toBe(0);
  });
});
