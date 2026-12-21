/**
 * Aptidão do doador por tempo no agendamento público: lê os doadores do Hemovida (cache da query) e aplica `casarDoador`.
 * Nunca falha o agendamento: demo, Hemovida fora do ar ou sem configuração => "não encontrado". Nada de nome/CPF/nascimento em log.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { APTIDAO_NAO_ENCONTRADA, casarDoador, type AptidaoTempoInput, type AptidaoTempoResult, type CandidatoAptidao } from "../domain/aptidaoTempo.ts";
import type { HemovidaDoacaoRow } from "../domain/hemovida.ts";
import { queryDoadores } from "../infra/hemovida/hemovidaQuery.ts";
import { deduplicar } from "./hemovidaDonors.ts";

export type AptidaoTempoDeps = {
  /** HEMOVIDA_DEMO=1: dados fictícios nunca respondem por uma pessoa real. */
  demo: () => boolean;
  ler: () => Promise<HemovidaDoacaoRow[]>;
};

const defaultDeps: AptidaoTempoDeps = { demo: () => process.env.HEMOVIDA_DEMO === "1", ler: () => queryDoadores() };

const isoDate = (d: Date | null | undefined): string | null => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null);

export const toCandidato = (r: HemovidaDoacaoRow): CandidatoAptidao => ({
  nome: r.doador ?? "",
  nascimento: isoDate(r.dtnasc),
  documento: r.documento ?? null,
  situacao: r.Situacao_Retorno ?? null,
  proximaDoacao: isoDate(r.Proxima_Doacao),
  nomeMae: r.nomemae ?? null,
});

export async function verificarAptidaoTempo(input: AptidaoTempoInput, deps: AptidaoTempoDeps = defaultDeps): Promise<AptidaoTempoResult> {
  if (deps.demo()) return APTIDAO_NAO_ENCONTRADA;
  try {
    const rows = deduplicar(await deps.ler());
    return casarDoador(rows.map(toCandidato), input);
  } catch (err) {
    console.warn(`[aptidaoTempo] Hemovida indisponível: ${safeErrorCode(err)}`);
    return APTIDAO_NAO_ENCONTRADA;
  }
}
