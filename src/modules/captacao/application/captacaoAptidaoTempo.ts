/**
 * Aptidão do doador por tempo no agendamento público: consulta pontual ao Hemovida pelo nascimento e aplica `casarDoador`.
 * Nunca falha o agendamento: demo, Hemovida fora do ar ou sem configuração => "não encontrado". Nada de nome/CPF/nascimento em log.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { APTIDAO_NAO_ENCONTRADA, casarDoador, type AptidaoTempoInput, type AptidaoTempoResult, type CandidatoAptidao } from "../domain/aptidaoTempo.ts";
import { situacaoRetorno } from "../domain/hemovidaDoador.ts";
import { buscarPorNascimento, type AptidaoLegadoRow } from "../infra/hemovida/aptidaoLegacyQuery.ts";
import { HEMOVIDA_TIMEZONE } from "./hemovidaDonors.ts";
import { toLocal } from "./captacaoSlots.ts";

export type AptidaoTempoDeps = {
  /** HEMOVIDA_DEMO=1: dados fictícios nunca respondem por uma pessoa real. */
  demo: () => boolean;
  ler: (nascimento: string) => Promise<AptidaoLegadoRow[]>;
  hoje: () => string;
};

const defaultDeps: AptidaoTempoDeps = {
  demo: () => process.env.HEMOVIDA_DEMO === "1",
  ler: buscarPorNascimento,
  hoje: () => toLocal(new Date(), HEMOVIDA_TIMEZONE).date,
};

const isoDate = (d: Date | null | undefined): string | null => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null);

/** Um candidato por registro (a última doação decide a próxima). A situação é derivada de hoje, como na leitura do espelho. */
export function toCandidatos(rows: AptidaoLegadoRow[], hojeKey: string): CandidatoAptidao[] {
  const porRegistro = new Map<string, AptidaoLegadoRow>();
  for (const r of rows) {
    const k = String(r.registro);
    const atual = porRegistro.get(k);
    if (!atual || (r.Ultima_Doacao && (!atual.Ultima_Doacao || r.Ultima_Doacao > atual.Ultima_Doacao))) porRegistro.set(k, r);
  }
  return [...porRegistro.values()].map((r) => {
    const proxima = isoDate(r.Proxima_Doacao);
    return {
      nome: r.doador ?? "",
      nascimento: isoDate(r.dtnasc),
      documento: r.documento ?? null,
      situacao: situacaoRetorno(proxima, hojeKey),
      proximaDoacao: proxima,
      nomeMae: r.nomemae ?? null,
    };
  });
}

export async function verificarAptidaoTempo(input: AptidaoTempoInput, deps: AptidaoTempoDeps = defaultDeps): Promise<AptidaoTempoResult> {
  if (deps.demo()) return APTIDAO_NAO_ENCONTRADA;
  try {
    const rows = await deps.ler(input.birthDate);
    return casarDoador(toCandidatos(rows, deps.hoje()), input);
  } catch (err) {
    console.warn(`[aptidaoTempo] Hemovida indisponível: ${safeErrorCode(err)}`);
    return APTIDAO_NAO_ENCONTRADA;
  }
}
