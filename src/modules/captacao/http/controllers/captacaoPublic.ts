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
} from "../../application/captacaoBooking.ts";
import { CaptacaoPaginaModel } from "../../infra/CaptacaoPaginaAgendamento.ts";
import { getPublicBookingPage } from "../../application/captacaoPaginaAdmin.ts";
import { verifyCaptcha } from "../../infra/captacaoCaptcha.ts";
import { getPublicInvite, resolveInviteShortCode } from "../../application/captacaoConvite.ts";
import { assertDonorProfileEnabled, eraseDonorWithCode, requestDonorCode, verifyDonorCode } from "../../application/captacaoDonor.ts";
import { CaptacaoError, parseOrThrow, readJson, withCaptacaoErrors } from "../../application/captacaoErrors.ts";
import { AptidaoTempoSchema, type AptidaoTempoInput } from "../../domain/aptidaoTempo.ts";
import { verificarAptidaoTempo } from "../../application/captacaoAptidaoTempo.ts";
import { DonorCodeRequestSchema, DonorCodeVerifySchema, type DonorCodeRequestInput, type DonorCodeVerifyInput } from "../../domain/captacao.ts";
import { agendaDeliveryPolicy } from "../../domain/captacaoDelivery.ts";
import { CaptacaoPepperError, captacaoHasherFromEnv, requireCaptacaoHasher } from "../../infra/captacaoToken.ts";
import { prefillConvocacaoReal } from "../../infra/hemovida/convocacaoPrefillReal.ts";
import { clientIp, createRateLimiter, tooManyRequests } from "../../../../platform/http/rateLimit.ts";
import { currentEmpresaId } from "../../../../platform/tenant/tenantContext.ts";

/**
 * Mesma pessoa (personKey) na mesma agenda A PARTIR DA MESMA REDE (ipHash): tentativas por hora que passaram
 * da validação do corpo (inclui inelegíveis). Chave com a rede: um terceiro que só conhece o CPF/e-mail não
 * consegue bloquear o agendamento do titular a partir de outra rede.
 */
export const personLimiter = createRateLimiter({ windowMs: 60 * 60_000, max: 5 });

/**
 * Cadastro de doador, por EMPRESA + lookup_key (HMAC do par CPF + e-mail), independente da rede: pedidos de código por hora
 * e tentativas de verificação/exclusão por 10 min. Vale igual com ou sem cadastro (não revela existência).
 */
export const donorCodeKeyLimiter = createRateLimiter({ windowMs: 60 * 60_000, max: 5 });
export const donorVerifyKeyLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });

const slugParam = (c: Context) => c.req.param("slug") ?? "";
const tokenParam = (c: Context) => c.req.param("token") ?? "";
/** Convite da campanha fechada nos GETs: `?c=<token>` (só string; array/ausente => null e o gate responde 404/REPLACED). */
const inviteQuery = (c: Context) => c.req.query("c") ?? null;

/**
 * Convite no corpo do POST (`inviteToken`), lido SEM validar o resto e sem lançar: JSON inválido segue para readJson (400) e
 * qualquer tipo que não seja string vira null. O corpo é cacheado pelo Hono, então readJson lê o mesmo.
 */
async function peekInviteToken(c: Context): Promise<string | null> {
  try {
    const body: unknown = await c.req.json();
    const token = body && typeof body === "object" ? (body as Record<string, unknown>).inviteToken : null;
    return typeof token === "string" ? token : null;
  } catch {
    return null;
  }
}

function optionalIpHash(c: Context): string | null {
  try {
    return captacaoHasherFromEnv().ipHash(clientIp(c));
  } catch (err) {
    if (err instanceof CaptacaoPepperError) return null;
    throw err;
  }
}

/** Regras da página de agendamento (configuração única). Falha de leitura não derruba: cai no padrão restritivo só para publicação. */
async function pageRules() {
  return CaptacaoPaginaModel.get();
}

const pageClosed = () => new CaptacaoError(503, "PAGE_UNPUBLISHED", "O agendamento online está temporariamente indisponível");

/** Controller fino das rotas públicas da Captação (sem auth, sem cookie). */
export const CaptacaoPublicController = {
  listAgendas: withCaptacaoErrors(async (c) => c.json(await listPublicAgendas(c.req.query()))),

  /** Configuração pública da página (aparência, serviços, regras, textos e sites autorizados a incorporar). */
  page: withCaptacaoErrors(async (c) => c.json(await getPublicBookingPage())),

  filters: withCaptacaoErrors(async (c) => c.json(await listPublicFilters())),

  getAgenda: withCaptacaoErrors(async (c) => c.json(await getPublicAgenda(slugParam(c), inviteQuery(c)))),

  availability: withCaptacaoErrors(async (c) =>
    c.json(await getPublicAvailability(slugParam(c), c.req.query(), new Date(), inviteQuery(c))),
  ),

  /** Página do convite da campanha fechada: OK | REPLACED | CLOSED (sempre 200; ver captacaoConvite). */
  invite: withCaptacaoErrors(async (c) => c.json(await getPublicInvite(slugParam(c), inviteQuery(c), new Date()))),

  /**
   * Link curto /c/<código> -> { empresa, slug, token }; 404 genérico. `empresa` = slug da empresa dona da campanha (resolvida pelo código,
   * pelo middleware): o site monta com ele as URLs `/e/<empresa>/...` do restante do fluxo.
   */
  inviteShort: withCaptacaoErrors(async (c) =>
    c.json({ empresa: (c.get("publicEmpresaSlug") as string | null) ?? null, ...(await resolveInviteShortCode(c.req.param("code") ?? "")) }),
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
    const page = await pageRules();
    if (!page.published) throw pageClosed();
    const consent = await loadFreshConsent();
    const inviteToken = await peekInviteToken(c);
    const agenda = await loadActiveAgenda(slugParam(c), consent, inviteToken);
    assertPublicLinksConfigured(agendaDeliveryPolicy(agenda));
    const body = await readJson(c);
    // "Guardar meus dados" desligado na página: a intenção de guardar é ignorada (nada é gravado no cadastro de doador).
    if (!page.allowSaveData && body && typeof body === "object") (body as Record<string, unknown>).saveProfile = false;
    const now = new Date();
    if (isHoneypotTriggered(body)) return c.json(fakeAppointmentResponse(agenda, body, now), 201);

    const hasher = requireCaptacaoHasher();
    const parsed = parseAppointmentRequest(agenda, body, hasher, consent);
    const ipHash = hasher.ipHash(clientIp(c));
    const decision = personLimiter.hit(`${agenda.id}:${parsed.personKey}:${ipHash ?? "unknown"}`);
    if (decision.allowed === false) return tooManyRequests(c, decision.retryAfterSeconds);
    // Sem o double opt-in a barreira contra robôs é o CAPTCHA (IP já resolvido, nunca o do proxy).
    if (parsed.resolution.requiresCaptcha) await verifyCaptcha(parsed.input.captchaToken, clientIp(c));

    const prepared = await evaluateAppointment(agenda, parsed, consent);
    const result = await persistAppointment(agenda, prepared, { ipHash, now, inviteToken });
    return c.json(result, 201);
  }),

  /**
   * Pedido de código do cadastro de doador. Recurso desligado => 503. Sempre 202 `{ ok: true }` (exista ou não
   * cadastro). CAPTCHA obrigatório em qualquer política de agenda; depois, limite por lookup_key; o teto por
   * destinatário/rede de e-mail é o orçamento (captacao_email_quota) dentro do service.
   */
  requestDonorCode: withCaptacaoErrors(async (c) => {
    assertDonorProfileEnabled();
    if (!(await pageRules()).allowRecover) throw new CaptacaoError(403, "RECOVER_DISABLED", "A recuperação de dados está desligada");
    const input = parseOrThrow(DonorCodeRequestSchema, await readJson(c)) as DonorCodeRequestInput;
    const hasher = requireCaptacaoHasher();
    await verifyCaptcha(input.captchaToken, clientIp(c));
    const decision = donorCodeKeyLimiter.hit(`${currentEmpresaId()}:${hasher.donorLookupKey(input.cpf, input.email)}`);
    if (decision.allowed === false) return tooManyRequests(c, decision.retryAfterSeconds);
    await requestDonorCode(input, { ipHash: hasher.ipHash(clientIp(c)), now: new Date() });
    return c.json({ ok: true }, 202);
  }),

  /**
   * Aptidão do doador POR TEMPO (nome + nascimento + CPF opcional) contra o Hemovida: só informa, o agendamento segue. 200 sempre que o corpo
   * for válido; "não achou" e "CPF divergente" têm a mesma resposta (sem oráculo). Nada do corpo vai para log.
   */
  aptidaoTempo: withCaptacaoErrors(async (c) => c.json(await verificarAptidaoTempo(parseOrThrow(AptidaoTempoSchema, await readJson(c)) as AptidaoTempoInput))),

  /** Código PREFILL válido => dados para pré-preencher; qualquer falha => 400 INVALID_CODE. */
  verifyDonorCode: withCaptacaoErrors(async (c) => {
    assertDonorProfileEnabled();
    if (!(await pageRules()).allowRecover) throw new CaptacaoError(403, "RECOVER_DISABLED", "A recuperação de dados está desligada");
    const input = parseOrThrow(DonorCodeVerifySchema, await readJson(c)) as DonorCodeVerifyInput;
    const decision = donorVerifyKeyLimiter.hit(`${currentEmpresaId()}:${requireCaptacaoHasher().donorLookupKey(input.cpf, input.email)}`);
    if (decision.allowed === false) return tooManyRequests(c, decision.retryAfterSeconds);
    return c.json({ donor: await verifyDonorCode(input, new Date()) });
  }),

  /** Código ERASE válido => apaga o cadastro; qualquer falha => 400 INVALID_CODE. */
  eraseDonor: withCaptacaoErrors(async (c) => {
    assertDonorProfileEnabled();
    const input = parseOrThrow(DonorCodeVerifySchema, await readJson(c)) as DonorCodeVerifyInput;
    const decision = donorVerifyKeyLimiter.hit(`${currentEmpresaId()}:${requireCaptacaoHasher().donorLookupKey(input.cpf, input.email)}`);
    if (decision.allowed === false) return tooManyRequests(c, decision.retryAfterSeconds);
    await eraseDonorWithCode(input, new Date());
    return c.json({ erased: true as const });
  }),

  getAppointment: withCaptacaoErrors(async (c) => c.json(await getAppointmentByToken(tokenParam(c), new Date()))),

  /** Double opt-in: confirma o pendente pelo token do e-mail (idempotente). */
  confirmAppointment: withCaptacaoErrors(async (c) => c.json(await confirmByToken(tokenParam(c), new Date()))),

  /** O e-mail de cancelamento conta no teto por rede do portador do token (sem pepper: sem teto por rede, o cancelamento segue). */
  cancelAppointment: withCaptacaoErrors(async (c) => {
    if (!(await pageRules()).allowCancel) throw new CaptacaoError(403, "CANCEL_DISABLED", "O cancelamento pelo código está desligado");
    return c.json(await cancelByToken(tokenParam(c), new Date(), optionalIpHash(c)));
  }),

  /** Exclusão pelo titular (cancela se futuro + anonimiza; apaga também o cadastro de doador do par CPF + e-mail). */
  eraseAppointment: withCaptacaoErrors(async (c) => c.json(await eraseByToken(tokenParam(c), new Date()))),

  /**
   * Link da convocação por WhatsApp (`cv`): agenda + prefill (nome, telefone, nascimento) do doador, na empresa do caminho. Token
   * inválido/expirado/de outra empresa => o mesmo 404 LINK_INVALIDO.
   */
  convocacaoPrefill: withCaptacaoErrors(async (c) => c.json(await prefillConvocacaoReal(currentEmpresaId(), tokenParam(c)))),
};
