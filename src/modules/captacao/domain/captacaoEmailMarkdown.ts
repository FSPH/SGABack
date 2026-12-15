/**
 * Formatação do texto livre dos e-mails da Captação (DDSGA-48/49): Markdown MÍNIMO e SEGURO, módulo puro (sem I/O).
 * Só **negrito**, *itálico* e listas ("- item"). Links NÃO existem aqui: o único link do e-mail é a variável {link}
 * (ver captacaoEmailTemplate.ts, que recusa URL literal). O admin nunca escreve HTML: tudo é escapado ANTES de virar tag.
 */

const BOLD_RE = /\*\*(?=\S)(.+?)(?<=\S)\*\*/g;
const ITALIC_RE = /(?<![*\w])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![*\w])/g;
const ITEM_RE = /^- +(\S.*)$/;

/** Marcadores privados (Unicode de uso privado) que protegem as variáveis durante a formatação. */
export const VAR_OPEN = "";
export const VAR_CLOSE = "";
const PRIVATE_RE = /[]/g;

/** Remove do texto do admin os marcadores privados (ele não pode forjar um espaço reservado de variável). */
export const stripPrivateMarkers = (value: string): string => value.replace(PRIVATE_RE, "");

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (value: string) => value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);

const inline = (escaped: string) => escaped.replace(BOLD_RE, "<strong>$1</strong>").replace(ITALIC_RE, "<em>$1</em>");

type Block = { kind: "p"; lines: string[] } | { kind: "ul"; items: string[] };

function blocks(text: string): Block[] {
  const out: Block[] = [];
  let current: Block | null = null;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const item = ITEM_RE.exec(line);
    if (item) {
      if (current?.kind === "ul") current.items.push(item[1]);
      else out.push((current = { kind: "ul", items: [item[1]] }));
    } else if (line.trim() === "") {
      current = null; // linha em branco separa parágrafos
    } else if (current?.kind === "p") {
      current.lines.push(line);
    } else {
      out.push((current = { kind: "p", lines: [line] }));
    }
  }
  return out;
}

/**
 * HTML do texto (já com variáveis protegidas por VAR_OPEN/VAR_CLOSE): escapa TUDO e só então aplica negrito/itálico/lista.
 * Parágrafos em <p>, quebra simples em <br>, lista em <ul>. Resultado embrulhado em <div> (bloco próprio do layout).
 */
export function markdownToHtml(text: string): string {
  const body = blocks(text)
    .map((b) =>
      b.kind === "ul"
        ? `<ul>${b.items.map((i) => `<li>${inline(escape(i))}</li>`).join("")}</ul>`
        : `<p>${b.lines.map((l) => inline(escape(l))).join("<br>")}</p>`,
    )
    .join("");
  return `<div>${body}</div>`;
}

/** Versão texto puro: tira os marcadores de negrito/itálico e mantém "- item" legível. */
export function markdownToText(text: string): string {
  return text.replace(BOLD_RE, "$1").replace(ITALIC_RE, "$1");
}
