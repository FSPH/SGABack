import { describe, it, expect } from "vitest";
import {
  CONFIRMATION_MODES,
  DEFAULT_DELIVERY_POLICY,
  DONOR_EMAIL_MODES,
  agendaDeliveryPolicy,
  deliveryPolicyError,
  isValidCombination,
  nextStepOf,
  normalizeDeliveryPolicy,
  requiresMailerUpfront,
  resolveBooking,
  type DeliveryPolicy,
} from "./captacaoDelivery.ts";
import { buildDonorSchema, buildPublicAppointmentSchema } from "./captacao.ts";

const P = (donorEmailMode: DeliveryPolicy["donorEmailMode"], confirmationMode: DeliveryPolicy["confirmationMode"]): DeliveryPolicy => ({ donorEmailMode, confirmationMode });

describe("agendaDeliveryPolicy (default seguro)", () => {
  it("agenda sem as colunas, nula ou com valor desconhecido => REQUIRED + EMAIL_CONFIRM", () => {
    expect(agendaDeliveryPolicy(undefined)).toEqual(DEFAULT_DELIVERY_POLICY);
    expect(agendaDeliveryPolicy(null)).toEqual(DEFAULT_DELIVERY_POLICY);
    expect(agendaDeliveryPolicy({})).toEqual(DEFAULT_DELIVERY_POLICY);
    expect(agendaDeliveryPolicy({ donorEmailMode: "NOPE", confirmationMode: "NOTIFY_ONLY" })).toEqual(DEFAULT_DELIVERY_POLICY);
    expect(agendaDeliveryPolicy({ donorEmailMode: "OFF", confirmationMode: 3 })).toEqual(DEFAULT_DELIVERY_POLICY);
  });

  it("combinação inválida (impossível com o CHECK) volta ao default, nunca a um modo mais frouxo", () => {
    expect(agendaDeliveryPolicy({ donorEmailMode: "OFF", confirmationMode: "EMAIL_CONFIRM" })).toEqual(DEFAULT_DELIVERY_POLICY);
    expect(agendaDeliveryPolicy({ donorEmailMode: "OPTIONAL", confirmationMode: "EMAIL_CONFIRM" })).toEqual(DEFAULT_DELIVERY_POLICY);
  });

  it("as 4 combinações válidas passam intactas", () => {
    for (const p of [P("REQUIRED", "EMAIL_CONFIRM"), P("REQUIRED", "NOTIFY_ONLY"), P("OPTIONAL", "NOTIFY_ONLY"), P("OFF", "NOTIFY_ONLY")]) {
      expect(agendaDeliveryPolicy(p)).toEqual(p);
    }
  });
});

describe("combinação e normalização", () => {
  it("EMAIL_CONFIRM só com REQUIRED: das 6 combinações, 4 valem", () => {
    const valid = DONOR_EMAIL_MODES.flatMap((e) => CONFIRMATION_MODES.map((c) => P(e, c))).filter(isValidCombination);
    expect(valid).toHaveLength(4);
  });

  it("OFF + EMAIL_CONFIRM vira OFF + NOTIFY_ONLY; o resto não muda", () => {
    expect(normalizeDeliveryPolicy(P("OFF", "EMAIL_CONFIRM"))).toEqual(P("OFF", "NOTIFY_ONLY"));
    expect(normalizeDeliveryPolicy(P("OPTIONAL", "EMAIL_CONFIRM"))).toEqual(P("OPTIONAL", "EMAIL_CONFIRM"));
    expect(normalizeDeliveryPolicy(P("REQUIRED", "EMAIL_CONFIRM"))).toEqual(P("REQUIRED", "EMAIL_CONFIRM"));
  });
});

describe("deliveryPolicyError (estado final)", () => {
  it("REQUIRED + qualquer CPF e NOTIFY/EMAIL_CONFIRM válidos: sem erro", () => {
    expect(deliveryPolicyError(P("REQUIRED", "EMAIL_CONFIRM"), undefined)).toEqual({});
    expect(deliveryPolicyError(P("REQUIRED", "NOTIFY_ONLY"), "OPTIONAL")).toEqual({});
  });

  it("e-mail OPTIONAL/OFF exige CPF REQUIRED (erro em requiredFields.cpf)", () => {
    for (const mode of ["OPTIONAL", "OFF"] as const) {
      expect(deliveryPolicyError(P(mode, "NOTIFY_ONLY"), "REQUIRED")).toEqual({});
      for (const cpf of [undefined, "OPTIONAL"]) {
        expect(Object.keys(deliveryPolicyError(P(mode, "NOTIFY_ONLY"), cpf))).toEqual(["requiredFields.cpf"]);
      }
    }
  });

  it("EMAIL_CONFIRM sem e-mail REQUIRED => erro em confirmationMode", () => {
    expect(Object.keys(deliveryPolicyError(P("OPTIONAL", "EMAIL_CONFIRM"), "REQUIRED"))).toEqual(["confirmationMode"]);
    expect(Object.keys(deliveryPolicyError(P("OFF", "EMAIL_CONFIRM"), "OPTIONAL")).sort()).toEqual(["confirmationMode", "requiredFields.cpf"]);
  });
});

describe("resolveBooking: matriz", () => {
  it("EMAIL_CONFIRM: pendente, pedido de confirmação, e-mail obrigatório, sem CAPTCHA, sem token", () => {
    expect(resolveBooking(P("REQUIRED", "EMAIL_CONFIRM"), "a@b.co")).toEqual({
      status: "PENDENTE_CONFIRMACAO",
      firstEmail: "CONFIRMATION_REQUEST",
      mailerRequired: true,
      requiresCaptcha: false,
      exposesManageToken: false,
    });
    expect(requiresMailerUpfront(P("REQUIRED", "EMAIL_CONFIRM"))).toBe(true);
  });

  it("NOTIFY_ONLY com e-mail (REQUIRED ou OPTIONAL informado): AGENDADO, CONFIRMATION, melhor esforço, CAPTCHA e token", () => {
    for (const p of [P("REQUIRED", "NOTIFY_ONLY"), P("OPTIONAL", "NOTIFY_ONLY")]) {
      expect(resolveBooking(p, "a@b.co")).toEqual({ status: "AGENDADO", firstEmail: "CONFIRMATION", mailerRequired: false, requiresCaptcha: true, exposesManageToken: true });
      expect(requiresMailerUpfront(p)).toBe(false);
    }
  });

  it("sem e-mail (OPTIONAL não informado, vazio ou OFF): AGENDADO sem nenhum e-mail", () => {
    const none = { status: "AGENDADO", firstEmail: null, mailerRequired: false, requiresCaptcha: true, exposesManageToken: true };
    expect(resolveBooking(P("OPTIONAL", "NOTIFY_ONLY"))).toEqual(none);
    expect(resolveBooking(P("OPTIONAL", "NOTIFY_ONLY"), "  ")).toEqual(none);
    expect(resolveBooking(P("OPTIONAL", "NOTIFY_ONLY"), null)).toEqual(none);
    expect(resolveBooking(P("OFF", "NOTIFY_ONLY"), "a@b.co")).toEqual(none);
  });

  it("nextStep: CHECK_EMAIL se há primeiro e-mail, senão BOOKED", () => {
    expect(nextStepOf(resolveBooking(P("REQUIRED", "EMAIL_CONFIRM"), "a@b.co"))).toBe("CHECK_EMAIL");
    expect(nextStepOf(resolveBooking(P("OFF", "NOTIFY_ONLY")))).toBe("BOOKED");
  });
});

describe("schema do doador por modo de e-mail", () => {
  const donor = { name: "Maria Silva", cpf: "52998224725" };

  it("REQUIRED exige e-mail; OPTIONAL aceita ausente/vazio/null mas valida o formato; OFF rejeita a chave", () => {
    const required = buildDonorSchema({ cpf: "REQUIRED" }, "REQUIRED");
    expect(required.safeParse(donor).success).toBe(false);
    expect(required.safeParse({ ...donor, email: "a@b.co" }).success).toBe(true);

    const optional = buildDonorSchema({ cpf: "REQUIRED" }, "OPTIONAL");
    for (const email of [undefined, "", null]) expect(optional.safeParse({ ...donor, email }).success).toBe(true);
    expect(optional.safeParse({ ...donor, email: "a@b.co" }).success).toBe(true);
    expect(optional.safeParse({ ...donor, email: "ruim" }).success).toBe(false);

    const off = buildDonorSchema({ cpf: "REQUIRED" }, "OFF");
    expect(off.safeParse(donor).success).toBe(true);
    expect(off.safeParse({ ...donor, email: "a@b.co" }).success).toBe(false);
  });

  it("identidade: precisa de CPF, e-mail ou telefone; o padrão (sem modo) continua REQUIRED", () => {
    const optional = buildDonorSchema({ phone: "OPTIONAL", cpf: "OPTIONAL" }, "OPTIONAL");
    const r = optional.safeParse({ name: "Maria Silva" });
    expect(r.success).toBe(false);
    expect(optional.safeParse({ name: "Maria Silva", phone: "11987650001" }).success).toBe(true);
    expect(buildDonorSchema({}).safeParse({ name: "Maria Silva" }).success).toBe(false);
  });

  it("buildPublicAppointmentSchema repassa o modo e aceita captchaToken (até 2048)", () => {
    const body = (extra: object) => ({ slotStart: "2026-11-03T12:00:00Z", donor: { name: "Maria Silva", cpf: "52998224725" }, consent: true, consentVersion: "G-1", ...extra });
    const schema = buildPublicAppointmentSchema({ cpf: "REQUIRED" }, { donorEmailMode: "OFF" });
    expect(schema.safeParse(body({ captchaToken: "tok" })).success).toBe(true);
    expect(schema.safeParse(body({ captchaToken: "x".repeat(2049) })).success).toBe(false);
    expect(schema.safeParse(body({ donor: { name: "Maria Silva", cpf: "52998224725", email: "a@b.co" } })).success).toBe(false);
  });
});
