/**
 * Avaliador do estado de acesso (PURO): o estado é função dos FATOS (isenção, trial, assinatura, faturas em aberto, frescor dos fatos, régua,
 * relógio e fuso). Sem I/O: o AvaliacaoService reúne os fatos e grava o resultado.
 *  - isenta => ISENTA. Trial em curso sem assinatura vigente => TRIAL. Sem atraso => ATIVA.
 *  - atraso = dias de CALENDÁRIO (no fuso) entre o vencimento da fatura em aberto mais antiga e agora; sem assinatura vigente, o fim do trial
 *    (ou o encerramento da assinatura) conta como vencimento. Degraus: >= aviso AVISO, >= restrita RESTRITA, >= suspensa SUSPENSA, >= cortada CORTADA.
 *  - o estado só PIORA com fatos frescos (facts_verified_at dentro de stale_hours); melhorar é imediato. Sem nada vindo do Stripe (sem assinatura
 *    nem faturas) os fatos são locais e contam como frescos.
 */
import { ESTADOS_ACESSO, type EstadoAcesso } from "./estadoAcesso.ts";
import { diasDeCalendario, inicioDoDia } from "./fusoHorario.ts";
import type { Regua } from "./regua.ts";

export interface AssinaturaFato {
  /** Em dia para uso: status active, trialing ou past_due (o atraso vem das faturas). */
  readonly vigente: boolean;
  /** Quando deixou de valer (cancelamento/fim do período), se não vigente. */
  readonly encerradaEm: Date | null;
}

export interface FaturaAbertaFato {
  readonly dueDate: Date | null;
}

export interface FatosDeAcesso {
  readonly isenta: boolean;
  readonly trialEndsAt: Date | null;
  /** null = nunca houve assinatura. */
  readonly assinatura: AssinaturaFato | null;
  readonly faturasEmAberto: readonly FaturaAbertaFato[];
  readonly factsVerifiedAt: Date | null;
  readonly regua: Regua;
  readonly now: Date;
  readonly timeZone: string;
  /** Estado gravado hoje (base do "só piora com fatos frescos"). */
  readonly estadoAtual: EstadoAcesso;
}

export type MotivoAvaliacao = "isenta" | "trial" | "em_dia" | "atraso" | "fatos_desatualizados";

export interface Avaliacao {
  readonly estado: EstadoAcesso;
  readonly motivo: MotivoAvaliacao;
  /** Dias de atraso (null se não há referência de vencimento). */
  readonly diasDeAtraso: number | null;
  /** Próximo instante em que o estado pode mudar só pelo passar do tempo (fim do trial / próximo degrau), limitado a 6 h. */
  readonly proximaRevisaoEm: Date;
}

const MAX_REVISAO_MS = 6 * 3_600_000;
const rank = (e: EstadoAcesso) => ESTADOS_ACESSO.indexOf(e);

export function fatosFrescos(f: Pick<FatosDeAcesso, "assinatura" | "faturasEmAberto" | "factsVerifiedAt" | "regua" | "now">): boolean {
  if (f.assinatura === null && f.faturasEmAberto.length === 0) return true; // nada do Stripe a verificar
  if (!f.factsVerifiedAt) return false;
  return f.now.getTime() - f.factsVerifiedAt.getTime() <= f.regua.staleHours * 3_600_000;
}

function referenciaDeVencimento(f: FatosDeAcesso): Date | null {
  const datas: Date[] = f.faturasEmAberto.flatMap((x) => (x.dueDate ? [x.dueDate] : []));
  if (!f.assinatura?.vigente) {
    const fim = f.assinatura?.encerradaEm ?? f.trialEndsAt;
    if (fim && fim.getTime() <= f.now.getTime()) datas.push(fim);
  }
  return datas.length ? new Date(Math.min(...datas.map((d) => d.getTime()))) : null;
}

function degrauDe(dias: number, r: Regua): EstadoAcesso | null {
  if (dias >= r.diasCortada) return "CORTADA";
  if (dias >= r.diasSuspensa) return "SUSPENSA";
  if (dias >= r.diasRestrita) return "RESTRITA";
  if (dias >= r.diasAviso) return "AVISO";
  return null;
}

function proximaRevisao(f: FatosDeAcesso, referencia: Date | null, trialEmCurso: boolean): Date {
  const limite = f.now.getTime() + MAX_REVISAO_MS;
  const candidatos: number[] = [limite];
  if (trialEmCurso && f.trialEndsAt) candidatos.push(f.trialEndsAt.getTime());
  if (!trialEmCurso && referencia) {
    for (const dias of [f.regua.diasAviso, f.regua.diasRestrita, f.regua.diasSuspensa, f.regua.diasCortada]) {
      const t = inicioDoDia(referencia, dias, f.timeZone).getTime();
      if (t > f.now.getTime()) candidatos.push(t);
    }
  }
  return new Date(Math.min(...candidatos));
}

export function avaliarAcesso(f: FatosDeAcesso): Avaliacao {
  if (f.isenta) return { estado: "ISENTA", motivo: "isenta", diasDeAtraso: null, proximaRevisaoEm: new Date(f.now.getTime() + MAX_REVISAO_MS) };

  const referencia = referenciaDeVencimento(f);
  const diasDeAtraso = referencia ? diasDeCalendario(referencia, f.now, f.timeZone) : null;
  const trialEmCurso = f.assinatura === null && f.faturasEmAberto.length === 0 && (f.trialEndsAt === null || f.trialEndsAt.getTime() > f.now.getTime());
  const degrau = diasDeAtraso === null ? null : degrauDe(diasDeAtraso, f.regua);

  let calculado: EstadoAcesso;
  let motivo: MotivoAvaliacao;
  if (degrau) {
    calculado = degrau;
    motivo = "atraso";
  } else if (trialEmCurso) {
    calculado = "TRIAL";
    motivo = "trial";
  } else {
    calculado = "ATIVA";
    motivo = "em_dia";
  }

  // Só piora com fatos frescos. Base: o estado gravado (ISENTA gravada com a isenção já revogada vale como ATIVA).
  const base: EstadoAcesso = f.estadoAtual === "ISENTA" ? "ATIVA" : f.estadoAtual;
  if (rank(calculado) > rank(base) && !fatosFrescos(f)) {
    return { estado: base, motivo: "fatos_desatualizados", diasDeAtraso, proximaRevisaoEm: proximaRevisao(f, referencia, trialEmCurso) };
  }
  return { estado: calculado, motivo, diasDeAtraso, proximaRevisaoEm: proximaRevisao(f, referencia, trialEmCurso) };
}
