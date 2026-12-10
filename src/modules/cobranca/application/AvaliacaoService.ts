import { fatoDeAssinatura } from "../domain/assinatura.ts";
import { avaliarAcesso, type Avaliacao } from "../domain/avaliadorDeAcesso.ts";
import type { EstadoAcesso } from "../domain/estadoAcesso.ts";
import { REGUA_PADRAO, resolverRegua, ReguaInvalidaError, type Regua } from "../domain/regua.ts";
import type { Clock, ContaRecord, Repos, UnitOfWork } from "./ports.ts";

export type OrigemAvaliacao = "sistema" | "stripe" | "super_admin";

export interface ResultadoAvaliacao {
  readonly conta: ContaRecord;
  readonly avaliacao: Avaliacao;
  readonly estadoAnterior: EstadoAcesso;
  readonly mudou: boolean;
}

/** Régua efetiva da empresa (global + override). Override incompatível com o global atual cai no global (e é logado): nunca derruba a avaliação. */
export async function reguaEfetiva(repos: Repos, empresaId: number): Promise<Regua> {
  const global = (await repos.regua.getGlobal()) ?? REGUA_PADRAO;
  const override = await repos.regua.getOverride(empresaId);
  try {
    return resolverRegua(global, override);
  } catch (e) {
    if (!(e instanceof ReguaInvalidaError)) throw e;
    console.error(`[cobranca] override de régua inválido para o global atual (usando o global) empresa=${empresaId}: ${e.message}`);
    return global;
  }
}

/**
 * Reavalia UMA empresa: reúne os fatos (conta, assinatura, faturas, régua), roda o avaliador puro e grava access_state/since/next_review_at
 * + billing_state_history quando o estado muda. Escrita otimista (só grava se o estado ainda é o lido): reavaliações concorrentes não duplicam histórico.
 * Empresa sem conta (criada com o hook fora do ar) ganha a conta em TRIAL aqui.
 */
export class AvaliacaoService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly timeZone: string,
  ) {}

  /** Cria a conta em TRIAL (trial_ends_at = agora + trial_days da régua; 0 => já vence). Idempotente. */
  async garantirConta(empresaId: number): Promise<ContaRecord> {
    const { contas } = this.uow.repos;
    const existente = await contas.findByEmpresaId(empresaId);
    if (existente) return existente;
    const regua = await reguaEfetiva(this.uow.repos, empresaId);
    const now = this.clock.now();
    return contas.criarSeNaoExiste({ empresaId, trialEndsAt: new Date(now.getTime() + regua.trialDays * 86_400_000), accessState: "TRIAL", since: now });
  }

  async reavaliar(empresaId: number, ctx: { source: OrigemAvaliacao; actorUserId?: number | null; reason?: string }): Promise<ResultadoAvaliacao> {
    let conta = await this.garantirConta(empresaId);
    const repos = this.uow.repos;
    const [regua, faturas, assinatura] = await Promise.all([reguaEfetiva(repos, empresaId), repos.fatos.faturasAbertas(conta.id), repos.fatos.assinaturaAtual(conta.id)]);
    const now = this.clock.now();
    const avaliacao = avaliarAcesso({
      isenta: conta.exempt, trialEndsAt: conta.trialEndsAt, assinatura: fatoDeAssinatura(assinatura), faturasEmAberto: faturas,
      factsVerifiedAt: conta.factsVerifiedAt, regua, now, timeZone: this.timeZone, estadoAtual: conta.accessState,
    });

    const estadoAnterior = conta.accessState;
    if (avaliacao.estado === estadoAnterior) {
      await repos.contas.reagendar(conta.id, avaliacao.proximaRevisaoEm);
      return { conta: { ...conta, nextReviewAt: avaliacao.proximaRevisaoEm }, avaliacao, estadoAnterior, mudou: false };
    }
    const aplicado = await this.uow.run(async (tx) => {
      const ok = await tx.contas.aplicarEstado(conta.id, { de: estadoAnterior, para: avaliacao.estado, since: now, nextReviewAt: avaliacao.proximaRevisaoEm });
      if (ok) {
        await tx.historico.record({
          contaId: conta.id, de: estadoAnterior, para: avaliacao.estado, reason: ctx.reason ?? avaliacao.motivo, source: ctx.source,
          actorUserId: ctx.actorUserId ?? null, details: { diasDeAtraso: avaliacao.diasDeAtraso, faturasEmAberto: faturas.length, assinatura: assinatura?.status ?? null },
        });
      }
      return ok;
    });
    if (!aplicado) {
      // outro processo avaliou antes: devolve o que ficou gravado
      conta = (await repos.contas.findByEmpresaId(empresaId)) ?? conta;
      return { conta, avaliacao: { ...avaliacao, estado: conta.accessState }, estadoAnterior, mudou: false };
    }
    return { conta: { ...conta, accessState: avaliacao.estado, accessStateSince: now, nextReviewAt: avaliacao.proximaRevisaoEm }, avaliacao, estadoAnterior, mudou: true };
  }
}
