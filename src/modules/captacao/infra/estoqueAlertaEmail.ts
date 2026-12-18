/**
 * Adapter EstoqueAlertaNotifier -> e-mail interno. NÃO envia: enfileira uma linha por destinatário (um e-mail com todos os tipos do lote) no outbox
 * (captacao_notificacao_outbox); o worker (notificacaoInternaWorker.ts) respeita delay, lote, teto/hora e janela de horário.
 * O alerta de estoque é global, então o notifier percorre as empresas ATIVAS (forEachEmpresa) e enfileira só nas que
 * habilitaram o aviso e têm destinatários. Enfileirar com sucesso conta como "aceito"; desabilitado ou sem destinatários não falha.
 * Se enfileirar falhar em alguma empresa, lança (o job não muda o estado e tenta de novo na próxima rodada).
 */
import type { EstoqueAlertaNotifier } from "../application/estoqueAlertaPorts.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { maskEmail } from "../domain/notificacaoInterna.ts";
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { isMailerEnabled } from "../../../platform/mail/mailer.ts";
import { forEachEmpresa } from "../../../platform/tenant/tenantContext.ts";
import {
  CaptacaoNotificacaoConfigModel,
  CaptacaoNotificacaoDestinatarioModel,
  CaptacaoNotificacaoOutboxModel,
  type NewNotificacao,
} from "./CaptacaoNotificacaoInterna.ts";
import { renderEventos } from "./notificacaoInternaTemplate.ts";

/** Executa `fn` uma vez por empresa ativa; erros por empresa vão para `onError` (mesma assinatura de forEachEmpresa). */
export type PorEmpresa = (fn: () => Promise<void>, onError: (empresaId: number, err: unknown) => void) => Promise<void>;

export const porEmpresaJobs: PorEmpresa = (fn, onError) => forEachEmpresa(fn, onError, { surface: "jobs" });

export class EnfileirarAvisoError extends Error {
  readonly code = "NOTIFICACAO_ENFILEIRAR";
  constructor(readonly empresas: number) {
    super(`falha ao enfileirar o aviso interno em ${empresas} empresa(s)`);
  }
}

/**
 * Enfileira os avisos da EMPRESA DO CONTEXTO: UM e-mail por destinatário com TODOS os tipos do lote (e não um por tipo).
 * Devolve quantas linhas entraram na fila.
 */
export async function enfileirarParaEmpresa(eventos: EstoqueCriticoEvent[]): Promise<number> {
  if (eventos.length === 0) return 0;
  const config = await CaptacaoNotificacaoConfigModel.find();
  if (!config?.enabled) return 0;
  const recipients = await CaptacaoNotificacaoDestinatarioModel.activeRecipients();
  if (recipients.length === 0) return 0;
  // Um e-mail por destinatário; o conteúdo é montado por pessoa só por causa da saudação com o nome.
  const items: NewNotificacao[] = recipients.map(({ email, nome }) => {
    const content = renderEventos(config, eventos, config.timezone, nome);
    return { kind: "ESTOQUE_CRITICO", toEmail: email, toMasked: maskEmail(email), subject: content.subject, text: content.text, html: content.html };
  });
  return (await CaptacaoNotificacaoOutboxModel.enqueueMany(items)).count;
}

export class EmailEstoqueNotifier implements EstoqueAlertaNotifier {
  constructor(private readonly porEmpresa: PorEmpresa = porEmpresaJobs, private readonly mailerAtivo: () => boolean = isMailerEnabled) {}

  async notificar(eventos: EstoqueCriticoEvent[]): Promise<void> {
    // Normalização não gera e-mail (o aviso interno é só de estoque crítico/emergência).
    const criticos = eventos.filter((e) => e.evento !== "estoque.normalizado");
    if (criticos.length === 0) return;
    // Sem SMTP no sistema não há como enviar: não enfileira (a fila não cresce sem destino) e não falha o job.
    if (!this.mailerAtivo()) return;
    let falhas = 0;
    await this.porEmpresa(
      async () => {
        await enfileirarParaEmpresa(criticos);
      },
      (empresaId, err) => {
        falhas++;
        console.error(`[estoqueAlertaEmail] falha ao enfileirar (empresa ${empresaId}): ${safeErrorCode(err)}`);
      },
    );
    if (falhas > 0) throw new EnfileirarAvisoError(falhas);
  }
}
