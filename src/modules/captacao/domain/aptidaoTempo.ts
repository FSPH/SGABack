/**
 * Aptidão do doador POR TEMPO no agendamento público (regras puras, sem I/O).
 * Casa quem se identifica (nome + data de nascimento + CPF opcional) com os doadores do espelho do Hemovida e diz se o intervalo desde a última
 * doação já foi cumprido. Só AVISA: o agendamento nunca é bloqueado por aqui.
 *  - O CPF não tem coluna própria no Hemovida: fica em `documento` (numident), misturado com RG etc.; só vale o que tem 11 dígitos e
 *    dígitos verificadores corretos (`cpfDoDocumento`). Documento que não é CPF = "sem CPF cadastrado".
 *  - No espelho (Postgres) só existe o HMAC do CPF (`cpfChave`): o CPF informado é convertido com o mesmo HMAC antes de comparar.
 *  - Nunca se revela dado de outra pessoa: cadastro COM CPF só casa se o CPF informado for igual; "não achou" e "CPF divergente" são iguais.
 */
import { z } from "zod";
import { DateKeySchema, isValidCpf, onlyDigits } from "./captacao.ts";

export type CandidatoAptidao = {
  nome: string;
  /** AAAA-MM-DD */
  nascimento: string | null;
  /** HMAC do CPF do cadastro (null = sem CPF válido no cadastro). */
  cpfChave: string | null;
  /** Situação de retorno derivada de hoje ("INTERVALO CUMPRIDO" = apto). */
  situacao: string | null;
  /** AAAA-MM-DD */
  proximaDoacao: string | null;
  /** Nome da mãe já mascarado ("M**** D* S****"). */
  maeMascarada: string | null;
};

export type AptidaoTempoResult = {
  found: boolean;
  status: "APTO" | "INAPTO_TEMPO" | null;
  proximaDoacao: string | null;
  semCpfNoBanco: boolean;
  /** Nome da mãe mascarado ("M**** D* S****") para o doador confirmar; null se não há ou não achou. */
  maeMascarada: string | null;
};

export const APTIDAO_NAO_ENCONTRADA: AptidaoTempoResult = { found: false, status: null, proximaDoacao: null, semCpfNoBanco: false, maeMascarada: null };

const MAE_MAX = 120;

/** "Maria da Silva" -> "M**** D* S****": 1ª letra de cada palavra e asteriscos do mesmo tamanho; vazio/nulo -> null. */
export function mascararNomeMae(nome: string | null | undefined): string | null {
  const limpo = (nome ?? "").replace(/\s+/g, " ").trim().slice(0, MAE_MAX).toUpperCase();
  if (!limpo) return null;
  return limpo.split(" ").map((p) => (p.length <= 1 ? p : p[0] + "*".repeat(p.length - 1))).join(" ");
}

export const SITUACAO_APTA = "INTERVALO CUMPRIDO";

export const AptidaoTempoSchema = z
  .object({
    nome: z
      .string()
      .trim()
      .min(2, "Informe o nome")
      .max(120, "Nome muito longo")
      // eslint-disable-next-line no-control-regex -- detectar controles é o objetivo
      .refine((v) => !/[\x00-\x1f\x7f]/.test(v), "Nome inválido"),
    birthDate: DateKeySchema.refine((d) => d <= new Date().toISOString().slice(0, 10) && Number(d.slice(0, 4)) >= new Date().getUTCFullYear() - 130, "Data de nascimento inválida"),
    cpf: z.string().trim().refine(isValidCpf, "CPF inválido").transform(onlyDigits).optional(),
  })
  .strict();
export type AptidaoTempoInput = { nome: string; birthDate: string; cpf?: string };

/** CPF (só dígitos) se o documento for um CPF válido; senão null. */
export function cpfDoDocumento(documento: string | null | undefined): string | null {
  if (!documento) return null;
  const digits = onlyDigits(documento);
  return digits.length === 11 && isValidCpf(digits) ? digits : null;
}

/** Sem acento, minúsculas e espaços simples. */
export function normalizarNome(nome: string): string {
  return nome.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
}

/** Nomes iguais, ou o mesmo primeiro e último nome com todos os nomes informados contidos no cadastrado. */
export function nomesCompativeis(informado: string, cadastrado: string): boolean {
  const a = normalizarNome(informado);
  const b = normalizarNome(cadastrado);
  if (!a || !b) return false;
  if (a === b) return true;
  const ta = a.split(" ");
  const tb = b.split(" ");
  if (ta.length < 2 || tb.length < 2) return false;
  if (ta[0] !== tb[0] || ta[ta.length - 1] !== tb[tb.length - 1]) return false;
  const set = new Set(tb);
  return ta.every((t) => set.has(t));
}

const resultado = (c: CandidatoAptidao): AptidaoTempoResult => {
  const apto = (c.situacao ?? "").trim().toUpperCase() === SITUACAO_APTA;
  const semCpf = c.cpfChave === null;
  return {
    found: true,
    status: apto ? "APTO" : "INAPTO_TEMPO",
    proximaDoacao: apto ? null : c.proximaDoacao,
    semCpfNoBanco: semCpf,
    // Nome da mãe só é devolvido quando o cadastro não tem CPF (único caso em que serve de confirmação extra).
    maeMascarada: semCpf ? c.maeMascarada : null,
  };
};

/**
 * Procura o doador. Candidato = mesma data de nascimento e nome compatível. Com CPF no cadastro, o CPF informado precisa ser igual
 * (ausente ou diferente => não encontrado). Sem CPF no cadastro, casa por nome + nascimento (`semCpfNoBanco`). Vários candidatos: o que
 * casa o CPF vence; sem CPF para desempatar, ambíguo => não encontrado.
 */
export function casarDoador(candidatos: readonly CandidatoAptidao[], input: { nome: string; birthDate: string; cpfChave?: string }): AptidaoTempoResult {
  const mesmaPessoa = candidatos.filter((c) => c.nascimento === input.birthDate && nomesCompativeis(input.nome, c.nome));
  if (mesmaPessoa.length === 0) return APTIDAO_NAO_ENCONTRADA;

  const cpf = input.cpfChave ?? null;
  const porCpf = cpf ? mesmaPessoa.filter((c) => c.cpfChave === cpf) : [];
  if (porCpf.length === 1) return resultado(porCpf[0]);
  if (porCpf.length > 1) return APTIDAO_NAO_ENCONTRADA;

  const semCpf = mesmaPessoa.filter((c) => c.cpfChave === null);
  const comCpf = mesmaPessoa.length - semCpf.length;
  // Havendo cadastro com CPF diferente do informado (ou sem CPF informado) entre os candidatos, é outra pessoa/ambíguo: nada a revelar.
  if (comCpf > 0) return APTIDAO_NAO_ENCONTRADA;
  return semCpf.length === 1 ? resultado(semCpf[0]) : APTIDAO_NAO_ENCONTRADA;
}
