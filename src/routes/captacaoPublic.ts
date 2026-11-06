import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CaptacaoPublicController as ctl, personLimiter } from "../controllers/captacaoPublic.ts";
import { invalidateAvailability } from "../services/captacaoAvailabilityCache.ts";
import { publicPostGuard } from "../utils/publicRequestGuard.ts";
import { createRateLimiter, rateLimitByIp } from "../utils/rateLimit.ts";

/**
 * Rotas públicas da Captação, montadas em /api/public/captacao (consumidas pelo site da instituição).
 * SEM authMiddleware e sem cookies; CORS próprio (utils/publicCors.ts, aplicado em app.ts).
 * Proteções: rate limit por rede (IPv4 /32, IPv6 /64; + por pessoa+rede na criação), POSTs só JSON e de
 * Origin permitida (publicPostGuard), bodyLimit, honeypot, Cache-Control no-store.
 */
export const readLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
/** Disponibilidade: consulta mais cara (lê os agendamentos do intervalo), limite próprio e menor. */
export const availabilityLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
export const createLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });
export const tokenLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 30 });

/** Limpa todos os limitadores e o cache de disponibilidade (uso em testes). */
export function resetPublicRateLimits() {
  readLimiter.reset();
  availabilityLimiter.reset();
  createLimiter.reset();
  tokenLimiter.reset();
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
captacaoPublic.get("/filtros", rateLimitByIp(readLimiter, "read"), ctl.filters);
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

export default captacaoPublic;
