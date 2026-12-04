import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CaptacaoPublicController as ctl, donorCodeKeyLimiter, donorVerifyKeyLimiter, personLimiter } from "../controllers/captacaoPublic.ts";
import { invalidateAvailability } from "../../application/captacaoAvailabilityCache.ts";
import { publicPostGuard } from "../../../../platform/http/publicRequestGuard.ts";
import { createRateLimiter, rateLimitByIp } from "../../../../platform/http/rateLimit.ts";

/**
 * Rotas públicas da Captação, montadas em /api/public/captacao (consumidas pelo site da instituição).
 * SEM authMiddleware e sem cookies; CORS próprio (platform/http/publicCors.ts, aplicado em app.ts).
 * Proteções: rate limit por rede (IPv4 /32, IPv6 /64; + por pessoa+rede na criação), POSTs só JSON e de
 * Origin permitida (publicPostGuard), bodyLimit, honeypot, Cache-Control no-store.
 */
export const readLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
/** Disponibilidade: consulta mais cara (lê os agendamentos do intervalo), limite próprio e menor. */
export const availabilityLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
export const createLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });
export const tokenLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 30 });
/** Cadastro de doador (pedido de código, verificação, exclusão): por rede; por lookup_key no controller. */
export const donorLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });

/** Convite de campanha fechada: página (por token de 256 bits) e link curto (40 bits: limite menor, contra varredura de códigos). */
export const inviteLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 60 });
export const inviteShortLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 20 });

/** Limpa todos os limitadores e o cache de disponibilidade (uso em testes). */
export function resetPublicRateLimits() {
  readLimiter.reset();
  availabilityLimiter.reset();
  createLimiter.reset();
  tokenLimiter.reset();
  donorLimiter.reset();
  inviteLimiter.reset();
  inviteShortLimiter.reset();
  donorCodeKeyLimiter.reset();
  donorVerifyKeyLimiter.reset();
  personLimiter.reset();
  invalidateAvailability();
}

const MAX_BODY_BYTES = 16 * 1024;

const captacaoPublic = new Hono();

captacaoPublic.use(async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
});
// A API só devolve JSON: nosniff, e Referer nunca sai (os links do site levam o token no fragmento).
captacaoPublic.use(async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
});

captacaoPublic.get("/agendas", rateLimitByIp(readLimiter, "read"), ctl.listAgendas);
/** Configuração da página de agendamento (aparência, regras, textos, sites autorizados): só o que a vitrine precisa. */
captacaoPublic.get("/pagina", rateLimitByIp(readLimiter, "read"), ctl.page);
captacaoPublic.get("/filtros", rateLimitByIp(readLimiter, "read"), ctl.filters);
/** Convite da campanha fechada (sem auth; whitelist estrita; REPLACED idêntico para tudo que não for um convite vigente). */
captacaoPublic.get("/convite/:slug", rateLimitByIp(inviteLimiter, "invite"), ctl.invite);
captacaoPublic.get("/convite-curto/:code", rateLimitByIp(inviteShortLimiter, "invite-short"), ctl.inviteShort);
captacaoPublic.get("/agendas/:slug", rateLimitByIp(readLimiter, "read"), ctl.getAgenda);
captacaoPublic.get("/agendas/:slug/disponibilidade", rateLimitByIp(availabilityLimiter, "availability"), ctl.availability);
captacaoPublic.post(
  "/agendas/:slug/agendamentos",
  publicPostGuard,
  rateLimitByIp(createLimiter, "create"),
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "Corpo da requisição muito grande", code: "PAYLOAD_TOO_LARGE" }, 413),
  }),
  ctl.createAppointment,
);
captacaoPublic.get("/agendamentos/:token", rateLimitByIp(tokenLimiter, "token"), ctl.getAppointment);
/** Double opt-in: o link do e-mail leva ao site, que chama este POST (nunca GET: scanners de link pré-carregam). */
captacaoPublic.post("/agendamentos/:token/confirmar", publicPostGuard, rateLimitByIp(tokenLimiter, "token"), ctl.confirmAppointment);
captacaoPublic.post("/agendamentos/:token/cancelar", publicPostGuard, rateLimitByIp(tokenLimiter, "token"), ctl.cancelAppointment);
/** LGPD: o titular apaga os próprios dados (cancela se futuro + anonimiza). */
captacaoPublic.post("/agendamentos/:token/excluir", publicPostGuard, rateLimitByIp(tokenLimiter, "token"), ctl.eraseAppointment);

/**
 * Cadastro de doador reutilizável (CAPTACAO_DONOR_KEY; sem a chave => 503). Código de 6 dígitos por e-mail:
 * /codigo responde SEMPRE 202 (exista ou não cadastro); /verificar e /excluir falham todos com 400 INVALID_CODE.
 */
const donorIp = rateLimitByIp(donorLimiter, "donor");
const donorBody = bodyLimit({
  maxSize: MAX_BODY_BYTES,
  onError: (c) => c.json({ error: "Corpo da requisição muito grande", code: "PAYLOAD_TOO_LARGE" }, 413),
});
captacaoPublic.post("/doadores/codigo", publicPostGuard, donorIp, donorBody, ctl.requestDonorCode);
captacaoPublic.post("/doadores/verificar", publicPostGuard, donorIp, donorBody, ctl.verifyDonorCode);
captacaoPublic.post("/doadores/excluir", publicPostGuard, donorIp, donorBody, ctl.eraseDonor);

export default captacaoPublic;
