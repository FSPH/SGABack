/**
 * Caso de uso `processarRespostaDoador` composto com os adapters reais (usado pelo webhook da Evolution), inclusive o link de
 * agendamento real (agenda convocável + token com só o hash no banco).
 */
import { createProcessarRespostaDoador } from "../../application/convocacaoResposta.ts";
import { unidadeDeTrabalhoResposta } from "./convocacaoRespostaPrisma.ts";
import { linkAgendamentoReal } from "./linkAgendamentoReal.ts";
import { respostaTemplateReader } from "./hemovidaMensagemTemplatePrisma.ts";
import { telefoneChaveHmac } from "./telefoneChaveHmac.ts";

export const processarRespostaDoadorReal = createProcessarRespostaDoador({
  uow: unidadeDeTrabalhoResposta,
  hasher: telefoneChaveHmac,
  link: linkAgendamentoReal,
  clock: { now: () => new Date() },
  templates: respostaTemplateReader,
});
