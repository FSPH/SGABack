/**
 * Rotas PÚBLICAS da Captação (/api/public/captacao/*) não têm usuário de onde tirar a empresa: o tenant vem do RECURSO identificado na
 * requisição, sem nunca confiar num id numérico do cliente:
 *  - slug da empresa no caminho (`/e/:empresa/...`): vitrine, página, filtros, agenda (o slug da agenda só é único DENTRO da empresa),
 *    convite por slug da campanha e cadastro de doador;
 *  - token do agendamento (43 caracteres, só o sha256 fica no banco; UNIQUE global) e código curto do convite (UNIQUE global): o próprio
 *    registro conhece a empresa, então estes links JÁ EMITIDOS continuam valendo sem a empresa na URL.
 *
 * Fluxo: resolve a empresa de cada identificador por uma busca MÍNIMA via dbUnscoped (só empresaOperadoraId/slug/isActive; este arquivo é o
 * único de negócio da Captação na allowlist do teste de arquitetura e do eslint), confirma que a empresa está ATIVA e executa o resto da
 * cadeia em runWithTenant(empresa): dali em diante tudo é `db()` escopado, como numa rota autenticada.
 *  - nenhum identificador resolvível, recurso inexistente/anonimizado ou empresa inativa => 404 (sem distinguir os casos);
 *  - empresa com a cobrança bloqueada para a superfície `publico` (gate de cobrança) => 402;
 *  - identificadores de empresas DIFERENTES na mesma requisição (ex.: `/e/A/agendamentos/<token de B>`) => 422.
 * O slug da empresa resolvida fica em `publicEmpresaSlug` (o link curto o devolve para o site montar as demais URLs).
 */
import type { Context, Next } from "hono";
import { dbUnscoped } from "../../../../platform/db/prisma.ts";
import { publicAccessBlock } from "../../../../platform/billing/billingResponse.ts";
import { runWithTenant } from "../../../../platform/tenant/tenantContext.ts";
import { resolveActiveEmpresaBySlug } from "../../../../platform/tenant/empresaResolver.ts";
import { errorResponse, notFound, CaptacaoError } from "../../application/captacaoErrors.ts";
import { hashToken, isWellFormedShortCode, isWellFormedToken } from "../../infra/captacaoToken.ts";

export type PublicRef =
  | { readonly kind: "empresa"; readonly slug: string }
  | { readonly kind: "agendamentoToken"; readonly token: string }
  | { readonly kind: "campanhaShortCode"; readonly code: string };

export const TENANT_MISMATCH = () =>
  new CaptacaoError(422, "TENANT_MISMATCH", "Os recursos informados pertencem a empresas diferentes");

type Resolved = { empresaId: number; slug: string | null };

const SELECT = { empresaOperadoraId: true, empresaOperadora: { select: { isActive: true, slug: true } } } as const;

/** Empresa ATIVA dona do recurso, ou null (malformado, inexistente, anonimizado ou empresa inativa: indistinguíveis). */
export async function resolveEmpresaOf(ref: PublicRef): Promise<Resolved | null> {
  const prisma = dbUnscoped();
  if (ref.kind === "empresa") {
    const empresaId = await resolveActiveEmpresaBySlug(ref.slug);
    return empresaId === null ? null : { empresaId, slug: ref.slug };
  }
  const row =
    ref.kind === "agendamentoToken"
      ? isWellFormedToken(ref.token)
        ? await prisma.captacaoAgendamento.findUnique({ where: { tokenHash: hashToken(ref.token) }, select: SELECT })
        : null
      : isWellFormedShortCode(ref.code)
        ? await prisma.captacaoCampanha.findUnique({ where: { inviteShortCode: ref.code }, select: SELECT })
        : null;
  return row && row.empresaOperadora.isActive ? { empresaId: row.empresaOperadoraId, slug: row.empresaOperadora.slug } : null;
}

export type Identify = (c: Context) => readonly PublicRef[];

/** Mensagem do 404 por tipo de recurso (iguais às dos services, para não mudar o contrato de quem não achou o recurso). */
const NOT_FOUND_MESSAGE: Record<PublicRef["kind"], string> = {
  empresa: "Não encontrado",
  agendamentoToken: "Agendamento não encontrado",
  campanhaShortCode: "Não encontrado",
};

/**
 * Middleware: identifica os recursos da requisição, resolve a empresa (todos precisam concordar) e roda o resto em runWithTenant.
 * Coloque DEPOIS do rate limit da rota (a resolução consulta o banco).
 */
export function tenantFromPublicRefs(identify: Identify) {
  return async (c: Context, next: Next) => {
    const refs = identify(c);
    if (refs.length === 0) return errorResponse(c, notFound());

    const empresas = new Map<number, string | null>();
    for (const ref of refs) {
      const resolved = await resolveEmpresaOf(ref);
      if (resolved === null) return errorResponse(c, notFound(NOT_FOUND_MESSAGE[ref.kind]));
      empresas.set(resolved.empresaId, resolved.slug ?? empresas.get(resolved.empresaId) ?? null);
    }
    if (empresas.size > 1) return errorResponse(c, TENANT_MISMATCH());
    const [[empresaId, slug]] = [...empresas];
    const blocked = await publicAccessBlock(c, empresaId);
    if (blocked) return blocked;
    c.set("publicEmpresaSlug", slug);
    return runWithTenant(empresaId, () => next());
  };
}

const empresaRef = (c: Context): PublicRef[] => {
  const slug = (c.req.param("empresa") ?? "").trim().toLowerCase();
  return slug ? [{ kind: "empresa", slug }] : [];
};

/** `/e/:empresa/...`: a empresa vem do slug do caminho. */
export const tenantFromEmpresaPath = tenantFromPublicRefs(empresaRef);

/** `/agendamentos/:token/...` (e `/e/:empresa/agendamentos/:token/...`): a empresa vem do token; o slug, se houver, precisa concordar. */
export const tenantFromAppointmentToken = tenantFromPublicRefs((c) => [
  ...empresaRef(c),
  { kind: "agendamentoToken", token: c.req.param("token") ?? "" },
]);

/** `/convite-curto/:code` (e `/e/:empresa/convite-curto/:code`): a empresa vem da campanha do código; o slug, se houver, precisa concordar. */
export const tenantFromInviteShortCode = tenantFromPublicRefs((c) => [
  ...empresaRef(c),
  { kind: "campanhaShortCode", code: c.req.param("code") ?? "" },
]);
