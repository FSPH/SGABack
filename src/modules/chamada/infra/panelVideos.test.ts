import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { listPanelVideos, migrateLegacyPanelVideos, panelVideoDir, panelVideoUrl, parseVideoUrl, videoFilePath } from "./panelVideos.ts";

let root: string;
const touch = (...parts: string[]) => {
  const f = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "x");
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sga-videos-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("parseVideoUrl", () => {
  it("aceita o formato com empresa e o legado", () => {
    expect(parseVideoUrl("/videos/3/Painel_7/1_a.mp4")).toEqual({ empresaId: 3, panelId: 7, file: "1_a.mp4" });
    expect(parseVideoUrl("/videos/Painel_7/a.webm")).toEqual({ empresaId: null, panelId: 7, file: "a.webm" });
  });

  it.each([
    "/videos/3/Painel_7/../../etc/passwd",
    "/videos/3/Painel_7/..",
    "/videos/3/Painel_7/.env",
    "/videos/3/Painel_7/%2e%2e",
    "/videos/3/Painel_7/a/b.mp4",
    "/videos/../Painel_7/a.mp4",
    "/videos/0/Painel_7/a.mp4",
    "/videos/3/Painel_0/a.mp4",
    "/videos/3/Painel_x/a.mp4",
    "/videos/3/Outro_7/a.mp4",
    "/videos/a.mp4",
    "/outra/3/Painel_7/a.mp4",
    "",
    null,
    42,
  ])("recusa %s", (u) => {
    expect(parseVideoUrl(u)).toBeNull();
  });
});

describe("caminhos e listagem", () => {
  it("monta URL e diretório por empresa", () => {
    expect(panelVideoUrl(2, 5, "a.mp4")).toBe("/videos/2/Painel_5/a.mp4");
    expect(panelVideoDir(2, 5, root)).toBe(path.join(root, "2", "Painel_5"));
  });

  it("videoFilePath fica dentro do root", () => {
    expect(videoFilePath({ empresaId: 2, panelId: 5, file: "a.mp4" }, root)).toBe(path.join(root, "2", "Painel_5", "a.mp4"));
    expect(videoFilePath({ empresaId: null, panelId: 5, file: "a.mp4" }, root)).toBe(path.join(root, "Painel_5", "a.mp4"));
  });

  it("lista só painéis da empresa (namespaced + legado), ignorando outras empresas e arquivos não-vídeo", () => {
    touch("1", "Painel_1", "a.mp4");
    touch("1", "Painel_1", "notas.txt");
    touch("Painel_1", "legado.webm");
    touch("2", "Painel_2", "b.mp4"); // outra empresa
    touch("Painel_2", "c.mp4"); // painel de outra empresa (legado)
    touch("solto.mp4");
    const list = listPanelVideos(1, [1], root);
    expect(list).toEqual([
      { url: "/videos/1/Painel_1/a.mp4", name: "Painel_1 - a.mp4" },
      { url: "/videos/Painel_1/legado.webm", name: "Painel_1 - legado.webm" },
    ]);
  });

  it("sem pasta: lista vazia", () => {
    expect(listPanelVideos(1, [1, 2], path.join(root, "nao-existe"))).toEqual([]);
  });
});

describe("migrateLegacyPanelVideos", () => {
  const panels = [{ id: 1, empresaOperadoraId: 1 }, { id: 2, empresaOperadoraId: 9 }];

  it("move cada pasta legada para a empresa dona, é idempotente e não sobrescreve", () => {
    touch("Painel_1", "a.mp4");
    touch("Painel_2", "b.mp4");
    touch("Painel_3", "orfao.mp4"); // painel inexistente: fica
    touch("1", "Painel_1", "a.mp4"); // destino já existente
    fs.writeFileSync(path.join(root, "1", "Painel_1", "a.mp4"), "NOVO");

    const moves = migrateLegacyPanelVideos(panels, root);
    expect(moves.map((m) => [m.panelId, m.empresaId])).toEqual([[1, 1], [2, 9]]);
    expect(fs.readFileSync(path.join(root, "1", "Painel_1", "a.mp4"), "utf8")).toBe("NOVO");
    expect(fs.existsSync(path.join(root, "9", "Painel_2", "b.mp4"))).toBe(true);
    expect(fs.existsSync(path.join(root, "Painel_2"))).toBe(false);
    expect(fs.existsSync(path.join(root, "Painel_3", "orfao.mp4"))).toBe(true);
    expect(fs.existsSync(path.join(root, "Painel_1", "a.mp4"))).toBe(true); // conflito: preservado na origem

    expect(migrateLegacyPanelVideos(panels, root).map((m) => m.panelId)).toEqual([1]); // 2a rodada: só o conflito restante
  });

  it("dry-run não move nada; sem pasta não falha", () => {
    touch("Painel_2", "b.mp4");
    expect(migrateLegacyPanelVideos(panels, root, true)).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "Painel_2", "b.mp4"))).toBe(true);
    expect(migrateLegacyPanelVideos(panels, path.join(root, "nada"))).toEqual([]);
  });
});
