/**
 * Ao LIGAR o aviso interno (e-mail ou WhatsApp; enabled false -> true), avisa na hora os tipos que JÁ estão no nível de alerta.
 * Sem isso, o job de estoque (que marca "já avisei" mesmo com o aviso desligado) só reenviaria na próxima piora ou no lembrete.
 * Não repete: se já há aviso de estoque na fila/enviado dentro da janela de lembrete, não enfileira de novo (ligar e desligar
 * a chave várias vezes não duplica e-mails). Enfileira no outbox da empresa do contexto (o worker respeita janela, delay,
 * lote e teto/hora) UM aviso por destinatário com todos os tipos críticos. Nunca lança: falhar aqui
 * não pode impedir o salvamento da configuração.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { isMailerEnabled } from "../../../platform/mail/mailer.ts";
import { isWhatsAppEnabled } from "../../../platform/whatsapp/whatsapp.ts";
import { agregarPorTipo, parseSituacao, type EstoqueSanguineoRow, type SituacaoEstoque } from "../domain/estoque.ts";
import { detectarCriticos, eventoDe, type EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { CaptacaoNotificacaoOutboxModel } from "../infra/CaptacaoNotificacaoInterna.ts";
import { CaptacaoNotificacaoWhatsappOutboxModel } from "../infra/CaptacaoNotificacaoWhatsappOutbox.ts";
import { enfileirarParaEmpresa } from "../infra/estoqueAlertaEmail.ts";
import { enfileirarWhatsappParaEmpresa } from "../infra/estoqueAlertaWhatsapp.ts";
import { queryEstoque } from "../infra/hemovida/estoqueQuery.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import { estoqueAlertaConfig } from "./captacaoConfig.ts";

export type AoLigarDeps = {
  /** O canal (SMTP ou Evolution) está configurado no sistema? */
  canalAtivo: () => boolean;
  ler: () => Promise<EstoqueSanguineoRow[]>;
  nivel: () => SituacaoEstoque;
  enfileirar: (eventos: EstoqueCriticoEvent[]) => Promise<number>;
  /** Há aviso de estoque (fila/enviado) criado desde `since`? */
  jaAvisadoDesde: (since: Date) => Promise<boolean>;
  /** Janela anti-repetição (o mesmo intervalo do lembrete do alerta de estoque). */
  janelaMs: () => number;
};

const JANELA_PADRAO_MS = 6 * 3_600_000;

const emailDeps: AoLigarDeps = {
  canalAtivo: isMailerEnabled,
  ler: () => queryEstoque(currentEmpresaId(), true),
  nivel: () => estoqueAlertaConfig().nivel,
  enfileirar: enfileirarParaEmpresa,
  jaAvisadoDesde: (since) => CaptacaoNotificacaoOutboxModel.hasRecentEstoqueAviso(since),
  janelaMs: () => estoqueAlertaConfig().repetirMs || JANELA_PADRAO_MS,
};

const whatsappDeps: AoLigarDeps = {
  ...emailDeps,
  canalAtivo: isWhatsAppEnabled,
  enfileirar: enfileirarWhatsappParaEmpresa,
  jaAvisadoDesde: (since) => CaptacaoNotificacaoWhatsappOutboxModel.hasRecentEstoqueAviso(since),
};

/** Devolve quantas linhas entraram na fila (0 se nada estava crítico, canal sem configuração ou em caso de erro). */
async function avisarAoLigar(now: Date, deps: AoLigarDeps): Promise<number> {
  try {
    if (!deps.canalAtivo()) return 0;
    const criticos = detectarCriticos(agregarPorTipo(await deps.ler()), deps.nivel());
    if (criticos.length === 0) return 0;
    if (await deps.jaAvisadoDesde(new Date(now.getTime() - deps.janelaMs()))) return 0;
    const eventos: EstoqueCriticoEvent[] = criticos.map((i) => {
      const situacao = parseSituacao(i.situacao);
      return { tipoSanguineo: i.tipoSanguineo, situacao, situacaoAnterior: null, quantidade: i.quantidade, minimo: i.minimo, ideal: i.ideal, detectadoEm: now, evento: eventoDe(situacao) };
    });
    return await deps.enfileirar(eventos);
  } catch (err) {
    console.warn(`[notificacaoInterna] não foi possível avisar o estoque crítico ao ligar: ${safeErrorCode(err, "ENFILEIRAR_ERROR")}`);
    return 0;
  }
}

/** Aviso por e-mail interno ao ligar a chave (só com SMTP no sistema). */
export const avisarCriticosAoLigar = (now: Date, deps: AoLigarDeps = emailDeps): Promise<number> => avisarAoLigar(now, deps);

/** Aviso por WhatsApp interno ao ligar a chave (só com a Evolution configurada no env). */
export const avisarCriticosWhatsappAoLigar = (now: Date, deps: AoLigarDeps = whatsappDeps): Promise<number> => avisarAoLigar(now, deps);
