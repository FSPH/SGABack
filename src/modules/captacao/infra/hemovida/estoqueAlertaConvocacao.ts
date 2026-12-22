/**
 * Adapter EstoqueAlertaNotifier -> convocação automática de doadores por WhatsApp.
 * Para cada tipo que entrou/piorou/continua crítico (o job já aplica dedupe e o lembrete de ESTOQUE_ALERTA_REPETIR_HORAS, não a cada rodada),
 * chama `convocar` em modo TODOS na empresa gestora: só doadores compatíveis, aptos, com WhatsApp e fora do cooldown, na ordem de prioridade
 * (mesmo tipo, DDD prioritário, mais doações). A convocação só ENFILEIRA; o convocacaoWorker envia respeitando teto/hora e pausa.
 * Liga/desliga, DDD prioritário e a agenda do link vêm da configuração da empresa no banco (tela). Ligada SEM agenda convocável (ausente ou
 * que deixou de ser convocável) não convoca: loga um aviso com código fixo (AGENDA_NAO_CONFIGURADA | AGENDA_INDISPONIVEL) no máximo
 * 1x/hora por empresa (o job roda a cada ~5 min). Nunca lança: a falha de um tipo não afeta os demais nem faz o job repetir os outros
 * destinos (e-mail/WhatsApp interno). Logs sem PII.
 */
import type { EstoqueAlertaNotifier } from "../../application/estoqueAlertaPorts.ts";
import type { EstadoConvocacaoAuto } from "../../application/captacaoConvocacaoAutomaticaAdmin.ts";
import type { ConvocarInput, ConvocarResult } from "../../application/hemovidaConvocacao.ts";
import { CaptacaoError } from "../../application/captacaoErrors.ts";
import type { EstoqueCriticoEvent } from "../../domain/estoqueAlerta.ts";
import { isBloodType } from "../../domain/hemovidaConvocacao.ts";
import { safeErrorCode } from "../../../../platform/http/logRedact.ts";

/** Respostas esperadas (nada a fazer agora): sem doador elegível ou estoque que já não está crítico. */
const NORMAIS = new Set(["SEM_DESTINATARIOS", "ESTOQUE_NAO_CRITICO", "DEMO_MODE"]);

/** Intervalo mínimo entre dois avisos de "ligada sem agenda" da mesma empresa. */
export const AVISO_SEM_AGENDA_MS = 60 * 60 * 1000;
const CODIGO_BLOQUEIO: Record<NonNullable<EstadoConvocacaoAuto["bloqueio"]>, string> = {
  AGENDA_AUSENTE: "AGENDA_NAO_CONFIGURADA",
  AGENDA_INDISPONIVEL: "AGENDA_INDISPONIVEL",
};

export type ConvocacaoAutoDeps = {
  empresaId: number;
  convocar: (input: ConvocarInput) => Promise<ConvocarResult>;
  /** Roda `fn` no contexto de tenant da empresa. */
  noTenant: <T>(empresaId: number, fn: () => Promise<T>) => Promise<T>;
  /** Evolution configurada e fora do modo demo (env). */
  disponivel: () => boolean;
  /** A empresa ligou a convocação automática na tela? Com qual agenda, e há bloqueio? (lido no contexto de tenant da empresa) */
  estado: () => Promise<EstadoConvocacaoAuto>;
  /** Relógio do throttle do aviso (padrão Date.now). */
  agoraMs?: () => number;
};

export class ConvocacaoEstoqueNotifier implements EstoqueAlertaNotifier {
  /** Último aviso de "ligada sem agenda" (uma instância por empresa gestora). */
  private ultimoAvisoMs: number | null = null;

  constructor(private readonly deps: ConvocacaoAutoDeps) {}

  private avisarSemAgenda(bloqueio: NonNullable<EstadoConvocacaoAuto["bloqueio"]>): void {
    const agora = (this.deps.agoraMs ?? Date.now)();
    if (this.ultimoAvisoMs !== null && agora - this.ultimoAvisoMs < AVISO_SEM_AGENDA_MS) return;
    this.ultimoAvisoMs = agora;
    console.warn(`[convocacaoAuto] empresa ${this.deps.empresaId}: ligada sem agenda convocável, nada convocado (${CODIGO_BLOQUEIO[bloqueio]})`);
  }

  async notificar(eventos: EstoqueCriticoEvent[]): Promise<void> {
    if (!this.deps.disponivel()) return;
    const criticos = eventos.filter((e) => e.evento !== "estoque.normalizado" && isBloodType(e.tipoSanguineo));
    if (criticos.length === 0) return;
    let estado: EstadoConvocacaoAuto;
    try {
      estado = await this.deps.noTenant(this.deps.empresaId, this.deps.estado);
    } catch (err) {
      console.error(`[convocacaoAuto] falha ao ler a configuração (${safeErrorCode(err)})`);
      return;
    }
    if (!estado.enabled) return;
    if (estado.bloqueio || estado.agendaId == null) {
      this.avisarSemAgenda(estado.bloqueio ?? "AGENDA_AUSENTE");
      return;
    }
    this.ultimoAvisoMs = null; // voltou a ter agenda: o próximo problema avisa na hora
    const agendaId = estado.agendaId;
    for (const e of criticos) {
      try {
        const r = await this.deps.noTenant(this.deps.empresaId, () =>
          this.deps.convocar({ empresaId: this.deps.empresaId, userId: null, tipoSanguineo: e.tipoSanguineo, modo: "TODOS", agendaId, somenteTipoExato: estado.tipoAlvo !== "COMPATIVEIS", maxDestinatarios: estado.maxDestinatarios }),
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
