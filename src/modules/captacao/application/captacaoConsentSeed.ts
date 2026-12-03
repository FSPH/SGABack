/**
 * Seed único do consentimento global (script `npm run captacao:consent-seed`). Usa o MESMO updateConsentConfig
 * do Admin (ifVersion null => só passa com o global VAZIO; senão 409). Antes de gravar, confere que o sha256 do
 * aviso de privacidade é o aprovado pelo jurídico. A referência da aprovação vai para a auditoria (nunca texto).
 *
 * Texto de saúde e perguntas de campanha: se a campanha faz perguntas (metas/situações), o texto de saúde aprovado deve citar as
 * "perguntas da campanha" (cláusula sugerida: HEALTH_CONSENT_CAMPAIGN_CLAUSE). O seed NÃO altera o texto aprovado; devolve
 * `healthCoversCampaignQuestions` (null = sem texto de saúde) e o script avisa quando é false.
 */
import { parseArgs } from "node:util";
import { readFile } from "node:fs/promises";
import { noticeSha256 } from "./captacaoConsent.ts";
import { updateConsentConfig } from "./captacaoConsentGlobal.ts";
import { healthTextCoversCampaignQuestions } from "../domain/captacao.ts";

export class SeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedError";
  }
}

export type SeedArgs = {
  privacyFile: string;
  healthFile?: string;
  guardianFile?: string;
  approvedSha256: string;
  ref?: string;
};

export const SEED_USAGE =
  'Uso: npm run captacao:consent-seed -- --privacy-file X [--health-file Y] [--guardian-file Z] --approved-sha256 <sha256 do aviso de privacidade> [--ref "ticket/data jurídico"]';

export function parseSeedArgs(argv: string[]): SeedArgs {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "privacy-file": { type: "string" },
        "health-file": { type: "string" },
        "guardian-file": { type: "string" },
        "approved-sha256": { type: "string" },
        ref: { type: "string" },
      },
      strict: true,
    }));
  } catch (err) {
    throw new SeedError(`${(err as Error).message}\n${SEED_USAGE}`);
  }
  const sha = values["approved-sha256"]?.trim().toLowerCase();
  if (!values["privacy-file"] || !sha) throw new SeedError(`--privacy-file e --approved-sha256 são obrigatórios\n${SEED_USAGE}`);
  if (!/^[a-f0-9]{64}$/.test(sha)) throw new SeedError("--approved-sha256 deve ter 64 caracteres hexadecimais");
  return {
    privacyFile: values["privacy-file"],
    healthFile: values["health-file"],
    guardianFile: values["guardian-file"],
    approvedSha256: sha,
    ref: values.ref,
  };
}

export type SeedDeps = {
  readText: (path: string) => Promise<string>;
  update: typeof updateConsentConfig;
  now: () => Date;
};

const defaultDeps: SeedDeps = { readText: (p) => readFile(p, "utf8"), update: updateConsentConfig, now: () => new Date() };

/** Lê os arquivos (texto exato, sem trim), confere o sha aprovado e grava G-1. Devolve versão e shas (sem texto). */
export async function seedGlobalConsent(args: SeedArgs, deps: SeedDeps = defaultDeps) {
  const privacy = await deps.readText(args.privacyFile);
  const actualSha = noticeSha256(privacy);
  if (actualSha !== args.approvedSha256) {
    throw new SeedError("O sha256 do aviso de privacidade difere do aprovado; nada foi gravado");
  }
  const health = args.healthFile ? await deps.readText(args.healthFile) : null;
  const guardian = args.guardianFile ? await deps.readText(args.guardianFile) : null;

  const result = await deps.update(
    {
      privacyNotice: privacy,
      healthConsentText: health,
      guardianConsentText: guardian,
      ifVersion: null,
      ...(args.ref ? { approvalRef: args.ref } : {}),
    },
    { userId: null, now: deps.now() },
  );
  return {
    version: result.consentVersion,
    privacySha256: actualSha,
    healthSha256: health == null ? null : noticeSha256(health),
    guardianSha256: guardian == null ? null : noticeSha256(guardian),
    healthCoversCampaignQuestions: health == null ? null : healthTextCoversCampaignQuestions(health),
  };
}
