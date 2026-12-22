/**
 * Composição do espelho de doadores com os adapters reais (uma instância para o job, a tela e a convocação: quem coordena as
 * rodadas entre réplicas é o lease no banco). Configuração lida do env a cada uso (CAPTACAO_ENV).
 */
import { captacaoSetting } from "../../application/captacaoConfig.ts";
import { createPreviaConvocacao, type ParametrosFila } from "../../application/hemovidaConvocacao.ts";
import type { DoadoresReader, FrescorEspelhoReader } from "../../application/hemovidaConvocacaoPorts.ts";
import type { DoadoresFonte } from "../../application/hemovidaDoadoresPorts.ts";
import { createSincronizarDoadores, createStatusSync } from "../../application/hemovidaDoadoresSync.ts";
import { createEnviarConvite, createLerDadosPrefill, createListarDoadores, HEMOVIDA_TIMEZONE } from "../../application/hemovidaDonors.ts";
import { CaptacaoConvocacaoAutomaticaModel } from "../CaptacaoConvocacaoAutomatica.ts";
import { getWhatsAppTransport } from "../../../../platform/whatsapp/whatsapp.ts";
import type { DoadoresSyncJobDeps } from "./doadoresSyncJob.ts";
import { demoDoadoresFonte } from "./demoDoadoresFonte.ts";
import { bloqueioContatoConsulta } from "./bloqueioContatoConsulta.ts";
import { hemovidaAjustesReader, upsertContato } from "./hemovidaAjustes.ts";
import { hemovidaConvocacaoRepository } from "./HemovidaConvocacaoRepository.ts";
import { hemocentroNomeReader } from "./hemocentroNome.ts";
import { convocacaoTemplateReader } from "./hemovidaMensagemTemplatePrisma.ts";
import { hemovidaDoadorEspelhoRepository } from "./HemovidaDoadorEspelhoRepository.ts";
import { hemovidaDoadorSyncRepository } from "./HemovidaDoadorSyncRepository.ts";
import { sqlServerDoadoresFonte } from "./hemovidaQuery.ts";
import { telefoneChaveHmac } from "./telefoneChaveHmac.ts";

const MIN = 60_000;
/** Validade do lease: bem acima da rodada mais lenta (timeout da query do legado 120 s + escrita). */
const SYNC_LEASE_MS = 10 * MIN;
/** Retenção do log de execuções. */
export const SYNC_LOG_RETENCAO_MS = 30 * 24 * 60 * MIN;

const clock = { now: () => new Date() };
const demo = (env: NodeJS.ProcessEnv = process.env) => env.HEMOVIDA_DEMO === "1";
const dddPadrao = () => process.env.HEMOVIDA_DDD_PADRAO?.trim() || "79";

export const syncIntervaloMs = () => captacaoSetting("hemovidaSyncIntervaloMin") * MIN;
const manualCooldownMs = () => captacaoSetting("hemovidaSyncManualCooldownMin") * MIN;

/** Fonte do sync: dados fictícios no modo demo; senão o SQL Server legado. */
const fonte: DoadoresFonte = { buscar: () => (demo() ? demoDoadoresFonte : sqlServerDoadoresFonte).buscar() };

export const listarDoadores = createListarDoadores({
  espelho: hemovidaDoadorEspelhoRepository,
  ajustes: hemovidaAjustesReader,
  clock,
  timeZone: HEMOVIDA_TIMEZONE,
  dddPadrao,
});

/** Um doador para o prefill do link da convocação (mesmo espelho, ajustes e DDD padrão da lista). */
export const lerDadosPrefill = createLerDadosPrefill({ espelho: hemovidaDoadorEspelhoRepository, ajustes: hemovidaAjustesReader, dddPadrao });

/** Convite individual (painel de doadores) pela Evolution, no lugar do antigo link `wa.me` manual. */
export const enviarConvite = createEnviarConvite({
  prefill: lerDadosPrefill,
  transport: getWhatsAppTransport,
  hasher: telefoneChaveHmac,
  bloqueios: bloqueioContatoConsulta,
  marcarContatado: upsertContato,
});

export const sincronizarDoadores = createSincronizarDoadores({
  fonte,
  writer: hemovidaDoadorEspelhoRepository,
  reader: hemovidaDoadorEspelhoRepository,
  estado: hemovidaDoadorSyncRepository,
  clock,
  dddPadrao,
  leaseMs: SYNC_LEASE_MS,
  manualCooldownMs,
});

export const statusSync = createStatusSync({
  estado: hemovidaDoadorSyncRepository,
  clock,
  intervaloMs: syncIntervaloMs,
  bloqueioMs: () => captacaoSetting("hemovidaSyncStaleMaxHoras") * 60 * MIN,
  manualCooldownMs,
});

/** Doadores convocáveis lidos do espelho: TODOS => tipos compatíveis aptos (SQL); SELECIONADOS => só os registros pedidos. */
export const convocaveisReader: DoadoresReader = {
  listar: (empresaId, filtro) =>
    listarDoadores(empresaId, "registros" in filtro ? { registros: filtro.registros } : { tipos: filtro.tipos, situacao: "INTERVALO CUMPRIDO" }),
};

/** Frescor do espelho para o gate da convocação. */
export const frescorEspelho: FrescorEspelhoReader = { frescor: () => statusSync.frescor() };

/** DDD prioritário da empresa (tela); lido no contexto de tenant de quem convoca (requisição manual ou gatilho automático). */
export const dddPrioritarioEmpresa = async (): Promise<string> => (await CaptacaoConvocacaoAutomaticaModel.get()).dddPrioritario;

/** Parâmetros da fila da empresa (tela): DDD, critérios por frequência/recência e cooldown próprio (null = o do servidor). */
export const parametrosFilaEmpresa = async (): Promise<ParametrosFila> => {
  const c = await CaptacaoConvocacaoAutomaticaModel.get();
  return { dddPrioritario: c.dddPrioritario, ordem: { frequencia: c.priorizarFrequencia, recencia: c.priorizarRecencia }, cooldownDias: c.cooldownDias };
};

/** Prévia da convocação (contagem do diálogo) com os mesmos adapters do envio (inclusive a ordem por DDD prioritário, que decide quem cabe no teto, e o bloqueio de contato). */
export const previaConvocacao = createPreviaConvocacao({
  doadores: convocaveisReader,
  repo: hemovidaConvocacaoRepository,
  clock,
  cooldownDias: () => captacaoSetting("convocacaoCooldownDias"),
  dddPrioritario: dddPrioritarioEmpresa,
  parametrosFila: parametrosFilaEmpresa,
  hasher: telefoneChaveHmac,
  bloqueios: bloqueioContatoConsulta,
  hemocentro: hemocentroNomeReader,
  templates: convocacaoTemplateReader,
});

/** O sync só faz sentido com o legado configurado ou no modo demo. */
export function syncHabilitado(env: NodeJS.ProcessEnv = process.env): boolean {
  return demo(env) || !!env.HEMOVIDA_DB_SERVER?.trim();
}

/** Dependências do job (agendado). */
export function doadoresSyncJobDeps(): DoadoresSyncJobDeps {
  return {
    habilitado: syncHabilitado(),
    sincronizar: () => sincronizarDoadores.sincronizar({ origem: "AGENDADO" }),
    precisaSincronizar: async () => {
      const { ultimoSucessoEm } = await hemovidaDoadorSyncRepository.ler();
      return !ultimoSucessoEm || clock.now().getTime() - ultimoSucessoEm.getTime() >= syncIntervaloMs();
    },
    limparLog: () => hemovidaDoadorSyncRepository.limparExecucoes(new Date(clock.now().getTime() - SYNC_LOG_RETENCAO_MS)),
  };
}
