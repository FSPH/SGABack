/**
 * Imagens do e-mail de estoque do HEMOSE: ficam no FRONT (SGAFront, public/assets/email-hemose) e o HTML aponta para elas pela
 * origem pública do site. Não vão embutidas por `cid:` porque há servidor SMTP que refaz a mensagem e as entrega como anexos soltos.
 * A pasta fica em /assets porque é o caminho de estáticos que o proxy externo libera.
 * Clientes como o Gmail guardam cópia por URL: arte nova => nome de arquivo novo.
 */
import { escapeHtml } from "./emailTemplates.ts";

export type ImagemEmail =
  | "arte-topo.jpg"
  | "astec.png"
  | "coracao.png"
  | "governo.jpg"
  | "ponto-emergencia.png"
  | "ponto-critico.png"
  | "ponto-alerta.png"
  | "ponto-adequado.png"
  | "ponto-sem-dados.png";

type Tamanho = { largura: number; altura: number; estilo: string };
/** `<img>` pronta para o HTML; `alt` vazio = decorativa. */
export type RenderImagem = (arquivo: ImagemEmail, alt: string, tamanho: Tamanho) => string;

/** Sem origem pública configurada não há de onde o destinatário baixar: o e-mail sai sem imagens (nunca com imagem quebrada). */
export function imagensDe(origemPublica: string | null): RenderImagem {
  if (!origemPublica) return () => "";
  return (arquivo, alt, { largura, altura, estilo }) =>
    `<img src="${escapeHtml(`${origemPublica}/assets/email-hemose/${arquivo}`)}" alt="${escapeHtml(alt)}" width="${largura}" height="${altura}" style="border:0;${estilo}">`;
}
