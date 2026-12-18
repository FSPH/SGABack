/**
 * Adapter EstoqueAlertaNotifier -> WhatsApp interno. NÃO envia: enfileira uma linha por destinatário (uma mensagem com todos os tipos do lote)
 * no outbox (captacao_notif_wa_outbox); o worker (notificacaoWhatsappWorker.ts) respeita delay, lote, teto/hora e janela de horário.
 * Mesmo desenho de estoqueAlertaEmail.ts: percorre as empresas ATIVAS e enfileira só nas que habilitaram e têm destinatários.
 * Se enfileirar falhar em alguma empresa, lança (o job não muda o estado e tenta de novo na próxima rodada).
 */
import type { EstoqueAlertaNotifier } from "../application/estoqueAlertaPorts.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { maskPhone } from "../domain/notificacaoWhatsapp.ts";
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { isWhatsAppEnabled } from "../../../platform/whatsapp/whatsapp.ts";
import { CaptacaoNotificacaoWhatsappConfigModel, CaptacaoNotificacaoWhatsappDestinatarioModel } from "./CaptacaoNotificacaoWhatsapp.ts";
import { CaptacaoNotificacaoWhatsappOutboxModel, type NewWhatsapp } from "./CaptacaoNotificacaoWhatsappOutbox.ts";
import { EnfileirarAvisoError, porEmpresaJobs, type PorEmpresa } from "./estoqueAlertaEmail.ts";
import { renderWhatsapp } from "./notificacaoWhatsappTemplate.ts";

/** Enfileira os avisos da EMPRESA DO CONTEXTO: UMA mensagem por destinatário com TODOS os tipos do lote. Devolve quantas linhas entraram. */
export async function enfileirarWhatsappParaEmpresa(eventos: EstoqueCriticoEvent[]): Promise<number> {
  if (eventos.length === 0) return 0;
  const config = await CaptacaoNotificacaoWhatsappConfigModel.find();
  if (!config?.enabled) return 0;
  const recipients = await CaptacaoNotificacaoWhatsappDestinatarioModel.activeRecipients();
  if (recipients.length === 0) return 0;
  const items: NewWhatsapp[] = recipients.map(({ telefone, nome }) => ({
    kind: "ESTOQUE_CRITICO", toPhone: telefone, toMasked: maskPhone(telefone), text: renderWhatsapp(config, eventos, config.timezone, nome),
  }));
  return (await CaptacaoNotificacaoWhatsappOutboxModel.enqueueMany(items)).count;
}

export class WhatsappEstoqueNotifier implements EstoqueAlertaNotifier {
  constructor(private readonly porEmpresa: PorEmpresa = porEmpresaJobs, private readonly whatsappAtivo: () => boolean = isWhatsAppEnabled) {}

  async notificar(eventos: EstoqueCriticoEvent[]): Promise<void> {
    // Normalização não gera aviso (o aviso interno é só de estoque crítico/emergência).
    const criticos = eventos.filter((e) => e.evento !== "estoque.normalizado");
    if (criticos.length === 0) return;
    // Sem Evolution configurada não há como enviar: não enfileira e não falha o job.
    if (!this.whatsappAtivo()) return;
    let falhas = 0;
    await this.porEmpresa(
      async () => {
        await enfileirarWhatsappParaEmpresa(criticos);
      },
      (empresaId, err) => {
        falhas++;
        console.error(`[estoqueAlertaWhatsapp] falha ao enfileirar (empresa ${empresaId}): ${safeErrorCode(err)}`);
      },
    );
    if (falhas > 0) throw new EnfileirarAvisoError(falhas);
  }
}
