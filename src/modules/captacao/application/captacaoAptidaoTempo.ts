/**
 * Aptidão do doador por tempo no agendamento público: lê o ESPELHO de doadores (Postgres) pelo nascimento e aplica `casarDoador`.
 * O espelho guarda só o HMAC do CPF e o nome da mãe mascarado; o CPF informado é convertido com o mesmo HMAC para comparar.
 * Nunca falha o agendamento: demo, sem pepper ou erro de leitura => "não encontrado". Nada de nome/CPF/nascimento em log.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { APTIDAO_NAO_ENCONTRADA, casarDoador, nomesCompativeis, type AptidaoTempoInput, type AptidaoTempoResult, type CandidatoAptidao } from "../domain/aptidaoTempo.ts";
import { onlyDigits } from "../domain/captacao.ts";
import { situacaoRetorno } from "../domain/hemovidaDoador.ts";
import { cpfHasherFromEnv, type CpfHasher } from "../infra/hemovida/cpfHash.ts";
import { buscarCandidatosPorNascimento, type CandidatoEspelho } from "../infra/hemovida/HemovidaDoadorEspelhoRepository.ts";
import { HEMOVIDA_TIMEZONE } from "./hemovidaDonors.ts";
import { toLocal } from "./captacaoSlots.ts";

export type AptidaoTempoDeps = {
  /** HEMOVIDA_DEMO=1: dados fictícios nunca respondem por uma pessoa real. */
  demo: () => boolean;
  ler: (nascimento: string) => Promise<CandidatoEspelho[]>;
  hoje: () => string;
  /** null = sem CAPTACAO_PEPPER: não há como comparar CPF, então nada é devolvido. */
  hasher: () => CpfHasher | null;
};

const defaultDeps: AptidaoTempoDeps = {
  demo: () => process.env.HEMOVIDA_DEMO === "1",
  ler: buscarCandidatosPorNascimento,
  hoje: () => toLocal(new Date(), HEMOVIDA_TIMEZONE).date,
  hasher: () => cpfHasherFromEnv(),
};

/**
 * Situação derivada de hoje, como na leitura da tela de doadores. Linha com cpf_hash NULL ainda não foi conferida pelo sync (migration
 * recente ou sync sem pepper): é ignorada, senão todo mundo pareceria "sem CPF no banco". "" = conferido sem CPF válido.
 */
export function toCandidatos(rows: CandidatoEspelho[], hojeKey: string): CandidatoAptidao[] {
  return rows.filter((r) => r.cpfHash !== null).map((r) => ({
    nome: r.nome,
    nascimento: r.dtNasc,
    cpfChave: r.cpfHash === "" ? null : r.cpfHash,
    situacao: situacaoRetorno(r.proximaDoacao, hojeKey),
    proximaDoacao: r.proximaDoacao,
    maeMascarada: r.maeMascarada,
  }));
}

/** Só contagens, nunca nome, CPF ou nascimento: separa "a consulta não trouxe ninguém" de "trouxe, mas nome/CPF não casam". */
function logDiagnostico(candidatos: CandidatoAptidao[], cpfChave: string | undefined, input: AptidaoTempoInput, found: boolean): void {
  const nomeOk = candidatos.filter((c) => nomesCompativeis(input.nome, c.nome));
  const comCpf = nomeOk.filter((c) => c.cpfChave !== null);
  const cpfIgual = cpfChave ? comCpf.filter((c) => c.cpfChave === cpfChave).length : 0;
  console.info(`[aptidaoTempo] found=${found} cadastrosNoNascimento=${candidatos.length} nomeCompativel=${nomeOk.length} comCpfValido=${comCpf.length} cpfIgual=${cpfIgual}`);
}

export async function verificarAptidaoTempo(input: AptidaoTempoInput, deps: AptidaoTempoDeps = defaultDeps): Promise<AptidaoTempoResult> {
  if (deps.demo()) {
    console.info("[aptidaoTempo] motivo=demo (HEMOVIDA_DEMO=1): sempre não encontrado");
    return APTIDAO_NAO_ENCONTRADA;
  }
  const hasher = deps.hasher();
  if (!hasher) {
    console.warn("[aptidaoTempo] motivo=sem CAPTACAO_PEPPER: não é possível comparar CPF");
    return APTIDAO_NAO_ENCONTRADA;
  }
  try {
    const candidatos = toCandidatos(await deps.ler(input.birthDate), deps.hoje());
    const cpfChave = input.cpf ? hasher(onlyDigits(input.cpf)) : undefined;
    const resultado = casarDoador(candidatos, { nome: input.nome, birthDate: input.birthDate, cpfChave });
    logDiagnostico(candidatos, cpfChave, input, resultado.found);
    return resultado;
  } catch (err) {
    console.warn(`[aptidaoTempo] espelho indisponível: ${safeErrorCode(err)}`);
    return APTIDAO_NAO_ENCONTRADA;
  }
}
