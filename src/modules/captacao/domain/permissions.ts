/**
 * Catálogo de permissões da Captação (convenção `modulo.recurso.acao`; qualquer `.gerir` implica `captacao.atendimento`).
 * `sistema.consentimento.gerir` mora aqui porque os textos de consentimento são da Captação, mas é só do administrador
 * (nunca concedida pelo link/gestão da Captação no modo barramento). Registrado em index.ts.
 */
import type { PermissionDef } from "../../../platform/auth/permissionRegistry.ts";

export const CAPTACAO_PERMISSION = {
  /** Check-in do dia (nível atendimento). */
  ATENDIMENTO: "captacao.atendimento",
  AGENDAS_GERIR: "captacao.agendas.gerir",
  AGENDAMENTOS_GERIR: "captacao.agendamentos.gerir",
  AGENDAMENTOS_LER: "captacao.agendamentos.ler",
  DOADORES_GERIR: "captacao.doadores.gerir",
  CAMPANHAS_GERIR: "captacao.campanhas.gerir",
  PARCEIROS_GERIR: "captacao.parceiros.gerir",
  TIPOSACAO_GERIR: "captacao.tiposacao.gerir",
  PAGINA_GERIR: "captacao.pagina.gerir",
  /** Convocação de doadores por WhatsApp (estoque crítico). */
  CHAMADAS_DISPARAR: "captacao.chamadas.disparar",
  CONSENTIMENTO_GERIR: "sistema.consentimento.gerir",
  /** Notificações internas por e-mail (configuração, destinatários, histórico): só o administrador, como o consentimento. */
  NOTIFICACOES_GERIR: "sistema.notificacoes.gerir",
} as const;

export type CaptacaoPermission = (typeof CAPTACAO_PERMISSION)[keyof typeof CAPTACAO_PERMISSION];

/**
 * Permissões de GESTÃO da Captação (tudo além do check-in do dia): quem tem alguma delas atua no nível "gestao"; só `captacao.atendimento`
 * (e/ou o consentimento, que é do administrador) => nível "atendimento" (só o dia de hoje e só check-in). Qualquer `.gerir` implica
 * `captacao.atendimento` (identidade) e `agendamentos.gerir` implica `agendamentos.ler`.
 */
export const CAPTACAO_MANAGEMENT_PERMISSIONS: readonly CaptacaoPermission[] = [
  CAPTACAO_PERMISSION.AGENDAS_GERIR,
  CAPTACAO_PERMISSION.AGENDAMENTOS_GERIR,
  CAPTACAO_PERMISSION.AGENDAMENTOS_LER,
  CAPTACAO_PERMISSION.DOADORES_GERIR,
  CAPTACAO_PERMISSION.CAMPANHAS_GERIR,
  CAPTACAO_PERMISSION.PARCEIROS_GERIR,
  CAPTACAO_PERMISSION.TIPOSACAO_GERIR,
  CAPTACAO_PERMISSION.PAGINA_GERIR,
  CAPTACAO_PERMISSION.CHAMADAS_DISPARAR,
];

/** Nível de acesso à Captação: gestão (alguma permissão de gestão) ou atendimento (só check-in do dia). */
export type CaptacaoLevel = "gestao" | "atendimento";

const d = (key: CaptacaoPermission, descricao: string): PermissionDef => ({ key, descricao });

export const CAPTACAO_PERMISSION_DEFS: readonly PermissionDef[] = [
  d("captacao.atendimento", "Captação: check-in do dia (atendimento)"),
  d("captacao.agendas.gerir", "Captação: gerir agendas"),
  d("captacao.agendamentos.gerir", "Captação: gerir agendamentos"),
  d("captacao.agendamentos.ler", "Captação: ver agendamentos"),
  d("captacao.doadores.gerir", "Captação: gerir doadores (dados pessoais e de saúde)"),
  d("captacao.campanhas.gerir", "Captação: gerir campanhas"),
  d("captacao.parceiros.gerir", "Captação: gerir parceiros"),
  d("captacao.tiposacao.gerir", "Captação: gerir tipos de ação"),
  d("captacao.pagina.gerir", "Captação: gerir a página pública de agendamento"),
  d("captacao.chamadas.disparar", "Captação: convocar doadores por WhatsApp quando o estoque está crítico"),
  d("sistema.consentimento.gerir", "Gerir os textos e versões de consentimento (LGPD)"),
  d("sistema.notificacoes.gerir", "Gerir as notificações internas por e-mail (estoque crítico)"),
];
