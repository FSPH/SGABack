/**
 * Caso de uso `processarRespostaDoador` composto com os adapters reais (usado pelo webhook da Evolution). O link de agendamento ainda
 * é o stub (fatia 4 troca por um adapter real).
 */
import { createProcessarRespostaDoador } from "../../application/convocacaoResposta.ts";
import { unidadeDeTrabalhoResposta } from "./convocacaoRespostaPrisma.ts";
import { linkAgendamentoStub } from "./linkAgendamentoStub.ts";
import { telefoneChaveHmac } from "./telefoneChaveHmac.ts";

export const processarRespostaDoadorReal = createProcessarRespostaDoador({
  uow: unidadeDeTrabalhoResposta,
  hasher: telefoneChaveHmac,
  link: linkAgendamentoStub,
  clock: { now: () => new Date() },
});
