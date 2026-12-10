import { COBRANCA_AUDIT_ACTION } from "../domain/auditActions.ts";
import { cobrancaError } from "../domain/errors.ts";
import { AvaliacaoService, reguaEfetiva, type ResultadoAvaliacao } from "./AvaliacaoService.ts";
import { exigirMotivo } from "./motivo.ts";
import type { Clock, ContaComEmpresa, ContaRecord, FiltroContas, UnitOfWork } from "./ports.ts";

/** Motivo da isenção permanente da empresa Padrão (migration de backfill): não pode ser revogada. */
const ISENCAO_PERMANENTE = "padrao";

const semConta = () => cobrancaError.notFound("Empresa sem conta de cobrança");

/** Contas de cobrança por empresa (super-admin): isenção, trial, reavaliação e consulta. Toda escrita audita na mesma transação e reavalia. */
export class ContaService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly avaliacao: AvaliacaoService,
    private readonly clock: Clock,
    /** Descarta os caches do gate/entitlements da empresa depois de uma mudança. */
    private readonly invalidar: (empresaId: number) => void,
  ) {}

  /** Hook de "empresa criada": conta em TRIAL e primeira avaliação (trial_days = 0 => já nasce vencida). */
  async aoCriarEmpresa(empresaId: number): Promise<void> {
    await this.avaliacao.reavaliar(empresaId, { source: "sistema", reason: "empresa_criada" });
    this.invalidar(empresaId);
  }

  listar(filtro: FiltroContas): Promise<ContaComEmpresa[]> {
    return this.uow.repos.contas.listar(filtro);
  }

  async obter(empresaId: number) {
    const { contas, regua } = this.uow.repos;
    const conta = await contas.obter(empresaId);
    if (!conta) throw semConta();
    return { conta, reguaEfetiva: await reguaEfetiva(this.uow.repos, empresaId), reguaOverride: await regua.getOverride(empresaId) };
  }

  async definirIsencao(atorId: number | null, empresaId: number, input: { exempt: boolean; motivo: string | null }): Promise<ResultadoAvaliacao> {
    const motivo = exigirMotivo(input.motivo);
    const conta = await this.exigirConta(empresaId);
    if (!input.exempt && conta.exempt && conta.exemptReason === ISENCAO_PERMANENTE) {
      throw cobrancaError.invalid("ISENCAO_PERMANENTE", "A isenção da empresa Padrão é permanente");
    }
    const regua = await reguaEfetiva(this.uow.repos, empresaId);
    await this.uow.run(async (repos) => {
      await repos.contas.definirIsencao(conta.id, { exempt: input.exempt, motivo, by: atorId });
      // revogada a isenção sem trial definido: o trial da régua começa agora (0 => já vence)
      if (!input.exempt && conta.trialEndsAt === null) {
        await repos.contas.definirTrial(conta.id, new Date(this.clock.now().getTime() + regua.trialDays * 86_400_000));
      }
      await repos.historico.record({
        contaId: conta.id, de: conta.accessState, para: input.exempt ? "ISENTA" : "TRIAL", reason: input.exempt ? "isencao_concedida" : "isencao_revogada",
        source: "super_admin", actorUserId: atorId, details: null,
      });
      await repos.auditoria.record({
        empresaId, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.ISENCAO_DEFINIDA, motivo,
        details: { antes: { exempt: conta.exempt, motivo: conta.exemptReason }, depois: { exempt: input.exempt } },
      });
    });
    return { ...(await this.reavaliarETrocar(atorId, empresaId, input.exempt ? "isencao_concedida" : "isencao_revogada")), estadoAnterior: conta.accessState };
  }

  async definirTrial(atorId: number | null, empresaId: number, input: { trialEndsAt: Date; motivo: string | null }): Promise<ResultadoAvaliacao> {
    const motivo = exigirMotivo(input.motivo);
    const conta = await this.exigirConta(empresaId);
    await this.uow.run(async (repos) => {
      await repos.contas.definirTrial(conta.id, input.trialEndsAt);
      await repos.auditoria.record({
        empresaId, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.TRIAL_DEFINIDO, motivo,
        details: { antes: conta.trialEndsAt?.toISOString() ?? null, depois: input.trialEndsAt.toISOString() },
      });
    });
    return { ...(await this.reavaliarETrocar(atorId, empresaId, "trial_alterado")), estadoAnterior: conta.accessState };
  }

  async reavaliar(atorId: number | null, empresaId: number): Promise<ResultadoAvaliacao> {
    await this.exigirConta(empresaId);
    const resultado = await this.reavaliarETrocar(atorId, empresaId, "reavaliacao_manual");
    await this.uow.repos.auditoria.record({
      empresaId, actorUserId: atorId, action: COBRANCA_AUDIT_ACTION.CONTA_REAVALIADA, motivo: null,
      details: { de: resultado.estadoAnterior, para: resultado.conta.accessState },
    });
    return resultado;
  }

  /** As rotas do super-admin só atuam em empresa que já tem conta (inexistente => 404); a cura de conta ausente é do gate/hook. */
  private async exigirConta(empresaId: number): Promise<ContaRecord> {
    const conta = await this.uow.repos.contas.findByEmpresaId(empresaId);
    if (!conta) throw semConta();
    return conta;
  }

  private async reavaliarETrocar(atorId: number | null, empresaId: number, reason: string): Promise<ResultadoAvaliacao> {
    this.invalidar(empresaId);
    const r = await this.avaliacao.reavaliar(empresaId, { source: "super_admin", actorUserId: atorId, reason });
    this.invalidar(empresaId);
    return r;
  }
}

