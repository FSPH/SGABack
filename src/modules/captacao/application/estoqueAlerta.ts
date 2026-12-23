/**
 * Caso de uso: verificar o estoque sanguíneo e avisar os destinos quando um tipo entra/piora/continua
 * crítico (lembrete) ou normaliza. Escopo global (empresa padrão). O estado só muda depois que TODOS
 * os destinos aceitaram o envio: se algum falhar, a próxima rodada tenta de novo.
 */
import { safeErrorCode } from "../../../platform/http/logRedact.ts";
import { agregarPorTipo, parseSituacao, severidade } from "../domain/estoque.ts";
import type { SituacaoEstoque } from "../domain/estoque.ts";
import { decidirNotificacao, eventoDe } from "../domain/estoqueAlerta.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { montarPainel } from "../domain/estoquePainel.ts";
import type { AlertaEstadoStore, Clock, EstoqueAlertaNotifier, EstoqueReader } from "./estoqueAlertaPorts.ts";

export type VerificarEstoqueDeps = {
  reader: EstoqueReader;
  store: AlertaEstadoStore;
  notifiers: EstoqueAlertaNotifier[];
  clock: Clock;
  nivelMinimo: SituacaoEstoque;
  repetirMs: number;
};

export type VerificacaoResult = { notificados: number; resolvidos: number; erros: number };

const VAZIO: VerificacaoResult = { notificados: 0, resolvidos: 0, erros: 0 };

const chaveEvento = (e: EstoqueCriticoEvent) => `${e.tipoSanguineo}|${e.evento}`;

export function createVerificarEstoque(deps: VerificarEstoqueDeps): () => Promise<VerificacaoResult> {
  /** Destinos que já aceitaram eventos numa rodada que falhou em outro destino (zerado quando a rodada fecha sem falha). */
  const entregues = new Map<EstoqueAlertaNotifier, Set<string>>();
  return async function verificarEstoque() {
    let rows;
    try {
      rows = await deps.reader.ler();
    } catch (err) {
      console.error(`[estoqueAlerta] falha ao ler o estoque: ${safeErrorCode(err)}`);
      return { ...VAZIO, erros: 1 };
    }
    // Leitura vazia = view fora do ar/sem dados: não dá para afirmar que algo normalizou.
    if (rows.length === 0) {
      console.warn("[estoqueAlerta] leitura do estoque sem linhas; rodada ignorada");
      return VAZIO;
    }

    const agora = deps.clock.now();
    const notificar: EstoqueCriticoEvent[] = [];
    const melhorou: Array<{ tipo: string; situacao: SituacaoEstoque; notificadoEm: Date }> = [];
    const resolver: EstoqueCriticoEvent[] = [];
    const itens = agregarPorTipo(rows);
    for (const item of itens) {
      const situacao = parseSituacao(item.situacao);
      const anterior = deps.store.get(item.tipoSanguineo);
      const decisao = decidirNotificacao(situacao, anterior, agora, deps.repetirMs, deps.nivelMinimo);
      if (decisao === "IGNORAR") {
        // Melhorou mas segue crítico (ex.: EMERGENCIA -> CRITICO): guarda a situação nova (sem reavisar), para a próxima piora notificar.
        if (anterior && severidade(situacao) > severidade(parseSituacao(anterior.situacao)) && severidade(situacao) < severidade("DESCONHECIDA"))
          melhorou.push({ tipo: item.tipoSanguineo, situacao, notificadoEm: anterior.notificadoEm });
        continue;
      }
      const evento: EstoqueCriticoEvent = {
        tipoSanguineo: item.tipoSanguineo,
        situacao,
        situacaoAnterior: anterior ? parseSituacao(anterior.situacao) : null,
        quantidade: item.quantidade,
        minimo: item.minimo,
        ideal: item.ideal,
        detectadoEm: agora,
        evento: decisao === "RESOLVIDO" ? "estoque.normalizado" : eventoDe(situacao),
      };
      (decisao === "RESOLVIDO" ? resolver : notificar).push(evento);
    }

    for (const m of melhorou) deps.store.set(m.tipo, { situacao: m.situacao, notificadoEm: m.notificadoEm });

    const eventos = [...notificar, ...resolver];
    if (eventos.length === 0) return VAZIO;

    const painel = montarPainel(itens, agora);
    // Destino que já aceitou estes eventos numa rodada que falhou em outro destino não recebe de novo (evita e-mail/WhatsApp duplicados a cada rodada).
    const resultados = await Promise.allSettled(
      deps.notifiers.map((n) => {
        const aceitos = entregues.get(n);
        const pendentes = aceitos ? eventos.filter((e) => !aceitos.has(chaveEvento(e))) : eventos;
        return pendentes.length === 0 ? Promise.resolve() : n.notificar(pendentes, painel);
      }),
    );
    const falhas = resultados.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (falhas.length > 0) {
      resultados.forEach((r, i) => {
        if (r.status !== "fulfilled") return;
        const n = deps.notifiers[i]!;
        const aceitos = entregues.get(n) ?? new Set<string>();
        for (const e of eventos) aceitos.add(chaveEvento(e));
        entregues.set(n, aceitos);
      });
      for (const f of falhas) console.error(`[estoqueAlerta] falha ao notificar: ${safeErrorCode(f.reason)}`);
      return { ...VAZIO, erros: falhas.length };
    }
    entregues.clear();

    for (const e of notificar) deps.store.set(e.tipoSanguineo, { situacao: e.situacao, notificadoEm: agora });
    for (const e of resolver) deps.store.delete(e.tipoSanguineo);
    return { notificados: notificar.length, resolvidos: resolver.length, erros: 0 };
  };
}
