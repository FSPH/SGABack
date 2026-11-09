/**
 * Textos de e-mail personalizáveis por agenda (Captação). Módulo PURO, compartilhado entre a validação (zod) e a
 * renderização (services/emailTemplates.ts). Sem motor de template: só `{variavel}` em minúsculas, de um conjunto
 * fechado por e-mail. Chaves malformadas (`{`, `{}`, `{{x}}`) e variáveis desconhecidas ficam como texto literal.
 */

/**
 * Variáveis permitidas por e-mail e por campo. `confirmRequest` = pedido (endereço NÃO verificado: sem nome do
 * doador). `{link}` só existe no CORPO (nunca no assunto: o token iria para cabeçalhos/notificações/logs).
 */
export const EMAIL_TEMPLATE_VARS = {
  confirmRequest: { subject: ["agenda", "data_hora", "prazo"], body: ["agenda", "data_hora", "prazo", "link"] },
  confirmed: { subject: ["nome", "agenda", "data_hora"], body: ["nome", "agenda", "data_hora", "link"] },
} as const;

export type EmailTemplateKind = keyof typeof EMAIL_TEMPLATE_VARS;
export type EmailTemplateField = keyof (typeof EMAIL_TEMPLATE_VARS)[EmailTemplateKind];

/** URL literal no texto livre (só `{link}` pode ser URL): http(s)://, www., mailto: e tel:. */
export const LITERAL_URL_RE = /(?:https?:\/\/|www\.|mailto:|tel:)/i;

/** Caracteres bidi / largura zero / word joiner / BOM: invisíveis, usados para disfarçar texto. */
export const HIDDEN_CHARS_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\u2060\ufeff]/;
export const HIDDEN_CHARS_GLOBAL_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\u2060\ufeff]/g;

export type TemplatePart = { kind: "text"; text: string } | { kind: "var"; name: string };

// `{{x}}` (ou qualquer par duplo) é literal; `{nome}` é variável candidata.
const TOKEN_RE = /\{\{[^{}]*\}\}|\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Quebra o texto em trechos literais e variáveis candidatas (nome exato, sensível a maiúsculas). */
export function tokenizeTemplate(template: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let last = 0;
  for (const match of template.matchAll(TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ kind: "text", text: template.slice(last, index) });
    if (match[1] !== undefined) parts.push({ kind: "var", name: match[1] });
    else parts.push({ kind: "text", text: match[0] });
    last = index + match[0].length;
  }
  if (last < template.length) parts.push({ kind: "text", text: template.slice(last) });
  return parts;
}

/** Nomes (únicos, na ordem de aparição) usados no texto que não estão em `allowed`. */
export function unknownVars(template: string, allowed: readonly string[]): string[] {
  const unknown: string[] = [];
  for (const part of tokenizeTemplate(template)) {
    if (part.kind === "var" && !allowed.includes(part.name) && !unknown.includes(part.name)) unknown.push(part.name);
  }
  return unknown;
}

/** Nomes das variáveis (únicas) usadas no texto que estão em `allowed`. */
export function usedVars(template: string, allowed: readonly string[]): string[] {
  const used: string[] = [];
  for (const part of tokenizeTemplate(template)) {
    if (part.kind === "var" && allowed.includes(part.name) && !used.includes(part.name)) used.push(part.name);
  }
  return used;
}

/**
 * Substitui as variáveis em UMA passada: o valor injetado nunca é reinterpretado (um nome "{link}" não vira o link).
 * Variável sem valor em `values` permanece literal.
 */
export function fillTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return tokenizeTemplate(template)
    .map((part) => {
      if (part.kind === "text") return part.text;
      return Object.prototype.hasOwnProperty.call(values, part.name) ? values[part.name] : `{${part.name}}`;
    })
    .join("");
}
