import { describe, it, expect, beforeAll } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import {
  CAPTCHA_TOKEN_MAX,
  DONOR_CODE_PURPOSES,
  DonorCodeRequestSchema,
  DonorCodeVerifySchema,
  buildPublicAppointmentSchema,
  isValidCpf,
} from "./captacao.ts";
import { donorProfileEnabled, MIN_DONOR_KEY_LENGTH } from "../application/captacaoConfig.ts";
import { generateDonorCode } from "../application/captacaoDonor.ts";

/**
 * Paridade back/front do contrato do cadastro de doador (/doadores/*, saveProfile, donorProfileEnabled).
 * O front espelha à mão os schemas em SGAFront/src/shared/captacao.ts; aqui importamos o espelho REAL e comparamos o
 * COMPORTAMENTO contra os schemas do back (mesmo modelo de captacaoEmailTemplate.parity.test.ts). Sem o SGAFront ao
 * lado (repos separados no CI) a suíte é pulada.
 *
 * Diferenças INTENCIONAIS (o front envia só dígitos e valida o formato na tela; o back é a barreira):
 *  - back aceita CPF com máscara/espaços (normaliza); o front exige 11 dígitos no fio;
 *  - back valida dígitos verificadores e o formato do e-mail; o schema do front só tipa (a tela valida).
 */
const FRONT_FILE = join(process.cwd(), "..", "SGAFront", "src", "shared", "captacao.ts");
const hasFront = existsSync(FRONT_FILE);

type Front = {
  DONOR_CODE_PURPOSES: readonly string[];
  DONOR_CODE_LENGTH: number;
  DONOR_CODE_RE: RegExp;
  DonorCodeRequestSchema: { safeParse: (v: unknown) => { success: boolean } };
  DonorCodeVerifySchema: { safeParse: (v: unknown) => { success: boolean } };
  DonorCodeResponseSchema: { safeParse: (v: unknown) => { success: boolean } };
  DonorVerifyResponseSchema: { safeParse: (v: unknown) => { success: boolean } };
  DonorEraseProfileResponseSchema: { safeParse: (v: unknown) => { success: boolean } };
  PublicAgendaSchema: { safeParse: (v: unknown) => { success: boolean } };
  isValidCpf: (v: string) => boolean;
};

const CPF = "52998224725";
const OTHER_CPF = "11144477735";
const EMAIL = "maria@example.com";
const longEmail = (len: number) => `${"a".repeat(len - "@example.com".length)}@example.com`;

describe.skipIf(!hasFront)("paridade com o espelho do front (SGAFront/src/shared/captacao.ts)", () => {
  let front: Front;
  beforeAll(async () => {
    front = (await import(/* @vite-ignore */ pathToFileURL(FRONT_FILE).href)) as Front;
  });

  const bothAccept = (schemaFront: "DonorCodeRequestSchema" | "DonorCodeVerifySchema", schemaBack: typeof DonorCodeRequestSchema | typeof DonorCodeVerifySchema, body: unknown) => ({
    front: front[schemaFront].safeParse(body).success,
    back: schemaBack.safeParse(body).success,
  });

  describe("finalidades e código", () => {
    it("DONOR_CODE_PURPOSES idênticas (valores e ordem)", () => {
      expect([...front.DONOR_CODE_PURPOSES]).toEqual([...DONOR_CODE_PURPOSES]);
    });

    it("tamanho do código: DONOR_CODE_LENGTH do front == dígitos que o back gera e aceita", () => {
      expect(front.DONOR_CODE_LENGTH).toBe(6);
      for (let i = 0; i < 200; i++) {
        const code = generateDonorCode();
        expect(code).toHaveLength(front.DONOR_CODE_LENGTH);
        expect(front.DONOR_CODE_RE.test(code)).toBe(true);
        expect(DonorCodeVerifySchema.safeParse({ cpf: CPF, email: EMAIL, code }).success).toBe(true);
      }
    });

    // O front sanitiza (só dígitos, 6 no máx.) antes de enviar; sem espaços nas pontas a decisão tem de ser idêntica.
    it.each([
      "123456", "000000", "999999", "012345", "12345", "1234567", "", "abcdef", "12345a", "12 456", "12-456", "١٢٣٤٥٦", "１２３４５６",
      "1234.6", "+12345", "-12345", "1e5000",
    ])("DONOR_CODE_RE concorda com o schema do back: %j", (code) => {
      expect(front.DONOR_CODE_RE.test(code)).toBe(DonorCodeVerifySchema.safeParse({ cpf: CPF, email: EMAIL, code }).success);
    });

    it("único desvio aceito: o back faz trim do código (o front nunca envia espaços)", () => {
      expect(DonorCodeVerifySchema.safeParse({ cpf: CPF, email: EMAIL, code: " 123456 " }).success).toBe(true);
      expect(DonorCodeVerifySchema.safeParse({ cpf: CPF, email: EMAIL, code: "123456\n" }).success).toBe(true);
      expect(front.DONOR_CODE_RE.test("123456\n")).toBe(false);
      expect(front.DONOR_CODE_RE.test(" 123456 ")).toBe(false);
    });
  });

  describe("CPF (tamanho e validade)", () => {
    const corpus = [
      CPF, OTHER_CPF, "52998224726", "11111111111", "00000000000", "5299822472", "529982247250", "", "abcdefghijk",
      "529.982.247-25", " 52998224725 ", "529982247 25", "５２９９８２２４７２５",
    ];

    it.each(corpus)("isValidCpf do front == back: %j", (cpf) => {
      expect(front.isValidCpf(cpf)).toBe(isValidCpf(cpf));
    });

    it("tudo que o back aceita vira exatamente 11 dígitos, que é o que o schema do front exige no fio", () => {
      for (const cpf of corpus) {
        const r = DonorCodeRequestSchema.safeParse({ cpf, email: EMAIL, purpose: "PREFILL" });
        if (!r.success) continue;
        expect(r.data.cpf).toMatch(/^\d{11}$/);
        expect(front.DonorCodeVerifySchema.safeParse({ cpf: r.data.cpf, email: EMAIL, code: "123456" }).success).toBe(true);
      }
    });

    it("CPF válido em dígitos: ambos aceitam; 10 ou 12 dígitos: ambos rejeitam; máscara: só o back (intencional)", () => {
      const ok = { cpf: CPF, email: EMAIL, purpose: "PREFILL" };
      expect(bothAccept("DonorCodeRequestSchema", DonorCodeRequestSchema, ok)).toEqual({ front: true, back: true });
      for (const cpf of ["5299822472", "529982247250"]) {
        expect(bothAccept("DonorCodeRequestSchema", DonorCodeRequestSchema, { ...ok, cpf })).toEqual({ front: false, back: false });
      }
      expect(bothAccept("DonorCodeRequestSchema", DonorCodeRequestSchema, { ...ok, cpf: "529.982.247-25" })).toEqual({ front: false, back: true });
    });

    it("dígito verificador errado: o schema do front só confere o tamanho (a tela usa isValidCpf); o back rejeita", () => {
      const body = { cpf: "52998224726", email: EMAIL, purpose: "PREFILL" };
      expect(bothAccept("DonorCodeRequestSchema", DonorCodeRequestSchema, body)).toEqual({ front: true, back: false });
      expect(front.isValidCpf("52998224726")).toBe(false);
    });
  });

  describe("POST /doadores/codigo", () => {
    const ok = { cpf: CPF, email: EMAIL, purpose: "PREFILL" };
    it.each([
      ["válido PREFILL", ok, true, true],
      ["válido ERASE com captcha", { ...ok, purpose: "ERASE", captchaToken: "tok" }, true, true],
      ["finalidade desconhecida", { ...ok, purpose: "OTHER" }, false, false],
      ["sem finalidade", { cpf: CPF, email: EMAIL }, false, false],
      ["campo extra (strict)", { ...ok, extra: 1 }, false, false],
      ["sem e-mail", { cpf: CPF, purpose: "PREFILL" }, false, false],
      ["e-mail com 254 caracteres", { ...ok, email: longEmail(254) }, true, true],
      ["e-mail com 255 caracteres", { ...ok, email: longEmail(255) }, false, false],
      ["captcha com o teto do back", { ...ok, captchaToken: "x".repeat(CAPTCHA_TOKEN_MAX) }, true, true],
      ["captcha vazio (front nunca envia: omite a chave)", { ...ok, captchaToken: "" }, false, true],
    ])("%s", (_name, body, f, b) => {
      expect(bothAccept("DonorCodeRequestSchema", DonorCodeRequestSchema, body)).toEqual({ front: f, back: b });
    });

    // Front e back alinhados em 2048 (CAPTCHA_TOKEN_MAX).
    it("o front nunca aceita captchaToken maior que o que o back aceita", () => {
      const body = { ...ok, captchaToken: "x".repeat(CAPTCHA_TOKEN_MAX + 1) };
      expect(front.DonorCodeRequestSchema.safeParse(body).success).toBe(false);
    });
  });

  describe("POST /doadores/verificar e /excluir", () => {
    const ok = { cpf: CPF, email: EMAIL, code: "123456" };
    it.each([
      ["válido", ok, true, true],
      ["código curto", { ...ok, code: "12345" }, false, false],
      ["código longo", { ...ok, code: "1234567" }, false, false],
      ["código não numérico", { ...ok, code: "12345a" }, false, false],
      ["campo extra (strict)", { ...ok, purpose: "PREFILL" }, false, false],
      ["sem código", { cpf: CPF, email: EMAIL }, false, false],
      ["e-mail com 255 caracteres", { ...ok, email: longEmail(255) }, false, false],
    ])("%s", (_name, body, f, b) => {
      expect(bothAccept("DonorCodeVerifySchema", DonorCodeVerifySchema, body)).toEqual({ front: f, back: b });
    });
  });

  describe("respostas (forma que o back devolve e o front exige)", () => {
    it("202 {ok:true}, 200 {donor:{name,phone,birthDate}}, 200 {erased:true}", () => {
      expect(front.DonorCodeResponseSchema.safeParse({ ok: true }).success).toBe(true);
      expect(front.DonorCodeResponseSchema.safeParse({ ok: false }).success).toBe(false);
      expect(front.DonorVerifyResponseSchema.safeParse({ donor: { name: "Ana", phone: "11999998888", birthDate: "1990-05-01" } }).success).toBe(true);
      expect(front.DonorVerifyResponseSchema.safeParse({ donor: { name: "Ana", phone: null, birthDate: null } }).success).toBe(true);
      expect(front.DonorVerifyResponseSchema.safeParse({ donor: { name: "Ana", phone: null, birthDate: "01/05/1990" } }).success).toBe(false);
      expect(front.DonorEraseProfileResponseSchema.safeParse({ erased: true }).success).toBe(true);
    });
  });

  describe("saveProfile (agendamento)", () => {
    const schema = buildPublicAppointmentSchema({ cpf: "REQUIRED" });
    const body = (extra: Record<string, unknown>) => ({
      slotStart: "2026-11-03T12:00:00.000Z",
      donor: { name: "Maria Silva", email: EMAIL, cpf: CPF },
      consent: true,
      consentVersion: "G-1",
      healthConsent: true,
      ...extra,
    });

    it("o back aceita saveProfile boolean ou ausente; rejeita qualquer outro tipo", () => {
      expect(schema.safeParse(body({})).success).toBe(true);
      expect(schema.safeParse(body({ saveProfile: true })).success).toBe(true);
      expect(schema.safeParse(body({ saveProfile: false })).success).toBe(true);
      for (const bad of ["true", 1, 0, null, {}, []]) expect(schema.safeParse(body({ saveProfile: bad })).success, JSON.stringify(bad)).toBe(false);
    });

    it("o tipo PublicBookingInput do front declara a MESMA chave opcional boolean (renomear um lado quebra o outro)", () => {
      const source = readFileSync(FRONT_FILE, "utf8");
      expect(source).toMatch(/interface PublicBookingInput[\s\S]*?\n\s*saveProfile\?: boolean;/);
    });
  });

  describe("donorProfileEnabled", () => {
    it("a resposta pública exige o booleano (front); o back liga só com chave de >= 32 caracteres (após trim)", () => {
      expect(MIN_DONOR_KEY_LENGTH).toBe(32);
      expect(donorProfileEnabled({ CAPTACAO_DONOR_KEY: "k".repeat(32) } as NodeJS.ProcessEnv)).toBe(true);
      for (const key of ["k".repeat(31), `${"k".repeat(31)} `, "", "   ", undefined]) {
        expect(donorProfileEnabled({ CAPTACAO_DONOR_KEY: key } as NodeJS.ProcessEnv), JSON.stringify(key)).toBe(false);
      }
    });
  });
});
