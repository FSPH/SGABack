/**
 * Caso de uso PÚBLICO: o site abre o link da convocação (`...?empresa=<slug>&cv=<token>`) e pede o pré-preenchimento do agendamento.
 *  - token mal formado, inexistente, expirado, de outra empresa ou de convocação sem agenda => o MESMO 404 LINK_INVALIDO (nada revela
 *    qual dos casos foi);
 *  - a conversa é buscada pelo sha256 do token DENTRO da empresa do caminho (nunca cross-tenant);
 *  - prefill só com nome, telefone (ajustado pela empresa) e data de nascimento do espelho Hemovida (o espelho não tem CPF/e-mail);
 *    doador que saiu do espelho => `prefill: {}`.
 */
import { CaptacaoError } from "./captacaoErrors.ts";
import type { ConversaPorLinkReader } from "./convocacaoConversaPorts.ts";
import type { Clock } from "./estoqueAlertaPorts.ts";
import type { LerDadosPrefill } from "./hemovidaDonors.ts";

export type PrefillConvocacao = {
  agendaSlug: string;
  prefill: { name?: string; phone?: string; birthDate?: string };
};

export const linkInvalido = () => new CaptacaoError(404, "LINK_INVALIDO", "Link inválido ou expirado");

export type PrefillConvocacaoDeps = {
  conversas: ConversaPorLinkReader;
  doador: LerDadosPrefill;
  clock: Clock;
  /** Formato do token (o mesmo do agendamento): lixo não consulta o banco. */
  bemFormado: (token: string) => boolean;
  hash: (token: string) => string;
};

export function createPrefillConvocacao(deps: PrefillConvocacaoDeps) {
  return async function prefillConvocacao(empresaId: number, token: string): Promise<PrefillConvocacao> {
    if (!deps.bemFormado(token)) throw linkInvalido();
    const conversa = await deps.conversas.buscar(empresaId, deps.hash(token), deps.clock.now());
    if (!conversa || !conversa.agendaSlug) throw linkInvalido();
    const dados = await deps.doador(empresaId, conversa.registro);
    const prefill: PrefillConvocacao["prefill"] = {};
    if (dados?.nome.trim()) prefill.name = dados.nome.trim();
    if (dados?.telefone) prefill.phone = dados.telefone;
    if (dados?.dataNascimento) prefill.birthDate = dados.dataNascimento;
    return { agendaSlug: conversa.agendaSlug, prefill };
  };
}
