/**
 * Espelho de doadores do Hemovida (regras puras, sem I/O nem relógio: "hoje" sempre chega por parâmetro como chave YYYY-MM-DD).
 *  - O sync lê os doadores elegíveis do legado, deduplica por registro e grava o espelho (`RegistroEspelho`) com o telefone já normalizado.
 *  - Situação de retorno, dias para retorno e idade dependem de hoje: são DERIVADOS NA LEITURA, nunca congelados no espelho.
 *  - Minimização (LGPD): o documento (numident) não entra no espelho; só o HMAC do CPF (cpfHash) e o nome da mãe MASCARADO,
 *    usados pela aptidão por tempo do agendamento.
 */
import type { HemovidaSituacao } from "./hemovida.ts";
import { normalizarRh } from "./estoque.ts";
import { normalizarTelefone, type TelefoneStatus as TelefoneStatusLegado } from "./telefone.ts";

const DAY_MS = 86_400_000;

/** Doador elegível como vem do legado (datas como chave YYYY-MM-DD; sem documento). */
export interface DoadorEspelho {
  registro: string;
  nome: string;
  dtNasc: string | null;
  celular: string;
  tipoSanguineo: string;
  doacoes: number;
  doacoes365: number;
  ultimaDoacao: string | null;
  proximaDoacao: string | null;
  /** HMAC do CPF extraído do documento. "" = conferido, sem CPF válido no cadastro; null = não conferido (linha antiga ou sem pepper). */
  cpfHash?: string | null;
  /** Nome da mãe mascarado ("M**** D* S****"); o nome completo nunca é guardado. */
  maeMascarada?: string | null;
}

/** Linha da origem antes de deduplicar: `atendidoEm` (epoch ms do atendimento) decide qual linha do registro fica. */
export interface DoadorOrigem extends DoadorEspelho {
  atendidoEm: number | null;
}

/** Linha gravada no espelho: o doador + o telefone do legado normalizado + campos de filtro (ddd, busca). */
export interface RegistroEspelho {
  registro: string;
  nome: string;
  dtNasc: string | null;
  tipoSanguineo: string;
  doacoes: number;
  doacoes365: number;
  ultimaDoacao: string | null;
  proximaDoacao: string | null;
  telefoneOriginal: string;
  telefoneNumero: string;
  telefoneFormatado: string;
  telefoneStatus: TelefoneStatusLegado;
  telefoneMotivo: string;
  whatsapp: string;
  ddd: string;
  busca: string;
  /** Só gravados/lidos pela aptidão por tempo; a listagem da tela/convocação não os seleciona. */
  cpfHash?: string | null;
  maeMascarada?: string | null;
}

/**
 * `normalizarRh` (mesma usada no estoque de bolsas) aceita as variantes reais do legado ("P"/"N", "POS"/"NEG", "+"/"-");
 * o antigo `r === 'NEG' ? '-' : '+'` só reconhecia "NEG" exato e classificava qualquer outra grafia de Rh negativo como positivo.
 */
export function tipoSanguineo(abo: string | null, rh: string | null): string {
  const a = (abo ?? "").trim().toUpperCase();
  if (!a) return "";
  const sinal = normalizarRh(rh ?? "") === "-" ? "-" : "+";
  return `${a}${sinal}`;
}

/** Um doador por `registro`, mantendo a linha de atendimento mais recente (linha sem data só fica se não houver outra com data). */
export function deduplicarPorRegistro(rows: readonly DoadorOrigem[]): DoadorEspelho[] {
  const map = new Map<string, DoadorOrigem>();
  for (const r of rows) {
    const existing = map.get(r.registro);
    if (!existing || (r.atendidoEm != null && (existing.atendidoEm == null || r.atendidoEm > existing.atendidoEm))) {
      map.set(r.registro, r);
    }
  }
  return Array.from(map.values(), ({ atendidoEm: _atendidoEm, ...d }) => d);
}

/** Texto de busca (minúsculo) gravado no espelho: nome, registro e telefones (o filtro exato continua sendo o da leitura). */
export function textoBusca(parts: { nome: string; registro: string; telefoneFormatado: string; telefoneOriginal: string }): string {
  return [parts.nome.toLowerCase(), parts.registro, parts.telefoneFormatado, parts.telefoneOriginal].join(" | ");
}

/** Linha do espelho a partir do doador do legado (telefone normalizado com o DDD padrão). */
export function paraRegistroEspelho(d: DoadorEspelho, dddPadrao: string): RegistroEspelho {
  const tel = normalizarTelefone(d.celular, dddPadrao);
  return {
    registro: d.registro,
    nome: d.nome,
    dtNasc: d.dtNasc,
    tipoSanguineo: d.tipoSanguineo,
    doacoes: d.doacoes,
    doacoes365: d.doacoes365,
    ultimaDoacao: d.ultimaDoacao,
    proximaDoacao: d.proximaDoacao,
    telefoneOriginal: d.celular,
    telefoneNumero: tel.numero,
    telefoneFormatado: tel.formatado,
    telefoneStatus: tel.status,
    telefoneMotivo: tel.motivo,
    whatsapp: tel.whatsapp,
    ddd: tel.numero.slice(0, 2),
    busca: textoBusca({ nome: d.nome, registro: d.registro, telefoneFormatado: tel.formatado, telefoneOriginal: d.celular }),
    cpfHash: d.cpfHash ?? null,
    maeMascarada: d.maeMascarada ?? null,
  };
}

// ─── Derivações na leitura ("hoje" por parâmetro) ────────────────────────────

/** Dias até o doador poder doar de novo (próxima - hoje); negativo/zero = já pode. null sem data. */
export function diasParaRetorno(proximaKey: string | null, hojeKey: string): number | null {
  if (!proximaKey) return null;
  return Math.round((Date.parse(`${proximaKey}T00:00:00Z`) - Date.parse(`${hojeKey}T00:00:00Z`)) / DAY_MS);
}

/** Janela (em dias) do "próximo do retorno". */
export const DIAS_PROXIMO_RETORNO = 7;

/** Mesma regra do SQL legado: próxima <= hoje => cumprido; <= hoje + 7 => próximo; senão (ou sem data) => aguardando. */
export function situacaoRetorno(proximaKey: string | null, hojeKey: string): HemovidaSituacao {
  const dias = diasParaRetorno(proximaKey, hojeKey);
  if (dias == null) return "AGUARDANDO INTERVALO";
  if (dias <= 0) return "INTERVALO CUMPRIDO";
  if (dias <= DIAS_PROXIMO_RETORNO) return "PROXIMO DO RETORNO";
  return "AGUARDANDO INTERVALO";
}

/**
 * Faixa de `diasParaRetorno` de cada situação (para filtrar no banco sem recalcular a regra): `ate` inclusivo, `apos` exclusivo,
 * `semData` = inclui quem não tem próxima doação. Fonte única com `situacaoRetorno` (o teste garante a equivalência).
 */
export function faixaDiasSituacao(situacao: HemovidaSituacao): { apos: number | null; ate: number | null; semData: boolean } {
  if (situacao === "INTERVALO CUMPRIDO") return { apos: null, ate: 0, semData: false };
  if (situacao === "PROXIMO DO RETORNO") return { apos: 0, ate: DIAS_PROXIMO_RETORNO, semData: false };
  return { apos: DIAS_PROXIMO_RETORNO, ate: null, semData: true };
}

/** Idade completa em `hojeKey` (null sem data de nascimento ou data futura). */
export function calcularIdade(dtNascKey: string | null, hojeKey: string): number | null {
  if (!dtNascKey) return null;
  const [ny, nm, nd] = dtNascKey.split("-").map(Number);
  const [hy, hm, hd] = hojeKey.split("-").map(Number);
  let idade = hy - ny;
  if (hm < nm || (hm === nm && hd < nd)) idade--;
  return idade >= 0 ? idade : null;
}

// ─── Sync ────────────────────────────────────────────────────────────────────

/** Queda máxima aceita entre o espelho atual e a nova leitura (acima disso a rodada aborta: legado parcial/instável). */
export const QUEDA_MAXIMA = 0.5;

export type MotivoAbortarSync = "ORIGEM_VAZIA" | "QUEDA_SUSPEITA";

/**
 * Guarda contra apagar o espelho por uma leitura vazia/parcial do legado (null = pode gravar).
 * Leitura vazia SEMPRE aborta, inclusive na 1ª carga: gravar SUCESSO com 0 registros preencheria `ultimoSucessoEm` e liberaria a
 * convocação com o espelho vazio. Com o espelho vazio, qualquer carga não vazia é aceita (não há base para medir queda).
 */
export function avaliarNovaCarga(atual: number, novos: number, quedaMaxima = QUEDA_MAXIMA): MotivoAbortarSync | null {
  if (novos === 0) return "ORIGEM_VAZIA";
  if (atual === 0) return null;
  if (novos < atual * (1 - quedaMaxima)) return "QUEDA_SUSPEITA";
  return null;
}

export type FrescorEspelho = {
  /** Segundos desde o último sync com sucesso (null = nunca sincronizou). */
  defasagemSegundos: number | null;
  /** Mostra aviso na tela de doadores (nunca sincronizou ou passou do limite de aviso). */
  desatualizado: boolean;
  /** Convocação bloqueada: nunca sincronizou (NUNCA) ou passou do teto (VENCIDO). */
  bloqueio: "NUNCA" | "VENCIDO" | null;
};

/** Frescor do espelho no instante `agora`: `avisoMs` liga o aviso na tela; `bloqueioMs` (teto) bloqueia a convocação. */
export function avaliarFrescor(ultimoSucessoEm: Date | null, agora: Date, limites: { avisoMs: number; bloqueioMs: number }): FrescorEspelho {
  if (!ultimoSucessoEm) return { defasagemSegundos: null, desatualizado: true, bloqueio: "NUNCA" };
  const defasagemMs = Math.max(0, agora.getTime() - ultimoSucessoEm.getTime());
  return {
    defasagemSegundos: Math.floor(defasagemMs / 1000),
    desatualizado: defasagemMs > limites.avisoMs,
    bloqueio: defasagemMs > limites.bloqueioMs ? "VENCIDO" : null,
  };
}
