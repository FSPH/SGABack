/**
 * STUB da porta LinkAgendamento (fatia 2 do webhook de respostas). A convocação ainda não tem a agenda integrada (agendaId chega na
 * fatia 4), então:
 *  - `disponibilidade` responde sempre `false` => o SIM recebe RESPOSTA_SIM_SEM_AGENDA (nunca promete um link que não existe);
 *  - `emitir` é no-op (não é chamado enquanto a disponibilidade for `false`).
 * A FATIA 4 substitui este arquivo por um adapter real: vagas da agenda (captacao_agendas) + emissão do token do link (só o hash em
 * hemovida_convocacao_conversa.link_token_hash, com link_expira_em), na mesma transação do webhook.
 */
import type { LinkAgendamento } from "../../application/convocacaoConversaPorts.ts";

export const linkAgendamentoStub: LinkAgendamento = {
  async disponibilidade() {
    return false;
  },
  async emitir() {
    // no-op até a fatia 4 (ver o topo do arquivo)
  },
};
