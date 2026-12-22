/**
 * Caso de uso: convocar doadores por WhatsApp para um tipo sanguíneo com estoque crítico (padrão outbox).
 * O request só valida e grava (convocação + envios PENDING numa transação) e responde 202; quem envia é o convocacaoWorker.
 * Nunca aceita telefone do cliente: o destinatário é resolvido pelo `registro` contra os doadores DA EMPRESA do token.
 * Os doadores vêm do ESPELHO (Postgres): sem sync com sucesso (ou com defasagem acima do teto) a convocação responde 503.
 * A prévia (contagem do diálogo) usa a MESMA seleção do envio real (`selecionarParaConvocacao`): a contagem e o envio não divergem.
 * Bloqueio de contato: o telefone de cada doador vira a chave HMAC (TelefoneChaveHasher, atual + anterior da rotação) e quem está no
 * bloqueio global sai como BLOQUEADO; cada envio grava a chave (telefoneChave) para o worker rechecar o bloqueio e abrir a conversa.
 * Sem a chave HMAC configurada não há bloqueio possível (o webhook que bloqueia também exige a chave): a seleção segue sem ele.
 * Agenda: toda convocação nova leva a agenda do link da resposta SIM (`agendaId`), que precisa ser CONVOCÁVEL na empresa do pedido
 * (application/convocacaoAgenda.ts); senão 422 AGENDA_INDISPONIVEL com o motivo.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { agregarPorTipo, parseSituacao } from "../domain/estoque.ts";
import {
  SITUACAO_APTA,
  TEMPLATE_CONVOCACAO,
  montarMensagem,
  podeConvocar,
  selecionarDestinatarios,
  tiposCompativeis,
  isBloodType,
  type OrdemFila,
  type ConvocacaoModo,
  type ConvocacaoSituacao,
  type DoadorConvocavel,
  type MotivoIgnorado,
  type Selecao,
} from "../domain/hemovidaConvocacao.ts";
import { CaptacaoError } from "./captacaoErrors.ts";
import type { AgendaConvocavel } from "./convocacaoAgenda.ts";
import type { ConsultaBloqueioContato, TelefoneChaveHasher } from "./convocacaoConversaPorts.ts";
import type {
  Clock,
  ConvocacaoRepository,
  ConvocacaoTemplateReader,
  DoadoresReader,
  EstoqueEmpresaReader,
  FrescorEspelhoReader,
  HemocentroNomeReader,
} from "./hemovidaConvocacaoPorts.ts";

const DAY_MS = 86_400_000;

/** Nome fictício da mensagem de exemplo da prévia (nunca o nome de um doador real). */
export const NOME_EXEMPLO = "Maria";

/** O que a seleção de destinatários precisa (envio real e prévia). */
export type SelecaoDeps = {
  doadores: DoadoresReader;
  repo: Pick<ConvocacaoRepository, "convocadosDesde">;
  clock: Clock;
  /** Dias de cooldown por doador. */
  cooldownDias: () => number;
  /** DDD que vai na frente da fila (vazio = sem prioridade). */
  dddPrioritario?: () => string | Promise<string>;
  /**
   * Parâmetros da fila da empresa (tela): quando presente, vale no lugar de `dddPrioritario` e do cooldown do servidor.
   * `cooldownDias` null = usa `cooldownDias()`.
   */
  parametrosFila?: () => Promise<ParametrosFila>;
  /** Chave HMAC do telefone (bloqueio/conversa). */
  hasher: TelefoneChaveHasher;
  bloqueios: ConsultaBloqueioContato;
};

/** Prévia: a seleção + o nome do hemocentro (mensagem de exemplo) + o template customizado da empresa (null = padrão). */
export type PreviaDeps = SelecaoDeps & { hemocentro: HemocentroNomeReader; templates: ConvocacaoTemplateReader };

export type ConvocarDeps = PreviaDeps & {
  estoque: EstoqueEmpresaReader;
  /** Agenda do link (convocável na empresa do pedido). */
  agendas: Pick<AgendaConvocavel, "exigir">;
  repo: ConvocacaoRepository;
  espelho: FrescorEspelhoReader;
  /** false => 503 (sem Evolution configurada, nada seria enviado). */
  whatsappHabilitado: () => boolean;
  /** HEMOVIDA_DEMO=1 => 409: dados fictícios nunca geram mensagem real. */
  demo: () => boolean;
};

/** Parâmetros da fila lidos da configuração da empresa. */
export type ParametrosFila = { dddPrioritario: string; ordem: OrdemFila; cooldownDias: number | null };

export type ConvocarInput = {
  empresaId: number;
  userId: number | null;
  tipoSanguineo: string;
  modo: ConvocacaoModo;
  registros?: readonly string[];
  /** Só doadores do mesmo tipo do estoque em falta (convocação automática). Ausente = tipos compatíveis (disparo manual). */
  somenteTipoExato?: boolean;
  /** Teto de destinatários desta convocação (automática; 1..MAX_DESTINATARIOS). Ausente = MAX_DESTINATARIOS. */
  maxDestinatarios?: number;
  /** Agenda cujo link vai na resposta SIM (obrigatória; validada contra a empresa). */
  agendaId: number;
  /**
   * Convite individual (tela de doadores): exige SELECIONADOS com exatamente 1 registro, aceita doador ainda no intervalo
   * (convite antecipado) e não depende do estoque (snapshot DESCONHECIDA/0). Cooldown, bloqueio e WhatsApp valem igual.
   */
  individual?: boolean;
};

export type ConvocarResult = {
  id: number;
  totalDestinatarios: number;
  ignorados: number;
  ignoradosPorMotivo: Partial<Record<MotivoIgnorado, number>>;
};

/** 503 quando o espelho nunca sincronizou ou está velho demais (o WhatsApp iria para quem talvez já não seja elegível). */
async function exigirEspelhoFresco(espelho: FrescorEspelhoReader): Promise<void> {
  const { bloqueio } = await espelho.frescor();
  if (bloqueio === "NUNCA") {
    throw new CaptacaoError(503, "HEMOVIDA_SYNC_PENDENTE", "A base de doadores ainda não foi sincronizada com o Hemovida");
  }
  if (bloqueio === "VENCIDO") {
    throw new CaptacaoError(503, "HEMOVIDA_DADOS_DESATUALIZADOS", "A base de doadores está desatualizada: a convocação fica bloqueada até o próximo sync");
  }
}

type PedidoSelecao = {
  empresaId: number;
  tipoSanguineo: string;
  modo: ConvocacaoModo;
  registros?: readonly string[];
  somenteTipoExato?: boolean;
  maxDestinatarios?: number;
  individual?: boolean;
};

/** Registros cujo telefone (qualquer chave de busca: atual ou anterior da rotação) está no bloqueio global. Uma consulta em lote. */
async function registrosBloqueados(deps: Pick<SelecaoDeps, "hasher" | "bloqueios">, doadores: readonly DoadorConvocavel[]): Promise<Set<string>> {
  if (!deps.hasher.configurado()) return new Set();
  const registrosPorChave = new Map<string, string[]>();
  for (const d of doadores) {
    if (!d.whatsapp) continue;
    for (const chave of deps.hasher.chavesBusca(d.whatsapp)) {
      const registros = registrosPorChave.get(chave);
      if (registros) registros.push(d.registro);
      else registrosPorChave.set(chave, [d.registro]);
    }
  }
  if (registrosPorChave.size === 0) return new Set();
  const bloqueadas = await deps.bloqueios.bloqueadas([...registrosPorChave.keys()]);
  return new Set([...bloqueadas].flatMap((chave) => registrosPorChave.get(chave) ?? []));
}

/** Chave HMAC (atual) gravada no envio; null sem a chave HMAC configurada ou se o número não normaliza. */
function chaveDoEnvio(hasher: TelefoneChaveHasher, telefone: string): string | null {
  return hasher.configurado() ? (hasher.calcularChave(telefone)?.chave ?? null) : null;
}

/** Início da janela de cooldown por doador (agora - cooldownDias): mesma regra na seleção e na reconferência do criarLote. */
function inicioCooldown(agora: Date, cooldownDias: number): Date {
  return new Date(agora.getTime() - cooldownDias * DAY_MS);
}

/** Fonte única da seleção: lê o recorte do espelho + cooldown + bloqueio e aplica a regra do domínio (envio real e prévia). */
export async function selecionarParaConvocacao(
  deps: SelecaoDeps,
  pedido: PedidoSelecao,
): Promise<{
  doadores: DoadorConvocavel[];
  recentes: ReadonlySet<string>;
  bloqueados: ReadonlySet<string>;
  selecao: Selecao<DoadorConvocavel>;
  /** Início da janela de cooldown efetivamente usada (considerando parametrosFila): reusado na reconferência do criarLote. */
  cooldownDesde: Date;
}> {
  const todos = pedido.modo === "TODOS";
  const agora = deps.clock.now();
  const parametros = await deps.parametrosFila?.();
  const cooldownDias = parametros?.cooldownDias ?? deps.cooldownDias();
  const cooldownDesde = inicioCooldown(agora, cooldownDias);
  const [doadores, recentes, dddConfigurado] = await Promise.all([
    deps.doadores.listar(
      pedido.empresaId,
      todos ? { tipos: pedido.somenteTipoExato ? (isBloodType(pedido.tipoSanguineo) ? [pedido.tipoSanguineo] : []) : tiposCompativeis(pedido.tipoSanguineo), apenasAptos: true } : { registros: pedido.registros ?? [] },
    ),
    deps.repo.convocadosDesde(pedido.empresaId, cooldownDesde),
    parametros ? parametros.dddPrioritario : (deps.dddPrioritario?.() ?? ""),
  ]);
  const dddPrioritario = dddConfigurado;
  // O telefone já vem ajustado pela empresa (listarDoadores): a chave é a do número que receberia a mensagem.
  const bloqueados = await registrosBloqueados(deps, doadores);
  const selecao = selecionarDestinatarios(doadores, {
    tipo: pedido.tipoSanguineo,
    todos,
    registros: pedido.registros,
    somenteTipoExato: pedido.somenteTipoExato,
    max: pedido.maxDestinatarios,
    ordem: parametros?.ordem,
    convocadosRecente: recentes,
    bloqueados,
    dddPrioritario,
    individual: pedido.individual,
  });
  return { doadores, recentes, bloqueados, selecao, cooldownDesde };
}

/** Convite individual só com SELECIONADOS + exatamente 1 registro (defesa além do schema HTTP). */
function exigirConviteIndividualValido(input: ConvocarInput): void {
  if (input.individual === true && !(input.modo === "SELECIONADOS" && input.registros?.length === 1)) {
    throw new CaptacaoError(422, "CONVITE_INDIVIDUAL_INVALIDO", "O convite individual exige exatamente um doador selecionado");
  }
}

/**
 * Snapshot do estoque gravado na convocação. Convite individual não depende do estoque (nem consulta o legado): DESCONHECIDA/0.
 * Convocação normal: lê o estoque da empresa (503 se falhar; 409 ESTOQUE_NAO_CRITICO se o tipo não tiver linha).
 */
async function snapshotEstoque(
  deps: Pick<ConvocarDeps, "estoque">,
  input: Pick<ConvocarInput, "empresaId" | "tipoSanguineo" | "individual">,
): Promise<{ situacao: ConvocacaoSituacao; quantidade: number }> {
  if (input.individual === true) return { situacao: "DESCONHECIDA", quantidade: 0 };
  let rows;
  try {
    rows = await deps.estoque.ler(input.empresaId);
  } catch (err) {
    console.error(`[convocacao] falha ao ler o estoque: ${safeErrorCode(err)}`);
    throw new CaptacaoError(503, "ESTOQUE_INDISPONIVEL", "Não foi possível consultar o estoque agora");
  }
  const item = agregarPorTipo(rows).find((i) => i.tipoSanguineo === input.tipoSanguineo);
  const situacao = parseSituacao(item?.situacao ?? null);
  if (!item || !podeConvocar(situacao)) {
    throw new CaptacaoError(409, "ESTOQUE_NAO_CRITICO", "O estoque deste tipo sanguíneo não está crítico", undefined, { situacao });
  }
  return { situacao, quantidade: Math.trunc(item.quantidade) };
}

export function createConvocar(deps: ConvocarDeps): (input: ConvocarInput) => Promise<ConvocarResult> {
  return async function convocar(input) {
    if (deps.demo()) throw new CaptacaoError(409, "DEMO_MODE", "Modo demonstração: a convocação por WhatsApp está desativada");
    if (!deps.whatsappHabilitado()) throw new CaptacaoError(503, "WHATSAPP_DISABLED", "Envio por WhatsApp não configurado");
    exigirConviteIndividualValido(input);
    await exigirEspelhoFresco(deps.espelho);
    // 0. Agenda do link: existe NA EMPRESA, ativa e (se de campanha) aberta ao público e com inscrições abertas.
    await deps.agendas.exigir(input.empresaId, input.agendaId);

    // 1. Snapshot do estoque do tipo (gravado na convocação; o convite individual não depende dele).
    const estoque = await snapshotEstoque(deps, input);

    // 2. Doadores da empresa + cooldown; 3. seleção (regras no domínio).
    const [{ selecao, cooldownDesde }, hemocentro, template] = await Promise.all([
      selecionarParaConvocacao(deps, input),
      deps.hemocentro.nome(input.empresaId),
      deps.templates.convocacao(input.empresaId),
    ]);
    if (selecao.destinatarios.length === 0) {
      throw new CaptacaoError(422, "SEM_DESTINATARIOS", "Nenhum doador elegível para esta convocação", undefined, {
        ignorados: selecao.totalIgnorados,
        ignoradosPorMotivo: selecao.ignorados,
      });
    }

    // 4. Grava em transação (o envio é do worker). O repositório serializa por doador e reconfere o cooldown: quem outra requisição
    // concorrente acabou de convocar sai como COOLDOWN (sem envio duplicado).
    const lote = await deps.repo.criarLote(
      {
        empresaOperadoraId: input.empresaId,
        tipoSanguineo: input.tipoSanguineo,
        situacaoEstoque: estoque.situacao,
        quantidadeEstoque: estoque.quantidade,
        modo: input.modo,
        template: template ?? TEMPLATE_CONVOCACAO,
        criadoPorUserId: input.userId,
        agendaId: input.agendaId,
      },
      selecao.destinatarios.map((d) => ({
        registro: d.registro,
        telefone: d.whatsapp,
        texto: montarMensagem(d.nome, input.tipoSanguineo, hemocentro, template),
        telefoneChave: chaveDoEnvio(deps.hasher, d.whatsapp),
      })),
      cooldownDesde,
    );
    const corridos = lote.emCooldown.length;
    const ignoradosPorMotivo = corridos > 0 ? { ...selecao.ignorados, COOLDOWN: (selecao.ignorados.COOLDOWN ?? 0) + corridos } : selecao.ignorados;
    const ignorados = selecao.totalIgnorados + corridos;
    if (lote.id === null) {
      throw new CaptacaoError(422, "SEM_DESTINATARIOS", "Nenhum doador elegível para esta convocação", undefined, { ignorados, ignoradosPorMotivo });
    }
    return {
      id: lote.id,
      totalDestinatarios: selecao.destinatarios.length - corridos,
      ignorados,
      ignoradosPorMotivo,
    };
  };
}

export type PreviaTipo = {
  tipoSanguineo: string;
  aptos: number;
  semWhatsapp: number;
  /** Contato no bloqueio global (pediu para parar); mesma precedência da seleção: depois de sem WhatsApp, antes do cooldown. */
  bloqueados: number;
  emCooldown: number;
  elegiveis: number;
};

export type PreviaConvocacao = {
  tipoSanguineo: string;
  /** Como a mensagem chega ao doador, com um nome FICTÍCIO fixo (nunca o de um doador real). */
  mensagemExemplo: string;
  tiposCompativeis: string[];
  /** Um item por tipo compatível (mesma ordem de tiposCompativeis). */
  porTipo: PreviaTipo[];
  /** elegiveis = quantos receberiam a mensagem no modo TODOS agora (já com cooldown e teto); limite = cortados pelo teto. */
  total: PreviaTipo & { limite: number };
};

/**
 * Prévia da convocação no modo TODOS (contagem do diálogo numa chamada): aptos (intervalo cumprido) por tipo compatível, quantos
 * estão sem WhatsApp, bloqueados, em cooldown e quantos seriam chamados. Mesma seleção do envio real; não grava nada nem exige WhatsApp.
 * `mensagemExemplo`: o mesmo montarMensagem do envio, com NOME_EXEMPLO.
 */
export function createPreviaConvocacao(deps: PreviaDeps): (input: { empresaId: number; tipoSanguineo: string }) => Promise<PreviaConvocacao> {
  return async function previa(input) {
    const tipos = tiposCompativeis(input.tipoSanguineo);
    const [{ doadores, recentes, bloqueados, selecao }, hemocentro, template] = await Promise.all([
      selecionarParaConvocacao(deps, { ...input, modo: "TODOS" }),
      deps.hemocentro.nome(input.empresaId),
      deps.templates.convocacao(input.empresaId),
    ]);
    const porTipo = new Map<string, PreviaTipo>(
      tipos.map((t) => [t, { tipoSanguineo: t, aptos: 0, semWhatsapp: 0, bloqueados: 0, emCooldown: 0, elegiveis: 0 }]),
    );
    for (const d of doadores) {
      const item = porTipo.get(d.tipoSanguineo);
      if (!item || d.situacao !== SITUACAO_APTA) continue;
      item.aptos++;
      if (!d.whatsapp) item.semWhatsapp++;
      else if (bloqueados.has(d.registro)) item.bloqueados++;
      else if (recentes.has(d.registro)) item.emCooldown++;
    }
    for (const d of selecao.destinatarios) {
      const item = porTipo.get(d.tipoSanguineo);
      if (item) item.elegiveis++;
    }
    const itens = [...porTipo.values()];
    const soma = (k: "aptos" | "semWhatsapp" | "bloqueados" | "emCooldown" | "elegiveis") => itens.reduce((acc, i) => acc + i[k], 0);
    return {
      tipoSanguineo: input.tipoSanguineo,
      mensagemExemplo: montarMensagem(NOME_EXEMPLO, input.tipoSanguineo, hemocentro, template),
      tiposCompativeis: tipos,
      porTipo: itens,
      total: {
        tipoSanguineo: input.tipoSanguineo,
        aptos: soma("aptos"),
        semWhatsapp: soma("semWhatsapp"),
        bloqueados: soma("bloqueados"),
        emCooldown: soma("emCooldown"),
        elegiveis: soma("elegiveis"),
        limite: selecao.ignorados.LIMITE ?? 0,
      },
    };
  };
}
