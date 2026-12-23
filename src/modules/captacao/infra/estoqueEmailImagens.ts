/**
 * Imagens do e-mail de estoque do HEMOSE (assets/email-hemose), embutidas por Content-ID: o e-mail abre completo sem depender de
 * uma URL pública. O HTML guardado no outbox só tem as referências `cid:`; os arquivos são anexados na hora do envio.
 */
import path from "node:path";
import type { MailAttachment } from "../../../platform/mail/mailer.ts";

const ARQUIVOS = {
  "arte-topo@hemose": "arte-topo.jpg",
  "ponto-emergencia@hemose": "ponto-emergencia.png",
  "ponto-critico@hemose": "ponto-critico.png",
  "ponto-alerta@hemose": "ponto-alerta.png",
  "ponto-adequado@hemose": "ponto-adequado.png",
  "ponto-sem-dados@hemose": "ponto-sem-dados.png",
  "coracao@hemose": "coracao.png",
  "astec@hemose": "astec.png",
  "governo@hemose": "governo.jpg",
} as const;

export type ImagemCid = keyof typeof ARQUIVOS;

/** `src` da imagem no HTML. */
export const cid = (id: ImagemCid): string => `cid:${id}`;

/** Anexos das imagens que o HTML realmente usa (HTML sem `cid:` conhecido => nenhum). */
export function anexosDoHtml(html: string): MailAttachment[] {
  return (Object.keys(ARQUIVOS) as ImagemCid[])
    .filter((id) => html.includes(cid(id)))
    .map((id) => ({ filename: ARQUIVOS[id], path: path.join(process.cwd(), "assets", "email-hemose", ARQUIVOS[id]), cid: id }));
}
