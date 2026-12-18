/**
 * Render do aviso interno de estoque crítico por WhatsApp (texto puro). Funções puras.
 * Os valores entram como texto; não há HTML nem assunto. Vários tipos no mesmo lote = UMA mensagem (corpo repetido por tipo).
 */
import { fillNotificacaoTemplate } from "../domain/notificacaoInterna.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";
import { SEPARADOR, comSaudacao, ordenarEventos, valuesOf } from "./notificacaoInternaTemplate.ts";

const FOOTER = "Aviso interno automático do SGA.";

/** Limite do WhatsApp é 4096; sobra margem para a saudação e o rodapé. */
const MAX_TEXT = 4000;

export type WhatsappTemplate = { body: string };

/** Mensagem final: saudação (se há nome), corpo(s) e rodapé; corta o corpo se passar do limite do WhatsApp. */
function compose(text: string, nome: string | null | undefined): string {
  const tail = `\n\n--\n${FOOTER}`;
  const main = comSaudacao(text, nome);
  return (main.length + tail.length > MAX_TEXT ? `${main.slice(0, MAX_TEXT - tail.length - 1)}…` : main) + tail;
}

/**
 * UMA mensagem para um ou mais tipos sanguíneos: o corpo do modelo é repetido por tipo (mais grave primeiro), separado por uma linha.
 * Com `nome`, abre UMA vez com "Olá, <nome>!".
 */
export function renderWhatsapp(template: WhatsappTemplate, events: EstoqueCriticoEvent[], timeZone: string, nome?: string | null): string {
  if (events.length === 0) throw new Error("renderWhatsapp sem eventos");
  const corpo = ordenarEventos(events).map((e) => fillNotificacaoTemplate(template.body, valuesOf(e, timeZone))).join(SEPARADOR);
  return compose(corpo, nome);
}
