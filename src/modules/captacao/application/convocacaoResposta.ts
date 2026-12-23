/**
 * Caso de uso: processar a resposta do doador (mensagem de WhatsApp já autenticada e parseada pelo adapter do provedor).
 * Tudo numa ÚNICA transação por mensagem:
 *  1. idempotência (sha256(instancia:idMensagem) na inbox): já vista => DUPLICADO, nada mais;
 *  2. chave do telefone (HMAC; número que não normaliza => IGNORADO);
 *  3. conversa ABERTA da chave (travada). Sem conversa aberta: só o PARAR segue (bloqueia mesmo assim); o resto => IGNORADO;
 *  4. classificação (`classificarResposta`) e, se for um SIM que pode virar link, a disponibilidade da agenda (porta LinkAgendamento);
 *  5. `transicionar` (domínio) => nova conversa + efeitos; grava a inbox (PROCESSADO, id usado como origem das respostas), a conversa e
 *     executa os efeitos na ordem do domínio (bloquear antes de cancelar pendentes, ambos antes de enfileirar a confirmação).
 *
 * PARAR sem conversa aberta: procura a conversa mais recente da chave (últimos 90 dias) só para saber empresa/convocação e responder
 * nela; sem nenhuma, bloqueia "em silêncio" (sem confirmação: o envio exige empresa e convocação, e não sabemos de onde o número veio).
 * Confirmação de bloqueio só quando o bloqueio é NOVO: quem manda PARAR de novo não recebe outra mensagem.
 * Todo bloqueio (PARAR, recusa de permanência, PARAR em silêncio) também revoga os links de agendamento já emitidos ao telefone (todas
 * as conversas da chave, qualquer empresa), junto com o cancelamento dos pendentes: o prefill do link deixa de expor os dados.
 *
 * Link (EMITIR_LINK, sempre antes da RESPOSTA_SIM no domínio): a porta gera o token e a URL; aqui grava SÓ o hash + validade na conversa
 * (mesma transação) e a URL vai apenas para o texto da RESPOSTA_SIM. Sem link emitido (ex.: agenda sumiu entre a disponibilidade e a
 * emissão) a resposta vira RESPOSTA_SIM_SEM_AGENDA, que leva a vitrine geral de agendas da empresa.
 */
import { hashMensagem, type MensagemRecebida } from "../../../platform/whatsapp/inbound.ts";
import { conversaAberta, transicionar, type Efeito, type TipoResposta, type Transicao } from "../domain/convocacaoConversa.ts";
import { textoResposta } from "../domain/convocacaoRespostaTexto.ts";
import { classificarResposta, type Classificacao } from "../domain/respostaDoador.ts";
import type { Clock } from "./estoqueAlertaPorts.ts";
import type {
  ChaveTelefone,
  ConversaPersistida,
  LinkAgendamento,
  LinkEmitido,
  RepositoriosResposta,
  RespostaTemplateReader,
  TelefoneChaveHasher,
  UnidadeDeTrabalho,
} from "./convocacaoConversaPorts.ts";

export const RESULTADOS_RESPOSTA = ["PROCESSADO", "DUPLICADO", "IGNORADO"] as const;
export type ResultadoResposta = (typeof RESULTADOS_RESPOSTA)[number];

/** Janela da busca da conversa recente no PARAR sem conversa aberta. */
export const JANELA_PARAR_SEM_CONVERSA_DIAS = 90;
const DIA_MS = 24 * 60 * 60 * 1000;

export type ProcessarRespostaDeps = {
  uow: UnidadeDeTrabalho;
  hasher: TelefoneChaveHasher;
  link: LinkAgendamento;
  clock: Clock;
  templates: RespostaTemplateReader;
};

export type ProcessarRespostaDoador = (mensagem: MensagemRecebida) => Promise<ResultadoResposta>;

type Contexto = {
  repos: RepositoriosResposta;
  mensagem: MensagemRecebida;
  hash: string;
  chave: ChaveTelefone;
  busca: readonly string[];
  agora: Date;
};

export function createProcessarRespostaDoador(deps: ProcessarRespostaDeps): ProcessarRespostaDoador {
  /** Mesma decisão do domínio (passo 3 do transicionar): prazo vencido não processa a classificação. */
  const expirou = (c: ConversaPersistida, agora: Date) => agora.getTime() > c.conversa.expiraEm.getTime();

  /** Contato bloqueado: cancela os envios pendentes e revoga os links de agendamento já emitidos, em todas as chaves de busca. */
  async function cancelarDoContato(ctx: Contexto) {
    for (const chave of ctx.busca) {
      await ctx.repos.bloqueios.cancelarPendentes(chave);
      await ctx.repos.bloqueios.revogarLinks(chave);
    }
  }

  async function executarEfeitos(ctx: Contexto, alvo: ConversaPersistida, efeitos: readonly Efeito[], inboxId: bigint) {
    let bloqueioNovo = true;
    let link: LinkEmitido | null = null;
    for (const efeito of efeitos) {
      switch (efeito.tipo) {
        case "BLOQUEAR_CONTATO":
          bloqueioNovo = await ctx.repos.bloqueios.bloquear(ctx.chave.chave, ctx.chave.versao, efeito.motivo);
          break;
        case "CANCELAR_PENDENTES":
          await cancelarDoContato(ctx);
          break;
        case "EMITIR_LINK":
          link = await deps.link.emitir(alvo, ctx.agora);
          if (link) await ctx.repos.conversas.gravarLink(alvo, link);
          break;
        case "ENVIAR_RESPOSTA": {
          if (efeito.resposta === "CONFIRMA_BLOQUEIO" && !bloqueioNovo) break;
          const tipo: TipoResposta = efeito.resposta === "RESPOSTA_SIM" && !link ? "RESPOSTA_SIM_SEM_AGENDA" : efeito.resposta;
          const url = tipo === "RESPOSTA_SIM" ? link!.url : tipo === "RESPOSTA_SIM_SEM_AGENDA" ? await deps.link.vitrine(alvo.empresaOperadoraId) : null;
          const empresaId = alvo.empresaOperadoraId;
          // Só lê o texto personalizado do tipo que o usa (os demais tipos são fixos).
          const personalizados =
            tipo === "RESPOSTA_SIM" ? { respostaSim: await deps.templates.respostaSimComLink(empresaId) } :
            tipo === "RESPOSTA_NAO" ? { respostaNao: await deps.templates.respostaNao(empresaId) } :
            {};
          await ctx.repos.envios.enfileirar({
            empresaOperadoraId: alvo.empresaOperadoraId,
            convocacaoId: alvo.convocacaoId,
            registro: alvo.registro,
            tipo,
            telefone: ctx.mensagem.telefone,
            telefoneChave: ctx.chave.chave,
            conversaId: alvo.id,
            origemInboundId: inboxId,
            texto: textoResposta(tipo, url, personalizados),
          });
          break;
        }
      }
    }
  }

  async function aplicar(ctx: Contexto, alvo: ConversaPersistida, classificacao: Classificacao, t: Transicao): Promise<ResultadoResposta> {
    const inboxId = await ctx.repos.inbox.registrar(ctx.hash, "PROCESSADO", ctx.mensagem.recebidaEm);
    if (inboxId === null) return "DUPLICADO";
    const soExpirou = classificacao !== "PARAR" && conversaAberta(alvo.conversa) && expirou(alvo, ctx.agora);
    await ctx.repos.conversas.salvar(alvo.id, {
      conversa: t.conversa,
      respondidaEm: alvo.respondidaEm ?? (soExpirou ? null : ctx.agora),
      encerradaEm: alvo.encerradaEm ?? (conversaAberta(t.conversa) ? null : ctx.agora),
      agora: ctx.agora,
    });
    await executarEfeitos(ctx, alvo, t.efeitos, inboxId);
    return "PROCESSADO";
  }

  async function pararSemConversaAberta(ctx: Contexto): Promise<ResultadoResposta> {
    const desde = new Date(ctx.agora.getTime() - JANELA_PARAR_SEM_CONVERSA_DIAS * DIA_MS);
    const recente = await ctx.repos.conversas.buscarRecente(ctx.busca, desde);
    if (recente) {
      return aplicar(ctx, recente, "PARAR", transicionar(recente.conversa, { classificacao: "PARAR", agora: ctx.agora, agendaDisponivel: false }));
    }
    // Sem conversa nenhuma: bloqueia em silêncio (não há empresa/convocação para a confirmação).
    const inboxId = await ctx.repos.inbox.registrar(ctx.hash, "PROCESSADO", ctx.mensagem.recebidaEm);
    if (inboxId === null) return "DUPLICADO";
    await ctx.repos.bloqueios.bloquear(ctx.chave.chave, ctx.chave.versao, "PARAR");
    await cancelarDoContato(ctx);
    return "PROCESSADO";
  }

  return async function processarRespostaDoador(mensagem) {
    const agora = deps.clock.now();
    const hash = hashMensagem(mensagem);
    // Fora da transação: sem a chave HMAC configurada falha antes de abrir conexão (a rota responde 503).
    const chave = deps.hasher.calcularChave(mensagem.telefone);
    const busca = chave ? deps.hasher.chavesBusca(mensagem.telefone) : [];

    return deps.uow.transacao(async (repos) => {
      if (await repos.inbox.jaProcessada(hash)) return "DUPLICADO";
      const ignorar = async (): Promise<ResultadoResposta> =>
        (await repos.inbox.registrar(hash, "IGNORADO", mensagem.recebidaEm)) === null ? "DUPLICADO" : "IGNORADO";
      if (!chave) return ignorar();

      const ctx: Contexto = { repos, mensagem, hash, chave, busca, agora };
      const classificacao = classificarResposta(mensagem.texto);
      const aberta = await repos.conversas.buscarAberta(busca);
      if (!aberta) return classificacao === "PARAR" ? pararSemConversaAberta(ctx) : ignorar();

      const podeEmitirLink = classificacao === "SIM" && aberta.conversa.estado === "AGUARDANDO_RESPOSTA" && !expirou(aberta, agora);
      const agendaDisponivel = podeEmitirLink ? await deps.link.disponibilidade(aberta) : false;
      return aplicar(ctx, aberta, classificacao, transicionar(aberta.conversa, { classificacao, agora, agendaDisponivel }));
    });
  };
}
