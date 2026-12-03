import { describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { SeedError, parseSeedArgs, seedGlobalConsent, type SeedDeps } from "./captacaoConsentSeed.ts";
import { CaptacaoError } from "./captacaoErrors.ts";
import { HEALTH_CONSENT_CAMPAIGN_CLAUSE } from "../domain/captacao.ts";

const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
const PRIVACY = "Aviso de privacidade aprovado pelo juridico. ".repeat(10);
const HEALTH = "Consentimento de dados de saude aprovado.";
const FILES: Record<string, string> = { "p.txt": PRIVACY, "h.txt": HEALTH, "g.txt": "Autorizacao do responsavel legal aprovada." };
const NOW = new Date("2026-11-04T12:00:00Z");

function deps(over: Partial<SeedDeps> = {}) {
  const update = vi.fn(async (..._args: unknown[]) => ({ consentVersion: "G-1" }) as any);
  const d: SeedDeps = {
    readText: async (p) => {
      if (!(p in FILES)) throw new Error("ENOENT");
      return FILES[p];
    },
    update: update as any,
    now: () => NOW,
    ...over,
  };
  return { d, update };
}
const args = (over: Record<string, unknown> = {}) => ({
  privacyFile: "p.txt",
  healthFile: "h.txt",
  guardianFile: "g.txt",
  approvedSha256: sha(PRIVACY),
  ref: "JUR-1 2026-11-04",
  ...over,
});

describe("parseSeedArgs", () => {
  it("lê as opções e normaliza o sha para minúsculas", () => {
    const upper = sha(PRIVACY).toUpperCase();
    expect(
      parseSeedArgs(["--privacy-file", "p", "--health-file", "h", "--guardian-file", "g", "--approved-sha256", upper, "--ref", "JUR-9"]),
    ).toEqual({ privacyFile: "p", healthFile: "h", guardianFile: "g", approvedSha256: sha(PRIVACY), ref: "JUR-9" });
  });

  it("recusa obrigatórios ausentes, sha malformado e opção desconhecida", () => {
    expect(() => parseSeedArgs([])).toThrow(SeedError);
    expect(() => parseSeedArgs(["--privacy-file", "p"])).toThrow(/obrigatórios/);
    expect(() => parseSeedArgs(["--privacy-file", "p", "--approved-sha256", "abc"])).toThrow(/64/);
    expect(() => parseSeedArgs(["--privacy-file", "p", "--approved-sha256", sha("x"), "--foo", "1"])).toThrow(SeedError);
  });
});

describe("seedGlobalConsent", () => {
  it("sha confere: chama updateConsentConfig com ifVersion null, textos exatos, approvalRef e usuário nulo", async () => {
    const { d, update } = deps();
    const out = await seedGlobalConsent(args(), d);
    expect(update).toHaveBeenCalledWith(
      {
        privacyNotice: PRIVACY,
        healthConsentText: HEALTH,
        guardianConsentText: FILES["g.txt"],
        ifVersion: null,
        approvalRef: "JUR-1 2026-11-04",
      },
      { userId: null, now: NOW },
    );
    expect(out).toEqual({
      version: "G-1",
      privacySha256: sha(PRIVACY),
      healthSha256: sha(HEALTH),
      guardianSha256: sha(FILES["g.txt"]),
      healthCoversCampaignQuestions: false, // o texto de teste não cita as perguntas da campanha
    });
    expect(JSON.stringify(out)).not.toContain("Aviso de privacidade");
  });

  it("texto de saúde que cita as perguntas da campanha é reconhecido (sem acento/caixa); a cláusula sugerida passa; o seed não altera o texto", async () => {
    for (const health of [`${HEALTH} ${HEALTH_CONSENT_CAMPAIGN_CLAUSE}`, "Usamos PERGUNTAS DA CAMPANHA só em contagem."]) {
      const { d, update } = deps({ readText: async (p) => (p === "h.txt" ? health : FILES[p]) });
      const out = await seedGlobalConsent(args(), d);
      expect(out.healthCoversCampaignQuestions).toBe(true);
      expect(update.mock.calls[0][0]).toMatchObject({ healthConsentText: health });
    }
    expect(HEALTH_CONSENT_CAMPAIGN_CLAUSE).toMatch(/perguntas da campanha \(ex\.: situação e tipo sanguíneo\).*contagem agregada, sem identificar você/);
  });

  it("health/guardian/ref opcionais: vão como null e sem approvalRef", async () => {
    const { d, update } = deps();
    const out = await seedGlobalConsent(args({ healthFile: undefined, guardianFile: undefined, ref: undefined }), d);
    expect(update.mock.calls[0][0]).toEqual({ privacyNotice: PRIVACY, healthConsentText: null, guardianConsentText: null, ifVersion: null });
    expect(out).toMatchObject({ healthSha256: null, guardianSha256: null, healthCoversCampaignQuestions: null });
  });

  it("sha256 do arquivo de privacidade diverge do aprovado: recusa e NÃO grava (nem lê os demais)", async () => {
    const { d, update } = deps();
    const readText = vi.fn(d.readText);
    await expect(seedGlobalConsent(args({ approvedSha256: sha("outro texto") }), { ...d, readText })).rejects.toThrow(SeedError);
    expect(update).not.toHaveBeenCalled();
    expect(readText).toHaveBeenCalledTimes(1);
  });

  it("um byte a mais (quebra de linha final) já muda o sha e é recusado", async () => {
    const { d, update } = deps({ readText: async () => `${PRIVACY}\n` });
    await expect(seedGlobalConsent(args(), d)).rejects.toThrow(/difere do aprovado/);
    expect(update).not.toHaveBeenCalled();
  });

  it("global já preenchido: o 409 do updateConsentConfig propaga (só semeia quando vazio)", async () => {
    const conflict = new CaptacaoError(409, "CONSENT_CONFIG_CONFLICT", "alterado");
    const { d } = deps({ update: vi.fn().mockRejectedValue(conflict) as any });
    await expect(seedGlobalConsent(args(), d)).rejects.toBe(conflict);
  });

  it("arquivo ilegível: propaga o erro e não grava", async () => {
    const { d, update } = deps();
    await expect(seedGlobalConsent(args({ privacyFile: "nao-existe.txt" }), d)).rejects.toThrow("ENOENT");
    expect(update).not.toHaveBeenCalled();
  });
});
