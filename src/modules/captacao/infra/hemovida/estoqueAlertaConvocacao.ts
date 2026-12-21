/**
 * Adapter EstoqueAlertaNotifier -> convocação automática de doadores por WhatsApp.
 * Para cada tipo que entrou/piorou/continua crítico (o job já aplica dedupe e o lembrete de ESTOQUE_ALERTA_REPETIR_HORAS, não a cada rodada),
 * chama `convocar` em modo TODOS na empresa gestora: só doadores compatíveis, aptos, com WhatsApp e fora do cooldown, na ordem de prioridade
 * (mesmo tipo, DDD prioritário, mais doações). A convocação só ENFILEIRA; o convocacaoWorker envia respeitando teto/hora e pausa.
 * Liga/desliga e DDD prioritário vêm da configuração da empresa no banco (tela). Nunca lança: a falha de um tipo não afeta os demais nem faz o job repetir os outros destinos (e-mail/WhatsApp interno). Logs sem PII.
 */
import type { EstoqueAlertaNotifier } from "../../application/estoqueAlertaPorts.ts";
import type { ConvocarInput, ConvocarResult } from "../../application/hemovidaConvocacao.ts";
import { CaptacaoError } from "../../application/captacaoErrors.ts";
import type { EstoqueCriticoEvent } from "../../domain/estoqueAlerta.ts";
import { isBloodType } from "../../domain/hemovidaConvocacao.ts";
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";

/** Respostas esperadas (nada a fazer agora): sem doador elegível ou estoque que já não está crítico. */
const NORMAIS = new Set(["SEM_DESTINATARIOS", "ESTOQUE_NAO_CRITICO", "DEMO_MODE"]);

export type ConvocacaoAutoDeps = {
  empresaId: number;
  convocar: (input: ConvocarInput) => Promise<ConvocarResult>;
  /** Roda `fn` no contexto de tenant da empresa. */
  noTenant: <T>(empresaId: number, fn: () => Promise<T>) => Promise<T>;
  /** Evolution configurada e fora do modo demo (env). */
  disponivel: () => boolean;
  /** A empresa ligou a convocação automática na tela? (lido no contexto de tenant da empresa) */
  ligada: () => Promise<boolean>;
};

export class ConvocacaoEstoqueNotifier implements EstoqueAlertaNotifier {
  constructor(private readonly deps: ConvocacaoAutoDeps) {}

  async notificar(eventos: EstoqueCriticoEvent[]): Promise<void> {
    if (!this.deps.disponivel()) return;
    const criticos = eventos.filter((e) => e.evento !== "estoque.normalizado" && isBloodType(e.tipoSanguineo));
    if (criticos.length === 0) return;
    try {
      if (!(await this.deps.noTenant(this.deps.empresaId, this.deps.ligada))) return;
    } catch (err) {
      console.error(`[convocacaoAuto] falha ao ler a configuração (${safeErrorCode(err)})`);
      return;
    }
    for (const e of criticos) {
      try {
        const r = await this.deps.noTenant(this.deps.empresaId, () =>
          this.deps.convocar({ empresaId: this.deps.empresaId, userId: null, tipoSanguineo: e.tipoSanguineo, modo: "TODOS" }),
        );
        console.info(`[convocacaoAuto] tipo ${e.tipoSanguineo}: convocação ${r.id} com ${r.totalDestinatarios} doador(es) na fila`);
      } catch (err) {
        if (err instanceof CaptacaoError && NORMAIS.has(err.code)) {
          console.info(`[convocacaoAuto] tipo ${e.tipoSanguineo}: sem convocação (${err.code})`);
        } else {
          console.error(`[convocacaoAuto] tipo ${e.tipoSanguineo}: falha (${safeErrorCode(err)})`);
        }
      }
    }
  }
}
