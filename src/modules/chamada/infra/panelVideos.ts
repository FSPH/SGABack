/**
 * Vídeos locais dos painéis, com NAMESPACE POR EMPRESA: `videos/<empresaId>/Painel_<painelId>/<arquivo>` (URL pública
 * `/videos/<empresaId>/Painel_<painelId>/<arquivo>`). O formato legado `videos/Painel_<painelId>/<arquivo>` (anterior ao multi-tenant) segue
 * legível até a migração dos arquivos (scripts/videos-migrate-namespace.ts) mover cada pasta para a empresa dona do painel.
 *
 * Tudo aqui é por CONSTRUÇÃO de caminho a partir de ids numéricos + nome de arquivo restrito (nunca concatena a URL crua): sem path traversal.
 */
import fs from "fs";
import path from "path";

/** Nome de arquivo aceito: o upload sanitiza para [a-zA-Z0-9.-_]; não pode começar por "." (bloqueia "." e ".."). */
const FILE_NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
export const VIDEO_FILE_RE = /\.(mp4|webm|ogg|mov)$/i;
const VIDEO_URL_RE = /^\/videos\/(?:(\d{1,9})\/)?Painel_(\d{1,9})\/([^/]+)$/;
const PANEL_FOLDER_RE = /^Painel_(\d+)$/;

export interface ParsedVideoUrl {
  /** null = formato legado (sem empresa na URL). */
  readonly empresaId: number | null;
  readonly panelId: number;
  readonly file: string;
}

/** `/videos/[<empresaId>/]Painel_<id>/<arquivo>` estrito (ids numéricos, arquivo sem `..`, `%`, barras); caso contrário null. */
export function parseVideoUrl(url: unknown): ParsedVideoUrl | null {
  if (typeof url !== "string") return null;
  const m = VIDEO_URL_RE.exec(url);
  if (!m || !FILE_NAME_RE.test(m[3])) return null;
  const empresaId = m[1] === undefined ? null : Number(m[1]);
  const panelId = Number(m[2]);
  if (panelId <= 0 || (empresaId !== null && empresaId <= 0)) return null;
  return { empresaId, panelId, file: m[3] };
}

export const videosRoot = (): string => path.join(process.cwd(), "videos");

const folder = (panelId: number) => `Painel_${panelId}`;
export const panelVideoUrl = (empresaId: number, panelId: number, file: string): string => `/videos/${empresaId}/${folder(panelId)}/${file}`;
export const panelVideoDir = (empresaId: number, panelId: number, root = videosRoot()): string => path.join(root, String(empresaId), folder(panelId));
const legacyPanelVideoDir = (panelId: number, root: string): string => path.join(root, folder(panelId));

/** Caminho absoluto do arquivo (namespaced ou legado), garantidamente dentro de `root`. */
export function videoFilePath(v: ParsedVideoUrl, root = videosRoot()): string | null {
  const dir = v.empresaId === null ? legacyPanelVideoDir(v.panelId, root) : panelVideoDir(v.empresaId, v.panelId, root);
  const abs = path.join(dir, v.file);
  return abs.startsWith(root + path.sep) ? abs : null;
}

function videosIn(dir: string): string[] {
  try {
    if (!fs.statSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir).filter((f) => VIDEO_FILE_RE.test(f) && FILE_NAME_RE.test(f));
  } catch {
    return [];
  }
}

/**
 * Vídeos dos painéis informados (os da empresa): pasta namespaced e, enquanto não migrada, a legada. Só lê pastas de painéis da lista
 * (nunca varre `videos/`, então não enxerga pastas de outras empresas).
 */
export function listPanelVideos(empresaId: number, panelIds: readonly number[], root = videosRoot()): { url: string; name: string }[] {
  const out: { url: string; name: string }[] = [];
  for (const panelId of panelIds) {
    for (const file of videosIn(panelVideoDir(empresaId, panelId, root))) {
      out.push({ url: panelVideoUrl(empresaId, panelId, file), name: `${folder(panelId)} - ${file}` });
    }
    for (const file of videosIn(legacyPanelVideoDir(panelId, root))) {
      out.push({ url: `/videos/${folder(panelId)}/${file}`, name: `${folder(panelId)} - ${file}` });
    }
  }
  return out;
}

export interface VideoMove {
  readonly panelId: number;
  readonly empresaId: number;
  readonly from: string;
  readonly to: string;
}

/**
 * Migra as pastas legadas `videos/Painel_<id>` para `videos/<empresaId>/Painel_<id>` (empresa dona do painel). Idempotente: pasta já movida
 * ou painel inexistente é ignorado; destino existente NÃO é sobrescrito (arquivo a arquivo, sem substituir). `dryRun` só calcula.
 */
export function migrateLegacyPanelVideos(
  panels: ReadonlyArray<{ id: number; empresaOperadoraId: number }>,
  root = videosRoot(),
  dryRun = false,
): VideoMove[] {
  const moves: VideoMove[] = [];
  if (!fs.existsSync(root)) return moves;
  const owner = new Map(panels.map((p) => [p.id, p.empresaOperadoraId]));
  for (const entry of fs.readdirSync(root)) {
    const m = PANEL_FOLDER_RE.exec(entry);
    const from = path.join(root, entry);
    if (!m || !fs.statSync(from).isDirectory()) continue;
    const panelId = Number(m[1]);
    const empresaId = owner.get(panelId);
    if (empresaId === undefined) continue; // painel inexistente: fica para revisão manual
    const to = panelVideoDir(empresaId, panelId, root);
    moves.push({ panelId, empresaId, from, to });
    if (dryRun) continue;
    fs.mkdirSync(to, { recursive: true });
    for (const file of fs.readdirSync(from)) {
      const target = path.join(to, file);
      if (!fs.existsSync(target)) fs.renameSync(path.join(from, file), target);
    }
    if (fs.readdirSync(from).length === 0) fs.rmdirSync(from);
  }
  return moves;
}
