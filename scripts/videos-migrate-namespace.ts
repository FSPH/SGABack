/**
 * Migra os vídeos legados `videos/Painel_<id>` para `videos/<empresaId>/Painel_<id>` e reescreve `display_settings.media_url`
 * (`/videos/Painel_<id>/x` -> `/videos/<empresaId>/Painel_<id>/x`). Idempotente. Rodar UMA vez após o deploy multi-tenant, no host que
 * monta o volume `videos/` (cwd = raiz do app). `--dry-run` só lista. Uso: `npm run videos:migrate -- --dry-run`.
 */
import dotenv from "dotenv";
import { dbUnscoped } from "../src/platform/db/prisma.ts";
import { migrateLegacyPanelVideos } from "../src/modules/chamada/infra/panelVideos.ts";

dotenv.config();
const dryRun = process.argv.includes("--dry-run");
const prisma = dbUnscoped();

const panels = await prisma.displaySettings.findMany({ select: { id: true, empresaOperadoraId: true, mediaUrl: true } });
const moves = migrateLegacyPanelVideos(panels, undefined, dryRun);
for (const m of moves) console.log(`[videos:migrate] ${dryRun ? "(dry-run) " : ""}${m.from} -> ${m.to}`);

let rewritten = 0;
for (const p of panels) {
  const match = p.mediaUrl ? /^\/videos\/(Painel_\d+\/.+)$/.exec(p.mediaUrl) : null;
  if (!match) continue;
  rewritten++;
  if (!dryRun) {
    await prisma.displaySettings.update({ where: { id: p.id }, data: { mediaUrl: `/videos/${p.empresaOperadoraId}/${match[1]}` } });
  }
}
console.log(`[videos:migrate] ${moves.length} pasta(s), ${rewritten} media_url ${dryRun ? "a reescrever" : "reescrita(s)"}`);
await prisma.$disconnect();
