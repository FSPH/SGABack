/**
 * Caso de uso: convocar doadores por WhatsApp para um tipo sanguíneo com estoque crítico (padrão outbox).
 * O request só valida e grava (convocação + envios PENDING numa transação) e responde 202; quem envia é o convocacaoWorker.
 * Nunca aceita telefone do cliente: o destinatário é resolvido pelo `registro` contra os doadores DA EMPRESA do token.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { agregarPorTipo, parseSituacao } from "../domain/estoque.ts";
import {
  TEMPLATE_CONVOCACAO,
  montarMensagem,
  podeConvocar,
  selecionarDestinatarios,
  type ConvocacaoModo,
  type MotivoIgnorado,
} from "../domain/hemovidaConvocacao.ts";
import { CaptacaoError } from "./captacaoErrors.ts";
import type { Clock, ConvocacaoRepository, DoadoresReader, EstoqueEmpresaReader, HemocentroNomeReader } from "./hemovidaConvocacaoPorts.ts";

const DAY_MS = 86_400_000;

export type ConvocarDeps = {
  estoque: EstoqueEmpresaReader;
  doadores: DoadoresReader;
  hemocentro: HemocentroNomeReader;
  repo: ConvocacaoRepository;
  clock: Clock;
  /** Dias de cooldown por doador. */
  cooldownDias: () => number;
  /** false => 503 (sem Evolution configurada, nada seria enviado). */
  whatsappHabilitado: () => boolean;
  /** DDD que vai na frente da fila (vazio = sem prioridade). */
  dddPrioritario?: () => string | Promise<string>;
  /** HEMOVIDA_DEMO=1 => 409: dados fictícios nunca geram mensagem real. */
  demo: () => boolean;
};

export type ConvocarInput = {
  empresaId: number;
  userId: number | null;
  tipoSanguineo: string;
  modo: ConvocacaoModo;
  registros?: readonly string[];
};

export type ConvocarResult = {
  id: number;
  totalDestinatarios: number;
  ignorados: number;
  ignoradosPorMotivo: Partial<Record<MotivoIgnorado, number>>;
};

export function createConvocar(deps: ConvocarDeps): (input: ConvocarInput) => Promise<ConvocarResult> {
  return async function convocar(input) {
    if (deps.demo()) throw new CaptacaoError(409, "DEMO_MODE", "Modo demonstração: a convocação por WhatsApp está desativada");
    if (!deps.whatsappHabilitado()) throw new CaptacaoError(503, "WHATSAPP_DISABLED", "Envio por WhatsApp não configurado");

    // 1. O tipo precisa estar CRITICO/EMERGENCIA agora (snapshot gravado na convocação).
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

    // 2. Doadores da empresa + cooldown; 3. seleção (regras no domínio).
    const agora = deps.clock.now();
    const [doadores, recentes, hemocentro] = await Promise.all([
      deps.doadores.listar(input.empresaId),
      deps.repo.convocadosDesde(input.empresaId, new Date(agora.getTime() - deps.cooldownDias() * DAY_MS)),
      deps.hemocentro.nome(input.empresaId),
    ]);
    const selecao = selecionarDestinatarios(doadores, {
      tipo: input.tipoSanguineo,
      todos: input.modo === "TODOS",
      registros: input.registros,
      convocadosRecente: recentes,
      dddPrioritario: (await deps.dddPrioritario?.()) ?? "",
    });
    if (selecao.destinatarios.length === 0) {
      throw new CaptacaoError(422, "SEM_DESTINATARIOS", "Nenhum doador elegível para esta convocação", undefined, {
        ignorados: selecao.totalIgnorados,
        ignoradosPorMotivo: selecao.ignorados,
      });
    }

    // 4. Grava em transação (o envio é do worker).
    const { id } = await deps.repo.criarLote(
      {
        empresaOperadoraId: input.empresaId,
        tipoSanguineo: input.tipoSanguineo,
        situacaoEstoque: situacao,
        quantidadeEstoque: Math.trunc(item.quantidade),
        modo: input.modo,
        template: TEMPLATE_CONVOCACAO,
        criadoPorUserId: input.userId,
      },
      selecao.destinatarios.map((d) => ({
        registro: d.registro,
        telefone: d.whatsapp,
        texto: montarMensagem(d.nome, input.tipoSanguineo, hemocentro),
      })),
    );
    return {
      id,
      totalDestinatarios: selecao.destinatarios.length,
      ignorados: selecao.totalIgnorados,
      ignoradosPorMotivo: selecao.ignorados,
    };
  };
}
