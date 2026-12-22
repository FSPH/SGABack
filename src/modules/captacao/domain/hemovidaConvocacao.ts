/**
 * Convocação de doadores por WhatsApp para repor o estoque de um tipo sanguíneo (regras puras, sem I/O).
 *  - Qualquer situação de estoque permite convocar (`podeConvocar`): a decisão de quando convocar fica com quem opera.
 *  - Doador convocável: tipo COMPATÍVEL com o tipo em falta (pode doar para ele), situação INTERVALO CUMPRIDO (pode doar agora),
 *    WhatsApp válido, contato NÃO bloqueado (pediu para parar, em qualquer empresa) e fora do cooldown (não recebeu convocação nos
 *    últimos N dias). Sem repetição.
 *  - Ordem de envio (quem tem mais chance de vir primeiro): mesmo tipo do estoque, DDD prioritário, mais doações nos últimos 12 meses,
 *    mais doações no total.
 *  - Mensagem com texto PADRÃO (personalizável por empresa, ver hemovidaMensagemTemplate.ts): só o primeiro nome do doador,
 *    o tipo em falta e o nome do hemocentro.
 */
import { BLOOD_TYPES, type BloodType } from "./captacaoCampanha.ts";
import { fillTemplate } from "./captacaoEmailTemplate.ts";
import type { HemovidaDoadorDto } from "./hemovida.ts";
import type { SituacaoEstoque } from "./estoque.ts";

export const CONVOCACAO_MODOS = ["SELECIONADOS", "TODOS"] as const;
export type ConvocacaoModo = (typeof CONVOCACAO_MODOS)[number];

export const CONVOCACAO_SITUACOES = ["EMERGENCIA", "CRITICO", "ALERTA", "IDEAL", "DESCONHECIDA"] as const;
export type ConvocacaoSituacao = (typeof CONVOCACAO_SITUACOES)[number];

/** CANCELED: envio não feito porque o contato foi bloqueado (pendente cancelado pelo webhook ou barrado pelo worker antes do envio). */
export const ENVIO_STATUSES = ["PENDING", "SENDING", "SENT", "FAILED", "CANCELED"] as const;
export type EnvioStatus = (typeof ENVIO_STATUSES)[number];

/** Teto de destinatários de uma convocação (o worker ainda limita por hora). */
export const MAX_DESTINATARIOS = 500;

/** Situação do doador que permite doar agora (P2). */
export const SITUACAO_APTA = "INTERVALO CUMPRIDO";

/** Tipo do RECEPTOR (estoque em falta) => tipos de DOADOR que podem ser convocados para ele (P3). */
const COMPATIBILIDADE: Readonly<Record<BloodType, readonly BloodType[]>> = {
  "A+": ["A+", "A-", "O+", "O-"],
  "A-": ["A-", "O-"],
  "B+": ["B+", "B-", "O+", "O-"],
  "B-": ["B-", "O-"],
  "AB+": BLOOD_TYPES,
  "AB-": ["A-", "B-", "AB-", "O-"],
  "O+": ["O+", "O-"],
  "O-": ["O-"],
};

export function isBloodType(tipo: string): tipo is BloodType {
  return (BLOOD_TYPES as readonly string[]).includes(tipo);
}

/** Tipos de doadores que podem ser convocados para o tipo em falta (vazio se o tipo for desconhecido). */
export function tiposCompativeis(tipoEstoque: string): string[] {
  return isBloodType(tipoEstoque) ? [...COMPATIBILIDADE[tipoEstoque]] : [];
}

export function podeConvocar(situacao: SituacaoEstoque): situacao is ConvocacaoSituacao {
  return (CONVOCACAO_SITUACOES as readonly string[]).includes(situacao);
}

export type MotivoIgnorado =
  | "NAO_ENCONTRADO"
  | "TIPO_INCOMPATIVEL"
  | "NAO_APTO"
  | "SEM_WHATSAPP"
  | "BLOQUEADO"
  | "COOLDOWN"
  | "DUPLICADO"
  | "LIMITE";

export type DoadorConvocavel = Pick<HemovidaDoadorDto, "registro" | "nome" | "tipoSanguineo" | "situacao" | "whatsapp" | "doacoes" | "doacoes365"> & {
  /** Data (YYYY-MM-DD) da última doação; desempata a fila (quem doou há menos tempo vem antes). */
  ultimaDoacao?: string | null;
};

/** DDD do WhatsApp normalizado ("55" + DDD + número, 12 ou 13 dígitos); "" se o formato não bate. */
export function dddDoWhatsapp(whatsapp: string): string {
  return /^55\d{10,11}$/.test(whatsapp) ? whatsapp.slice(2, 4) : "";
}

/** Dia da última doação como número (YYYYMMDD) para comparar; sem data ou formato inválido = 0 (vai para o fim). */
function diaUltimaDoacao(d: DoadorConvocavel): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d.ultimaDoacao ?? "");
  return m ? Number(m[1] + m[2] + m[3]) : 0;
}

/** Critérios opcionais da fila (padrão: os dois ligados). Desligado = o critério não entra na ordenação. */
export type OrdemFila = { frequencia: boolean; recencia: boolean };
export const ORDEM_FILA_PADRAO: OrdemFila = { frequencia: true, recencia: true };

/** Comparador de prioridade (mesmo tipo > DDD prioritário > [doações em 12 meses] > [doação mais recente] > doações totais > registro). Determinístico. */
export function compararPrioridade(tipo: string, dddPrioritario: string, ordem: OrdemFila = ORDEM_FILA_PADRAO) {
  const pontos = (d: DoadorConvocavel) => [
    Number(d.tipoSanguineo === tipo),
    Number(dddPrioritario !== "" && dddDoWhatsapp(d.whatsapp) === dddPrioritario),
    ordem.frequencia ? (d.doacoes365 ?? 0) : 0,
    ordem.recencia ? diaUltimaDoacao(d) : 0,
    d.doacoes ?? 0,
  ];
  return (a: DoadorConvocavel, b: DoadorConvocavel): number => {
    const pa = pontos(a);
    const pb = pontos(b);
    for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
    return a.registro < b.registro ? -1 : a.registro > b.registro ? 1 : 0;
  };
}

export type SelecaoOpts = {
  /** Tipo sanguíneo em falta (receptor). */
  tipo: string;
  /** Modo SELECIONADOS: registros escolhidos na tela. Ignorado quando `todos`. */
  registros?: readonly string[];
  todos: boolean;
  /** Registros que já receberam convocação dentro do cooldown. */
  convocadosRecente: ReadonlySet<string>;
  /** Registros cujo telefone está no bloqueio global de contato (a aplicação resolve pela chave HMAC do telefone). */
  bloqueados: ReadonlySet<string>;
  max?: number;
  /** true => só doadores do MESMO tipo do estoque em falta (convocação automática); false/ausente => tipos compatíveis. */
  somenteTipoExato?: boolean;
  /** DDD (2 dígitos) que vai na frente da fila; vazio/ausente = sem prioridade de DDD. */
  dddPrioritario?: string;
  /** Critérios da fila por frequência/recência (ausente = ambos ligados). */
  ordem?: OrdemFila;
  /**
   * Convite individual: aceita doador fora do intervalo (PROXIMO_DO_RETORNO/AGUARDANDO_INTERVALO), o convite antecipado.
   * Só vale no modo SELECIONADOS com exatamente 1 registro; no modo TODOS (ou com mais registros) é ignorado.
   */
  individual?: boolean;
};

export type Selecao<D extends DoadorConvocavel> = {
  destinatarios: D[];
  ignorados: Partial<Record<MotivoIgnorado, number>>;
  totalIgnorados: number;
};

/**
 * Filtra os doadores convocáveis.
 *  - SELECIONADOS: cada registro pedido é avaliado e, se recusado, conta no motivo (registro fora da lista da empresa = NAO_ENCONTRADO).
 *    Convite individual (`individual` com 1 registro): o doador ainda no intervalo também entra (convite antecipado).
 *  - TODOS: o universo é quem tem tipo compatível e está apto; dentro dele, sem WhatsApp/bloqueado/cooldown/limite contam como ignorados
 *    (incompatíveis e inaptos não entram na conta: seriam milhares). A fila segue `compararPrioridade`.
 *  Ordem dos motivos de cada candidato: DUPLICADO > SEM_WHATSAPP > BLOQUEADO > COOLDOWN > LIMITE (bloqueado vem antes do cooldown: o
 *  motivo que não passa com o tempo prevalece).
 */
export function selecionarDestinatarios<D extends DoadorConvocavel>(doadores: readonly D[], opts: SelecaoOpts): Selecao<D> {
  const compat = new Set(opts.somenteTipoExato ? (isBloodType(opts.tipo) ? [opts.tipo] : []) : tiposCompativeis(opts.tipo));
  const max = opts.max ?? MAX_DESTINATARIOS;
  const ignorados: Partial<Record<MotivoIgnorado, number>> = {};
  const ignorar = (m: MotivoIgnorado) => (ignorados[m] = (ignorados[m] ?? 0) + 1);
  const porRegistro = new Map(doadores.map((d) => [d.registro, d]));

  const aceitaNaoApto = opts.individual === true && !opts.todos && (opts.registros?.length ?? 0) === 1;

  let candidatos: D[];
  if (opts.todos) {
    candidatos = doadores
      .filter((d) => compat.has(d.tipoSanguineo) && d.situacao === SITUACAO_APTA)
      .sort(compararPrioridade(opts.tipo, opts.dddPrioritario ?? "", opts.ordem));
  } else {
    candidatos = [];
    for (const registro of opts.registros ?? []) {
      const d = porRegistro.get(registro);
      if (!d) ignorar("NAO_ENCONTRADO");
      else if (!compat.has(d.tipoSanguineo)) ignorar("TIPO_INCOMPATIVEL");
      else if (d.situacao !== SITUACAO_APTA && !aceitaNaoApto) ignorar("NAO_APTO");
      else candidatos.push(d);
    }
  }

  const vistos = new Set<string>();
  const destinatarios: D[] = [];
  for (const d of candidatos) {
    if (vistos.has(d.registro)) ignorar("DUPLICADO");
    else if (!d.whatsapp) ignorar("SEM_WHATSAPP");
    else if (opts.bloqueados.has(d.registro)) ignorar("BLOQUEADO");
    else if (opts.convocadosRecente.has(d.registro)) ignorar("COOLDOWN");
    else if (destinatarios.length >= max) ignorar("LIMITE");
    else destinatarios.push(d);
    vistos.add(d.registro);
  }
  const totalIgnorados = Object.values(ignorados).reduce((s, n) => s + (n ?? 0), 0);
  return { destinatarios, ignorados, totalIgnorados };
}

/**
 * Texto padrão (P4). Placeholders: {nome} (primeiro nome), {tipo} (tipo convocado) e {hemocentro}.
 * NEUTRO de propósito: vale para a convocação em massa e para o convite individual/antecipado, então não afirma urgência do
 * estoque nem que o doador já pode doar.
 */
export const TEMPLATE_CONVOCACAO =
  "Olá, {nome}! A equipe do {hemocentro} convida você para doar sangue {tipo}. " +
  "Sua doação pode salvar vidas. Contamos com você!\n" +
  "Responda SIM para agendar, NÃO se não puder agora ou PARAR para não receber mais mensagens.";

/** Só o primeiro nome, capitalizado (minimização: nada de nome completo na mensagem). */
export function primeiroNome(nome: string): string {
  const first = nome.trim().split(/\s+/)[0] ?? "";
  if (!first) return "doador(a)";
  return first.charAt(0).toLocaleUpperCase("pt-BR") + first.slice(1).toLocaleLowerCase("pt-BR");
}

/** `template`: texto customizado da empresa (null/ausente = TEMPLATE_CONVOCACAO). */
export function montarMensagem(nomeDoador: string, tipoEstoque: string, hemocentro: string, template?: string | null): string {
  const valores: Record<string, string> = {
    nome: primeiroNome(nomeDoador),
    tipo: tipoEstoque,
    hemocentro: hemocentro.trim() || "hemocentro",
  };
  return fillTemplate(template ?? TEMPLATE_CONVOCACAO, valores);
}
