import type { Context } from "hono";
import {
  assertPublicLinksConfigured,
  cancelByToken,
  confirmByToken,
  eraseByToken,
  evaluateAppointment,
  fakeAppointmentResponse,
  getAppointmentByToken,
  getPublicAgenda,
  getPublicAvailability,
  isHoneypotTriggered,
  listPublicAgendas,
  listPublicFilters,
  loadActiveAgenda,
  loadFreshConsent,
  parseAppointmentRequest,
  persistAppointment,
} from "../services/captacaoBooking.ts";
import { verifyCaptcha } from "../services/captacaoCaptcha.ts";
import { readJson, withCaptacaoErrors } from "../services/captacaoErrors.ts";
import { agendaDeliveryPolicy } from "../shared/captacaoDelivery.ts";
import { CaptacaoPepperError, captacaoHasherFromEnv, requireCaptacaoHasher } from "../services/captacaoToken.ts";
import { clientIp, createRateLimiter, tooManyRequests } from "../utils/rateLimit.ts";

/**
 * Mesma pessoa (personKey) na mesma agenda A PARTIR DA MESMA REDE (ipHash): tentativas por hora que passaram
 * da validação do corpo (inclui inelegíveis). Chave com a rede: um terceiro que só conhece o CPF/e-mail não
 * consegue bloquear o agendamento do titular a partir de outra rede.
 */
export const personLimiter = createRateLimiter({ windowMs: 60 * 60_000, max: 5 });

const slugParam = (c: Context) => c.req.param("slug") ?? "";
const tokenParam = (c: Context) => c.req.param("token") ?? "";

function optionalIpHash(c: Context): string | null {
  try {
    return captacaoHasherFromEnv().ipHash(clientIp(c));
  } catch (err) {
    if (err instanceof CaptacaoPepperError) return null;
    throw err;
  }
}

/** Controller fino das rotas públicas da Captação (sem auth, sem cookie). */
export const CaptacaoPublicController = {
  listAgendas: withCaptacaoErrors(async (c) => c.json(await listPublicAgendas(c.req.query()))),

  filters: withCaptacaoErrors(async (c) => c.json(await listPublicFilters())),

  getAgenda: withCaptacaoErrors(async (c) => c.json(await getPublicAgenda(slugParam(c)))),

  availability: withCaptacaoErrors(async (c) =>
    c.json(await getPublicAvailability(slugParam(c), c.req.query(), new Date())),
  ),

  /**
   * Ordem: consentimento global (sem cache) + agenda -> links públicos configurados (503, só EMAIL_CONFIRM) -> corpo ->
   * honeypot (201 falso, nada gravado) -> validação/consentimento -> limite por pessoa+rede -> CAPTCHA (só nos modos
   * sem confirmação por e-mail) -> elegibilidade/idade (422 sem persistir) -> transação com a agenda travada.
   * EMAIL_CONFIRM: cria PENDENTE_CONFIRMACAO (ou, se a pessoa já tem agendamento no dia, a mesma resposta sem
   * gravar; o token vai só no e-mail). Sem confirmação: cria AGENDADO e devolve o `manageToken` uma vez (duplicidade
   * => 409 ALREADY_BOOKED).
   */
  createAppointment: withCaptacaoErrors(async (c) => {
    // Consentimento global SEM cache: a versão aceita tem que ser a vigente no banco (confirmada de novo na transação).
    const consent = await loadFreshConsent();
    const agenda = await loadActiveAgenda(slugParam(c), consent);
    assertPublicLinksConfigured(agendaDeliveryPolicy(agenda));
    const body = await readJson(c);
    const now = new Date();
    if (isHoneypotTriggered(body)) return c.json(fakeAppointmentResponse(agenda, body, now), 201);

    const hasher = requireCaptacaoHasher();
    const parsed = parseAppointmentRequest(agenda, body, hasher, consent);
    const ipHash = hasher.ipHash(clientIp(c));
    const decision = personLimiter.hit(`${agenda.id}:${parsed.personKey}:${ipHash ?? "unknown"}`);
    if (decision.allowed === false) return tooManyRequests(c, decision.retryAfterSeconds);
    // Sem o double opt-in a barreira contra robôs é o CAPTCHA (IP já resolvido, nunca o do proxy).
    if (parsed.resolution.requiresCaptcha) await verifyCaptcha(parsed.input.captchaToken, clientIp(c));

    const prepared = await evaluateAppointment(agenda, parsed);
    const result = await persistAppointment(agenda, prepared, { ipHash, now });
    return c.json(result, 201);
  }),

  getAppointment: withCaptacaoErrors(async (c) => c.json(await getAppointmentByToken(tokenParam(c), new Date()))),

  /** Double opt-in: confirma o pendente pelo token do e-mail (idempotente). */
  confirmAppointment: withCaptacaoErrors(async (c) => c.json(await confirmByToken(tokenParam(c), new Date()))),

  /** O e-mail de cancelamento conta no teto por rede do portador do token (sem pepper: sem teto por rede, o cancelamento segue). */
  cancelAppointment: withCaptacaoErrors(async (c) => c.json(await cancelByToken(tokenParam(c), new Date(), optionalIpHash(c)))),

  /** Exclusão pelo titular (cancela se futuro + anonimiza). */
  eraseAppointment: withCaptacaoErrors(async (c) => c.json(await eraseByToken(tokenParam(c), new Date()))),
};
