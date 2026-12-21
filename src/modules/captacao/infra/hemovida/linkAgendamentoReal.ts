/**
 * Adapter real da porta LinkAgendamento (resposta SIM da convocação por WhatsApp; substitui o stub da fatia 2).
 *  - disponibilidade: a agenda da convocação é CONVOCÁVEL agora na empresa da conversa (mesma regra do disparo: application/convocacaoAgenda.ts)
 *    e há origem pública configurada (CAPTACAO_PUBLIC_BASE_URL); senão a resposta é RESPOSTA_SIM_SEM_AGENDA;
 *  - emitir: token de 32 bytes base64url (mesmo gerador do token do agendamento, infra/captacaoToken.ts), sha256 para o banco e a URL
 *    `<origem>/#/agendar/<agenda>?empresa=<empresa>&cv=<token>`. Quem grava o hash é o caso de uso, na transação da mensagem;
 *  - vitrine: `<origem>/#/agendar?empresa=<empresa>`.
 * O webhook não tem empresa no contexto: as leituras (db() escopado) rodam em runWithTenant(empresa da conversa).
 */
import { db } from "../../../../platform/db/prisma.ts";
import { runWithTenant } from "../../../../platform/tenant/tenantContext.ts";
import { publicOrigin } from "../../application/captacaoConfig.ts";
import type { AgendaConvocavel } from "../../application/convocacaoAgenda.ts";
import type { LinkAgendamento } from "../../application/convocacaoConversaPorts.ts";
import { expiracaoDoLink, urlLinkConvocacao, urlVitrineAgendas } from "../../domain/convocacaoAgenda.ts";
import { generateToken, hashToken } from "../captacaoToken.ts";
import { agendaConvocavel } from "./agendaConvocacaoPrisma.ts";

export type LinkAgendamentoDeps = {
  agendas: Pick<AgendaConvocavel, "verificar">;
  /** Slug da empresa (parâmetro `empresa` da URL pública); null se não existir. */
  empresaSlug: (empresaId: number) => Promise<string | null>;
  /** Origem pública do site (esquema + host); null sem CAPTACAO_PUBLIC_BASE_URL válida. */
  origem: () => string | null;
  noTenant: <T>(empresaId: number, fn: () => Promise<T>) => Promise<T>;
  gerarToken: () => string;
  hash: (token: string) => string;
};

export function createLinkAgendamento(deps: LinkAgendamentoDeps): LinkAgendamento {
  return {
    async disponibilidade({ empresaOperadoraId, agendaId }) {
      if (agendaId == null || !deps.origem()) return false;
      const { motivo } = await deps.noTenant(empresaOperadoraId, () => deps.agendas.verificar(empresaOperadoraId, agendaId));
      return motivo === null;
    },

    async emitir(conversa, agora) {
      const origem = deps.origem();
      if (conversa.agendaId == null || !origem) return null;
      const empresaId = conversa.empresaOperadoraId;
      const [{ agenda, motivo }, empresaSlug] = await deps.noTenant(empresaId, () =>
        Promise.all([deps.agendas.verificar(empresaId, conversa.agendaId), deps.empresaSlug(empresaId)]),
      );
      if (motivo !== null || !agenda || !empresaSlug) return null;
      const token = deps.gerarToken();
      return { url: urlLinkConvocacao(origem, agenda.slug, empresaSlug, token), tokenHash: deps.hash(token), expiraEm: expiracaoDoLink(agora) };
    },

    async vitrine(empresaId) {
      const origem = deps.origem();
      if (!origem) return null;
      const slug = await deps.noTenant(empresaId, () => deps.empresaSlug(empresaId));
      return slug ? urlVitrineAgendas(origem, slug) : null;
    },
  };
}

export const linkAgendamentoReal = createLinkAgendamento({
  agendas: agendaConvocavel,
  empresaSlug: async (empresaId) =>
    (await db().empresaOperadora.findUnique({ where: { id: empresaId }, select: { slug: true } }))?.slug ?? null,
  origem: () => publicOrigin(),
  noTenant: runWithTenant,
  gerarToken: generateToken,
  hash: hashToken,
});
