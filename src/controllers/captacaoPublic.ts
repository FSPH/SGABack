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
  loadActiveAgenda,
  loadFreshConsent,
  parseAppointmentRequest,
  persistAppointment,
} from "../services/captacaoBooking.ts";
import { readJson, withCaptacaoErrors } from "../services/captacaoErrors.ts";
import { requireCaptacaoHasher } from "../services/captacaoToken.ts";
import { clientIp, createRateLimiter, tooManyRequests } from "../utils/rateLimit.ts";

/**
 * Mesma pessoa (personKey) na mesma agenda A PARTIR DA MESMA REDE (ipHash): tentativas por hora que passaram
 * da validação do corpo (inclui inelegíveis). Chave com a rede: um terceiro que só conhece o CPF/e-mail não
 * consegue bloquear o agendamento do titular a partir de outra rede.
 */
export const personLimiter = createRateLimiter({ windowMs: 60 * 60_000, max: 5 });

const slugParam = (c: Context) => c.req.param("slug") ?? "";
const tokenParam = (c: Context) => c.req.param("token") ?? "";

/** Controller fino das rotas públicas da Captação (sem auth, sem cookie). */
export const CaptacaoPublicController = {
  listAgendas: withCaptacaoErrors(async (c) => c.json(await listPublicAgendas())),

  getAgenda: withCaptacaoErrors(async (c) => c.json(await getPublicAgenda(slugParam(c)))),

  availability: withCaptacaoErrors(async (c) =>
    c.json(await getPublicAvailability(slugParam(c), c.req.query(), new Date())),
  ),

  /**
   * Ordem: consentimento global (sem cache) + agenda -> links públicos configurados (503) -> corpo -> honeypot (201 falso, nada gravado) ->
   * validação/consentimento -> limite por pessoa+rede -> elegibilidade/idade (422 sem persistir) -> transação
   * com a agenda travada (cria PENDENTE_CONFIRMACAO, ou, se a pessoa já tem agendamento no dia, a mesma
   * resposta sem gravar; o token vai só no e-mail).
   */
  createAppointment: withCaptacaoErrors(async (c) => {
    // Consentimento global SEM cache: a versão aceita tem que ser a vigente no banco (confirmada de novo na transação).
    const consent = await loadFreshConsent();
    const agenda = await loadActiveAgenda(slugParam(c), consent);
    assertPublicLinksConfigured();
    const body = await readJson(c);
    const now = new Date();
    if (isHoneypotTriggered(body)) return c.json(fakeAppointmentResponse(agenda, body, now), 201);

    const hasher = requireCaptacaoHasher();
    const parsed = parseAppointmentRequest(agenda, body, hasher, consent);
    const ipHash = hasher.ipHash(clientIp(c));
    const decision = personLimiter.hit(`${agenda.id}:${parsed.personKey}:${ipHash ?? "unknown"}`);
    if (decision.allowed === false) return tooManyRequests(c, decision.retryAfterSeconds);

    const prepared = await evaluateAppointment(agenda, parsed);
    const result = await persistAppointment(agenda, prepared, { ipHash, now });
    return c.json(result, 201);
  }),

  getAppointment: withCaptacaoErrors(async (c) => c.json(await getAppointmentByToken(tokenParam(c), new Date()))),

  /** Double opt-in: confirma o pendente pelo token do e-mail (idempotente). */
  confirmAppointment: withCaptacaoErrors(async (c) => c.json(await confirmByToken(tokenParam(c), new Date()))),

  cancelAppointment: withCaptacaoErrors(async (c) => c.json(await cancelByToken(tokenParam(c), new Date()))),

  /** Exclusão pelo titular (cancela se futuro + anonimiza). */
  eraseAppointment: withCaptacaoErrors(async (c) => c.json(await eraseByToken(tokenParam(c), new Date()))),
};
