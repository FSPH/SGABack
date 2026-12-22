import { Hono } from "hono";
import { bodyLimit } from "../../../../platform/http/bodyLimit.ts";
import { CaptacaoPublicController as ctl, donorCodeKeyLimiter, donorVerifyKeyLimiter, personLimiter } from "../controllers/captacaoPublic.ts";
import { invalidateAvailability } from "../../application/captacaoAvailabilityCache.ts";
import { publicPostGuard } from "../../../../platform/http/publicRequestGuard.ts";
import { createRateLimiter, rateLimitByIp } from "../../../../platform/http/rateLimit.ts";
import { tenantFromAppointmentToken, tenantFromEmpresaPath, tenantFromInviteShortCode } from "../middleware/publicTenant.ts";

/**
 * Rotas públicas da Captação, montadas em /api/public/captacao (consumidas pelo site da instituição).
 * SEM authMiddleware e sem cookies; CORS próprio (platform/http/publicCors.ts, aplicado em app.ts).
 * A EMPRESA vem do recurso (middleware/publicTenant.ts): slug da empresa em `/e/:empresa/...`, ou o próprio registro (token do agendamento,
 * código curto do convite).
 * Proteções: rate limit por rede (IPv4 /32, IPv6 /64; + por pessoa+rede na criação), POSTs só JSON e de
 * Origin permitida (publicPostGuard), bodyLimit, honeypot, Cache-Control no-store.
 */
export const readLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
/** Disponibilidade: consulta mais cara (lê os agendamentos do intervalo), limite próprio e menor. */
export const availabilityLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
export const createLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });
export const tokenLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 30 });
/** Aptidão por tempo (consulta ao Hemovida por nome + nascimento + CPF): restrita, por rede. */
export const aptidaoLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });
/** Cadastro de doador (pedido de código, verificação, exclusão): por rede; por lookup_key no controller. */
export const donorLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });

/** Convite de campanha fechada: página (por token de 256 bits) e link curto (40 bits: limite menor, contra varredura de códigos). */
export const inviteLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 60 });
export const inviteShortLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 20 });
/** Link da convocação por WhatsApp (token de 256 bits; o prefill traz dados do doador: limite próprio, como o token do agendamento). */
export const convocacaoLinkLimiter = createRateLimiter({ windowMs: 10 * 60_000, max: 30 });

/** Limpa todos os limitadores e o cache de disponibilidade (uso em testes). */
export function resetPublicRateLimits() {
  readLimiter.reset();
  availabilityLimiter.reset();
  createLimiter.reset();
  tokenLimiter.reset();
  donorLimiter.reset();
  aptidaoLimiter.reset();
  inviteLimiter.reset();
  inviteShortLimiter.reset();
  convocacaoLinkLimiter.reset();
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

/**
 * Rotas por EMPRESA, em `/e/:empresa/...` (slug da empresa, identificador público e estável): o slug da agenda/campanha só é único dentro
 * da empresa. Sem a empresa na URL estas rotas não existem (404): não há como adivinhar de qual empresa é um slug. Em cada rota o rate limit
 * vem ANTES da resolução da empresa (que consulta o banco).
 */
const empresaScoped = new Hono();

empresaScoped.get("/agendas", rateLimitByIp(readLimiter, "read"), tenantFromEmpresaPath, ctl.listAgendas);
/** Configuração da página de agendamento (aparência, regras, textos, sites autorizados): só o que a vitrine precisa. */
empresaScoped.get("/pagina", rateLimitByIp(readLimiter, "read"), tenantFromEmpresaPath, ctl.page);
empresaScoped.get("/filtros", rateLimitByIp(readLimiter, "read"), tenantFromEmpresaPath, ctl.filters);
/** Convite da campanha fechada (sem auth; whitelist estrita; REPLACED idêntico para tudo que não for um convite vigente). */
empresaScoped.get("/convite/:slug", rateLimitByIp(inviteLimiter, "invite"), tenantFromEmpresaPath, ctl.invite);
/** Link da convocação por WhatsApp: agenda + prefill do doador (só nome/telefone/nascimento; sem CPF/e-mail). 404 único LINK_INVALIDO. */
empresaScoped.get("/convocacao/:token", rateLimitByIp(convocacaoLinkLimiter, "convocacao-link"), tenantFromEmpresaPath, ctl.convocacaoPrefill);
empresaScoped.get("/agendas/:slug", rateLimitByIp(readLimiter, "read"), tenantFromEmpresaPath, ctl.getAgenda);
empresaScoped.get("/agendas/:slug/disponibilidade", rateLimitByIp(availabilityLimiter, "availability"), tenantFromEmpresaPath, ctl.availability);
empresaScoped.post(
  "/agendas/:slug/agendamentos",
  publicPostGuard,
  rateLimitByIp(createLimiter, "create"),
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "Corpo da requisição muito grande", code: "PAYLOAD_TOO_LARGE" }, 413),
  }),
  tenantFromEmpresaPath,
  ctl.createAppointment,
);

/**
 * Cadastro de doador reutilizável (CAPTACAO_DONOR_KEY; sem a chave => 503), POR EMPRESA (o cadastro é da empresa). Código de 6 dígitos por e-mail:
 * /codigo responde SEMPRE 202 (exista ou não cadastro); /verificar e /excluir falham todos com 400 INVALID_CODE.
 */
const donorIp = rateLimitByIp(donorLimiter, "donor");
const donorBody = bodyLimit({
  maxSize: MAX_BODY_BYTES,
  onError: (c) => c.json({ error: "Corpo da requisição muito grande", code: "PAYLOAD_TOO_LARGE" }, 413),
});
empresaScoped.post("/doador/aptidao-tempo", publicPostGuard, rateLimitByIp(aptidaoLimiter, "aptidao"), donorBody, tenantFromEmpresaPath, ctl.aptidaoTempo);
empresaScoped.post("/doadores/codigo", publicPostGuard, donorIp, donorBody, tenantFromEmpresaPath, ctl.requestDonorCode);
empresaScoped.post("/doadores/verificar", publicPostGuard, donorIp, donorBody, tenantFromEmpresaPath, ctl.verifyDonorCode);
empresaScoped.post("/doadores/excluir", publicPostGuard, donorIp, donorBody, tenantFromEmpresaPath, ctl.eraseDonor);

/**
 * Rotas por REGISTRO: o link curto do convite e o token do agendamento já identificam a empresa (UNIQUE global; só o hash do token fica
 * no banco), então os links JÁ EMITIDOS continuam valendo sem a empresa na URL. Montadas na raiz e também em `/e/:empresa/...`
 * (aí a empresa do caminho precisa ser a do registro: senão 422).
 */
function mountRecordRoutes(router: Hono) {
  router.get("/convite-curto/:code", rateLimitByIp(inviteShortLimiter, "invite-short"), tenantFromInviteShortCode, ctl.inviteShort);
  router.get("/agendamentos/:token", rateLimitByIp(tokenLimiter, "token"), tenantFromAppointmentToken, ctl.getAppointment);
  /** Double opt-in: o link do e-mail leva ao site, que chama este POST (nunca GET: scanners de link pré-carregam). */
  router.post("/agendamentos/:token/confirmar", publicPostGuard, rateLimitByIp(tokenLimiter, "token"), tenantFromAppointmentToken, ctl.confirmAppointment);
  router.post("/agendamentos/:token/cancelar", publicPostGuard, rateLimitByIp(tokenLimiter, "token"), tenantFromAppointmentToken, ctl.cancelAppointment);
  /** LGPD: o titular apaga os próprios dados (cancela se futuro + anonimiza). */
  router.post("/agendamentos/:token/excluir", publicPostGuard, rateLimitByIp(tokenLimiter, "token"), tenantFromAppointmentToken, ctl.eraseAppointment);
}
mountRecordRoutes(captacaoPublic);
mountRecordRoutes(empresaScoped);

captacaoPublic.route("/e/:empresa", empresaScoped);

export default captacaoPublic;
