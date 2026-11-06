// Política de e-mail do doador por agenda (domínio PURO: sem I/O, sem framework).
// Duas colunas tipadas na agenda (espelham os CHECKs da migration 20261105000001_captacao_politica_email):
// - donorEmailMode: o e-mail do doador é REQUIRED, OPTIONAL ou OFF (nem é pedido);
// - confirmationMode: EMAIL_CONFIRM (double opt-in, vaga presa até o clique) ou NOTIFY_ONLY (nasce AGENDADO;
//   o e-mail, se houver, é só aviso em melhor esforço).
// Fonte única das decisões que o booking, o admin e a vitrine tomam a partir dessa política.

export const DONOR_EMAIL_MODES = ["REQUIRED", "OPTIONAL", "OFF"] as const;
export const CONFIRMATION_MODES = ["EMAIL_CONFIRM", "NOTIFY_ONLY"] as const;

export type DonorEmailMode = (typeof DONOR_EMAIL_MODES)[number];
export type ConfirmationMode = (typeof CONFIRMATION_MODES)[number];

export type DeliveryPolicy = { donorEmailMode: DonorEmailMode; confirmationMode: ConfirmationMode };

/** Comportamento histórico (agendas existentes): e-mail obrigatório + double opt-in. */
export const DEFAULT_DELIVERY_POLICY: DeliveryPolicy = { donorEmailMode: "REQUIRED", confirmationMode: "EMAIL_CONFIRM" };

const isEmailMode = (v: unknown): v is DonorEmailMode => (DONOR_EMAIL_MODES as readonly unknown[]).includes(v);
const isConfirmationMode = (v: unknown): v is ConfirmationMode => (CONFIRMATION_MODES as readonly unknown[]).includes(v);

/** Combinação permitida: EMAIL_CONFIRM exige e-mail REQUIRED (o que também exclui OFF + EMAIL_CONFIRM). */
export const isValidCombination = (p: DeliveryPolicy) => p.confirmationMode !== "EMAIL_CONFIRM" || p.donorEmailMode === "REQUIRED";

/**
 * Política de uma agenda. Default seguro: valor ausente/desconhecido ou combinação inválida (impossível com os
 * CHECKs do banco) volta ao comportamento histórico (REQUIRED + EMAIL_CONFIRM), nunca a um modo mais frouxo.
 */
export function agendaDeliveryPolicy(agenda: { donorEmailMode?: unknown; confirmationMode?: unknown } | null | undefined): DeliveryPolicy {
  if (!agenda || !isEmailMode(agenda.donorEmailMode) || !isConfirmationMode(agenda.confirmationMode)) return DEFAULT_DELIVERY_POLICY;
  const policy = { donorEmailMode: agenda.donorEmailMode, confirmationMode: agenda.confirmationMode };
  return isValidCombination(policy) ? policy : DEFAULT_DELIVERY_POLICY;
}

/** Admin: OFF não coleta e-mail, logo não há o que confirmar; OFF + EMAIL_CONFIRM vira OFF + NOTIFY_ONLY. */
export function normalizeDeliveryPolicy(p: DeliveryPolicy): DeliveryPolicy {
  return p.donorEmailMode === "OFF" && p.confirmationMode === "EMAIL_CONFIRM" ? { ...p, confirmationMode: "NOTIFY_ONLY" } : p;
}

/**
 * Erros por campo do estado FINAL da agenda (vazio = ok):
 * - EMAIL_CONFIRM exige e-mail REQUIRED (`confirmationMode`);
 * - com e-mail OPTIONAL ou OFF a identidade do doador é o CPF, que então precisa ser REQUIRED (`requiredFields.cpf`).
 */
export function deliveryPolicyError(policy: DeliveryPolicy, cpfMode: string | undefined): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!isValidCombination(policy)) {
    errors.confirmationMode = "Confirmação por e-mail exige o e-mail do doador obrigatório";
  }
  if (policy.donorEmailMode !== "REQUIRED" && cpfMode !== "REQUIRED") {
    errors["requiredFields.cpf"] = "Sem e-mail obrigatório, o CPF do doador precisa ser obrigatório (identificação)";
  }
  return errors;
}

export type FirstEmail = "CONFIRMATION_REQUEST" | "CONFIRMATION";

export type BookingResolution = {
  /** Status com que o agendamento nasce. */
  status: "PENDENTE_CONFIRMACAO" | "AGENDADO";
  /** Primeiro e-mail enfileirado (null = nenhum). */
  firstEmail: FirstEmail | null;
  /** O e-mail é condição do agendamento: sem SMTP/links/tetos o pedido é recusado (503/429). */
  mailerRequired: boolean;
  /** O POST exige CAPTCHA (sem a barreira do double opt-in). */
  requiresCaptcha: boolean;
  /** A resposta do POST devolve o manageToken (uma vez), SEMPRE nos modos sem confirmação (com ou sem e-mail). */
  exposesManageToken: boolean;
};

/** Passo seguinte do doador, derivado do primeiro e-mail: com e-mail "verifique", sem e-mail "agendado". */
export const nextStepOf = (r: Pick<BookingResolution, "firstEmail">): "CHECK_EMAIL" | "BOOKED" => (r.firstEmail ? "CHECK_EMAIL" : "BOOKED");

/** O e-mail é parte do fluxo desde antes de ler o corpo (SMTP e links públicos obrigatórios). */
export const requiresMailerUpfront = (policy: DeliveryPolicy) => policy.confirmationMode === "EMAIL_CONFIRM";

/** Como um pedido de agendamento se comporta nesta política, com ou sem e-mail informado. */
export function resolveBooking(policy: DeliveryPolicy, email?: string | null): BookingResolution {
  if (policy.confirmationMode === "EMAIL_CONFIRM") {
    return { status: "PENDENTE_CONFIRMACAO", firstEmail: "CONFIRMATION_REQUEST", mailerRequired: true, requiresCaptcha: false, exposesManageToken: false };
  }
  const hasEmail = policy.donorEmailMode !== "OFF" && typeof email === "string" && email.trim() !== "";
  return { status: "AGENDADO", firstEmail: hasEmail ? "CONFIRMATION" : null, mailerRequired: false, requiresCaptcha: true, exposesManageToken: true };
}
