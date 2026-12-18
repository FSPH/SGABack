/**
 * Ao LIGAR o aviso interno (enabled false -> true), avisa na hora os tipos que JÁ estão no nível de alerta.
 * Sem isso, o job de estoque (que marca "já avisei" mesmo com o aviso desligado) só reenviaria na próxima piora ou no lembrete.
 * Enfileira no outbox da empresa do contexto (o worker respeita janela, delay, lote e teto/hora). Nunca lança: falhar aqui
 * não pode impedir o salvamento da configuração.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { isMailerEnabled } from "../../../platform/mail/mailer.ts";
import { agregarPorTipo, parseSituacao, type EstoqueSanguineoRow, type SituacaoEstoque } from "../domain/estoque.ts";
import { detectarCriticos, eventoDe, type EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { enfileirarParaEmpresa } from "../infra/estoqueAlertaEmail.ts";
import { queryEstoque } from "../infra/hemovida/estoqueQuery.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import { estoqueAlertaConfig } from "./captacaoConfig.ts";

export type AoLigarDeps = {
  mailerAtivo: () => boolean;
  ler: () => Promise<EstoqueSanguineoRow[]>;
  nivel: () => SituacaoEstoque;
  enfileirar: (eventos: EstoqueCriticoEvent[]) => Promise<number>;
};

const defaultDeps: AoLigarDeps = {
  mailerAtivo: isMailerEnabled,
  ler: () => queryEstoque(currentEmpresaId(), true),
  nivel: () => estoqueAlertaConfig().nivel,
  enfileirar: enfileirarParaEmpresa,
};

/** Devolve quantas linhas entraram na fila (0 se nada estava crítico, sem SMTP ou em caso de erro). */
export async function avisarCriticosAoLigar(now: Date, deps: AoLigarDeps = defaultDeps): Promise<number> {
  try {
    if (!deps.mailerAtivo()) return 0;
    const criticos = detectarCriticos(agregarPorTipo(await deps.ler()), deps.nivel());
    if (criticos.length === 0) return 0;
    const eventos: EstoqueCriticoEvent[] = criticos.map((i) => {
      const situacao = parseSituacao(i.situacao);
      return { tipoSanguineo: i.tipoSanguineo, situacao, situacaoAnterior: null, quantidade: i.quantidade, minimo: i.minimo, ideal: i.ideal, detectadoEm: now, evento: eventoDe(situacao) };
    });
    return await deps.enfileirar(eventos);
  } catch (err) {
    console.warn(`[notificacaoInterna] não foi possível avisar o estoque crítico ao ligar: ${safeErrorCode(err, "ENFILEIRAR_ERROR")}`);
    return 0;
  }
}
