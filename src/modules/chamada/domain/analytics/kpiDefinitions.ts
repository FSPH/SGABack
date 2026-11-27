/** Catálogo de KPIs: fonte única de rótulo, unidade, polaridade e fórmula (exposta ao front via /kpis). */

export type KpiUnit = "min" | "count" | "pct" | "ratio" | "none";
export type KpiPolarity = "lower_better" | "higher_better" | "neutral";

export interface KpiDefinition {
  key: string;
  label: string;
  unit: KpiUnit;
  polarity: KpiPolarity;
  formula: string;
  /** Indicador que o sistema ainda não consegue calcular (sem dado de origem). */
  unavailableReason?: string;
}

const def = (
  key: string,
  label: string,
  unit: KpiUnit,
  polarity: KpiPolarity,
  formula: string,
  unavailableReason?: string
): KpiDefinition => ({ key, label, unit, polarity, formula, unavailableReason });

export const KPI_DEFINITIONS: KpiDefinition[] = [
  def("tickets_emitidos", "Senhas emitidas", "count", "neutral", "Total de senhas emitidas no período (data de emissão)."),
  def("count_pending", "Pendentes", "count", "neutral", "Senhas da coorte ainda aguardando (status waiting)."),
  def("count_in_service", "Em atendimento", "count", "neutral", "Senhas da coorte chamadas, em atendimento ou pausadas."),
  def("count_finished", "Concluídas", "count", "higher_better", "Senhas da coorte com status finished."),
  def("count_cancelled", "Canceladas", "count", "lower_better", "Senhas da coorte com status cancelled."),
  def("count_absent", "Não comparecimentos", "count", "lower_better", "Senhas da coorte com status absent."),
  def("count_lost", "Perdidas", "count", "lower_better", "Senhas da coorte que ficaram abertas após o dia (perdida/perdido)."),
  def("count_unfit", "Inaptas", "count", "neutral", "Senhas da coorte finalizadas como inaptas (unfit)."),
  def("count_other", "Outros status", "count", "neutral", "Senhas da coorte com status fora das categorias conhecidas."),
  def("wait_avg", "Espera média", "min", "lower_better", "Média de (1ª chamada - emissão) em minutos."),
  def("wait_median", "Espera mediana", "min", "lower_better", "Mediana de (1ª chamada - emissão) em minutos."),
  def("wait_p90", "Espera P90", "min", "lower_better", "Percentil 90 (R-7) da espera até a 1ª chamada; exige amostra >= 5."),
  def("wait_p95", "Espera P95", "min", "lower_better", "Percentil 95 (R-7) da espera até a 1ª chamada; exige amostra >= 5."),
  def("wait_max", "Espera máxima", "min", "lower_better", "Maior espera até a 1ª chamada."),
  def("start_wait_avg", "Espera até início", "min", "lower_better", "Média de (início do atendimento - emissão) em minutos."),
  def("service_avg", "Atendimento médio", "min", "neutral", "Média de (fim - início) das senhas concluídas."),
  def("service_p90", "Atendimento P90", "min", "neutral", "Percentil 90 de (fim - início) das concluídas; exige amostra >= 5."),
  def("finish_rate_closed", "Taxa de conclusão", "pct", "higher_better", "Concluídas / encerradas (concluídas+canceladas+ausentes+perdidas+inaptas)."),
  def("finish_rate_issued", "Conclusão sobre emitidas", "pct", "higher_better", "Concluídas / emitidas (métrica secundária)."),
  def("cancel_rate_closed", "Taxa de cancelamento", "pct", "lower_better", "Canceladas / encerradas."),
  def("absent_rate_closed", "Taxa de não comparecimento", "pct", "lower_better", "Ausentes / encerradas."),
  def("lost_rate_closed", "Taxa de perdidas", "pct", "lower_better", "Perdidas / encerradas."),
  def("sla_within_pct", "SLA cumprido", "pct", "higher_better", "Senhas com espera <= meta / senhas avaliadas (com meta e chamadas)."),
  def("sla_within_count", "Dentro da meta", "count", "higher_better", "Senhas chamadas com espera <= meta."),
  def("sla_breached_count", "Fora da meta", "count", "lower_better", "Senhas chamadas com espera > meta."),
  def("waiting_now", "Aguardando agora", "count", "neutral", "Senhas da coorte filtrada em espera neste momento."),
  def("in_service_now", "Em atendimento agora", "count", "neutral", "Senhas da coorte filtrada chamadas/em atendimento/pausadas neste momento."),
  def("waiting_beyond_target", "Aguardando além da meta", "count", "lower_better", "Senhas em espera, ainda não chamadas, cuja espera atual já excede a meta."),
  def("rating_avg", "Avaliação média", "none", "higher_better", "Média das avaliações.", "A avaliação do cliente ainda não é coletada."),
  def("return_rate", "Taxa de retorno", "pct", "lower_better", "Clientes que retornam.", "Não há identificação do cliente para medir retorno."),
  def("operator_utilization", "Utilização do operador", "pct", "neutral", "Tempo em atendimento / tempo disponível.", "Não há registro de jornada do operador."),
];

export const KPI_BY_KEY: Record<string, KpiDefinition> = Object.fromEntries(KPI_DEFINITIONS.map((d) => [d.key, d]));
