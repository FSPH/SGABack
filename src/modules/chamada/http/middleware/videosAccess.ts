/**
 * Guarda do servidor estático `/videos/*` (público: o painel anônimo reproduz o vídeo). Só deixa passar `/videos/<empresaId>/Painel_<id>/<arquivo>`
 * quando o painel existe, pertence À empresa da URL e a empresa está ativa (404 sem distinguir os casos) e a cobrança da empresa libera a superfície `publico` (402), ou o formato legado
 * `/videos/Painel_<id>/<arquivo>` de um painel existente (até a migração dos arquivos). Qualquer outro caminho (pastas soltas, `..`, `%2e`) => 404.
 */
import type { Context, Next } from "hono";
import { publicAccessBlock } from "../../../../platform/billing/billingResponse.ts";
import { parseVideoUrl } from "../../infra/panelVideos.ts";
import { resolveEmpresaOf } from "./publicTenant.ts";

export async function videosAccess(c: Context, next: Next) {
  const parsed = parseVideoUrl(c.req.path);
  if (!parsed) return c.notFound();
  const owner = await resolveEmpresaOf({ kind: "panel", id: parsed.panelId });
  if (owner === null || (parsed.empresaId !== null && parsed.empresaId !== owner)) return c.notFound();
  const blocked = await publicAccessBlock(c, owner);
  if (blocked) return blocked;
  return next();
}
