/**
 * Catálogo de permissões da Chamada (convenção `modulo.recurso.acao`; escrever/gerir implica ler). Registrado em index.ts.
 * `app.acessar` é o acesso à aplicação (porta de entrada); quem o tem vê as telas de operação.
 */
import type { PermissionDef } from "../../../platform/auth/permissionRegistry.ts";

export const CHAMADA_PERMISSION = {
  APP_ACESSAR: "app.acessar",
  CHAMADA_OPERAR: "chamada.operar",
  CHAMADA_RECEPCAO: "chamada.recepcao",
  CHAMADA_FILA_LER: "chamada.fila.ler",
  /** Leituras de referência (unidades/serviços/salas/totens/prioridades/painéis) usadas por telas não-admin. Sempre com app.acessar. */
  ADMIN_REFERENCIAS_LER: "admin.referencias.ler",
  ACOMPANHAMENTO_FLUXO_LER: "acompanhamento.fluxo.ler",
  ACOMPANHAMENTO_FLUXO_MOVER: "acompanhamento.fluxo.mover",
  ACOMPANHAMENTO_HISTORICO_LER: "acompanhamento.historico.ler",
  ANALYTICS_LER: "analytics.ler",
  ANALYTICS_EXPORTAR: "analytics.exportar",
  ANALYTICS_METAS_GERIR: "analytics.metas.gerir",
  CADASTROS_UNIDADES_LER: "cadastros.unidades.ler",
  CADASTROS_UNIDADES_ESCREVER: "cadastros.unidades.escrever",
  CADASTROS_SERVICOS_LER: "cadastros.servicos.ler",
  CADASTROS_SERVICOS_ESCREVER: "cadastros.servicos.escrever",
  CADASTROS_SALAS_LER: "cadastros.salas.ler",
  CADASTROS_SALAS_ESCREVER: "cadastros.salas.escrever",
  CADASTROS_SALAS_LIBERAR: "cadastros.salas.liberar",
  CADASTROS_FLUXOS_LER: "cadastros.fluxos.ler",
  CADASTROS_FLUXOS_ESCREVER: "cadastros.fluxos.escrever",
  CADASTROS_PRIORIDADES_LER: "cadastros.prioridades.ler",
  CADASTROS_PRIORIDADES_ESCREVER: "cadastros.prioridades.escrever",
  DISPOSITIVOS_TOTENS_LER: "dispositivos.totens.ler",
  DISPOSITIVOS_TOTENS_ESCREVER: "dispositivos.totens.escrever",
  DISPOSITIVOS_PAINEIS_LER: "dispositivos.paineis.ler",
  DISPOSITIVOS_PAINEIS_ESCREVER: "dispositivos.paineis.escrever",
  SISTEMA_CONFIGURACOES_LER: "sistema.configuracoes.ler",
  SISTEMA_CONFIGURACOES_ESCREVER: "sistema.configuracoes.escrever",
} as const;

export type ChamadaPermission = (typeof CHAMADA_PERMISSION)[keyof typeof CHAMADA_PERMISSION];

const d = (key: ChamadaPermission, descricao: string): PermissionDef => ({ key, descricao });

export const CHAMADA_PERMISSION_DEFS: readonly PermissionDef[] = [
  d("app.acessar", "Acessar a aplicação"),
  d("chamada.operar", "Operar a chamada de senhas (ocupar sala, chamar, atender)"),
  d("chamada.recepcao", "Recepção: emitir e acompanhar senhas na recepção"),
  d("chamada.fila.ler", "Ver a fila e o painel ao vivo"),
  d("admin.referencias.ler", "Ler unidades, serviços, salas, totens, prioridades e painéis (telas de operação)"),
  d("acompanhamento.fluxo.ler", "Acompanhar o fluxo das senhas"),
  d("acompanhamento.fluxo.mover", "Mover senhas no fluxo"),
  d("acompanhamento.historico.ler", "Ver o histórico de senhas"),
  d("analytics.ler", "Ver indicadores e painéis analíticos"),
  d("analytics.exportar", "Exportar dados analíticos"),
  d("analytics.metas.gerir", "Gerir metas dos indicadores"),
  d("cadastros.unidades.ler", "Ver unidades"),
  d("cadastros.unidades.escrever", "Criar, editar e remover unidades"),
  d("cadastros.servicos.ler", "Ver serviços"),
  d("cadastros.servicos.escrever", "Criar, editar e remover serviços"),
  d("cadastros.salas.ler", "Ver salas"),
  d("cadastros.salas.escrever", "Criar, editar e remover salas"),
  d("cadastros.salas.liberar", "Liberar sala ocupada (forçar saída do operador)"),
  d("cadastros.fluxos.ler", "Ver fluxos de atendimento"),
  d("cadastros.fluxos.escrever", "Criar, editar e remover fluxos de atendimento"),
  d("cadastros.prioridades.ler", "Ver tipos de prioridade"),
  d("cadastros.prioridades.escrever", "Criar, editar e remover tipos de prioridade"),
  d("dispositivos.totens.ler", "Ver totens"),
  d("dispositivos.totens.escrever", "Criar, editar e remover totens"),
  d("dispositivos.paineis.ler", "Ver painéis de chamada"),
  d("dispositivos.paineis.escrever", "Criar, editar e remover painéis de chamada"),
  d("sistema.configuracoes.ler", "Ver configurações do sistema"),
  d("sistema.configuracoes.escrever", "Alterar configurações do sistema"),
];
