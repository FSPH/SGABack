/**
 * Consentimento GLOBAL da Captação (Admin > Configurações): aviso de privacidade, consentimento de dados de
 * saúde e autorização do responsável, com UMA versão ("G-<n>", gerada pelo servidor) para os três textos.
 * Só global (sem override por agenda), texto fixo (sem placeholders). Começa VAZIO: global vazio tira todas
 * as agendas do ar (fail-closed).
 *
 * Invariantes:
 * - Versões imutáveis (captacao_global_consent_versions; trigger barra UPDATE e DELETE). O ponteiro
 *   (captacao_global_consent_head, linha única) é a versão vigente e o ALVO DE LOCK.
 * - ORDEM DE LOCK (sempre esta, para não haver deadlock): head -> agenda.
 *     PUT global ........ head FOR UPDATE (não trava agendas)
 *     POST agendamento .. head FOR SHARE, depois agenda FOR UPDATE
 *     ativar agenda/publicar questionário .. head FOR SHARE, depois agenda FOR UPDATE
 *   Assim o PUT espera os POSTs em andamento e vice-versa: nenhum agendamento grava uma versão que acabou de
 *   mudar, e nenhuma agenda é ativada contra um global que está sendo esvaziado.
 * - Os textos nunca são normalizados nem aparados ao gravar (o sha256 da prova é do texto exato).
 * - A auditoria (UPDATE_GLOBAL_CONSENT) guarda tipos, versão anterior/nova e sha256 anterior/novo; NUNCA o texto.
 * - Cache em memória (TTL curto) SÓ para os GETs públicos; o POST de agendamento e o admin nunca usam cache.
 */
import { db } from "../../../platform/db/prisma.ts";
import { currentEmpresaId } from "../../../platform/tenant/tenantContext.ts";
import type { Client } from "../infra/CaptacaoAgenda.ts";
import {
  CONSENT_KINDS,
  CaptacaoGlobalConsentModel,
  type ConsentKind,
  type GlobalConsentHead,
  type GlobalConsentVersionRow,
} from "../infra/CaptacaoGlobalConsent.ts";
import { chamada } from "../../chamada/public/index.ts";
import {
  GLOBAL_CONSENT_TEXT_MAX,
  GlobalConsentPutSchema,
  LIMITS,
  agendaAgePolicy,
  allowsMinors,
  consentTextErrors,
  normalizeGlobalConsentText,
  privacyNoticeError,
} from "../domain/captacao.ts";
import { audit } from "./captacaoAudit.ts";
import { invalidateAvailability } from "./captacaoAvailabilityCache.ts";
import { noticeSha256 } from "./captacaoConsent.ts";
import { getCachedGlobalConsent, invalidateGlobalConsentCache, setCachedGlobalConsent } from "./captacaoConsentCache.ts";
import { CaptacaoError, parseOrThrow, prismaCode } from "./captacaoErrors.ts";

/** Texto global de cada tipo, com a prova (id e sha256 gravados na versão). */
export type GlobalConsent = {
  /** "G-<n>" vigente; null = global vazio (nenhuma agenda é oferecida). */
  version: string | null;
  privacyNotice: string | null;
  healthConsentText: string | null;
  guardianConsentText: string | null;
  /** Linha da versão por tipo: o agendamento grava o sha256 DAQUI (não recalcula do texto). */
  proofs: Partial<Record<ConsentKind, { id: number; sha256: string }>>;
  updatedAt: Date | null;
  updatedBy: number | null;
};

export const EMPTY_GLOBAL_CONSENT: GlobalConsent = {
  version: null,
  privacyNotice: null,
  healthConsentText: null,
  guardianConsentText: null,
  proofs: {},
  updatedAt: null,
  updatedBy: null,
};

const TEXT_FIELD = { PRIVACY: "privacyNotice", HEALTH: "healthConsentText", GUARDIAN: "guardianConsentText" } as const;
type TextField = (typeof TEXT_FIELD)[ConsentKind];
type Texts = Record<TextField, string | null>;

/** Monta o consentimento vigente a partir do ponteiro e das linhas da versão. */
export function buildGlobalConsent(head: GlobalConsentHead, rows: GlobalConsentVersionRow[]): GlobalConsent {
  if (!head.currentVersion) return { ...EMPTY_GLOBAL_CONSENT, updatedAt: head.updatedAt, updatedBy: head.updatedBy };
  const consent: GlobalConsent = {
    ...EMPTY_GLOBAL_CONSENT,
    version: head.currentVersion,
    proofs: {},
    updatedAt: head.updatedAt,
    updatedBy: head.updatedBy,
  };
  for (const row of rows) {
    consent[TEXT_FIELD[row.kind]] = row.noticeText;
    consent.proofs[row.kind] = { id: row.id, sha256: row.noticeSha256 };
  }
  return consent;
}

/** Lê o consentimento vigente (sem lock) com o client dado. */
export async function loadGlobalConsent(client: Client = db()): Promise<GlobalConsent> {
  return resolveGlobalConsent(client, await CaptacaoGlobalConsentModel.readHead(client));
}

/** Consentimento da versão apontada por um ponteiro já lido (ex.: o travado com FOR SHARE na transação). */
export async function resolveGlobalConsent(client: Client, head: GlobalConsentHead): Promise<GlobalConsent> {
  if (!head.currentVersion) return buildGlobalConsent(head, []);
  return buildGlobalConsent(head, await CaptacaoGlobalConsentModel.findVersion(client, head.currentVersion));
}

// ─── Cache (somente GETs públicos; ver captacaoConsentCache) ───────────────

/**
 * Consentimento para os GETs públicos (vitrine, agenda, disponibilidade): cache de 30 s por processo.
 * O POST de agendamento sempre confere o banco (freshGlobalConsent e a transação de persistAppointment),
 * então um valor velho aqui nunca grava versão errada.
 */
export async function publicGlobalConsent(): Promise<GlobalConsent> {
  const hit = getCachedGlobalConsent<GlobalConsent>();
  if (hit) return hit;
  const value = await loadGlobalConsent();
  setCachedGlobalConsent(value);
  return value;
}

/** Leitura SEM cache (POST de agendamento, admin). */
export function freshGlobalConsent(): Promise<GlobalConsent> {
  return loadGlobalConsent();
}

// ─── Admin: leitura ─────────────────────────────────────────────────────────

/** Impacto do global nas agendas ACTIVE: quantas dependem de cada texto. */
export type ConsentImpact = { activeAgendas: number; activeWithQuestionnaire: number; activeAcceptingMinors: number };

type ActivePolicy = Awaited<ReturnType<typeof CaptacaoGlobalConsentModel.activeAgendaPolicies>>[number];

function impactOf(agendas: ActivePolicy[]): ConsentImpact {
  return {
    activeAgendas: agendas.length,
    activeWithQuestionnaire: agendas.filter((a) => a.publishedQuestionnaireId != null).length,
    activeAcceptingMinors: agendas.filter((a) => allowsMinors(agendaAgePolicy(a))).length,
  };
}

async function toConfigDto(consent: GlobalConsent, agendas: ActivePolicy[]) {
  const updatedBy =
    consent.updatedBy != null
      ? { id: consent.updatedBy, name: (await chamada.findOperatorName(consent.updatedBy)) ?? `Operador #${consent.updatedBy}` }
      : null;
  return {
    consentVersion: consent.version,
    privacyNotice: consent.privacyNotice,
    healthConsentText: consent.healthConsentText,
    guardianConsentText: consent.guardianConsentText,
    updatedAt: consent.updatedAt,
    updatedBy,
    impact: impactOf(agendas),
    limits: { privacyNoticeMin: LIMITS.privacyNoticeMin, textMax: GLOBAL_CONSENT_TEXT_MAX },
  };
}

/** GET /consent-config. */
export async function getConsentConfig() {
  const [consent, agendas] = await Promise.all([freshGlobalConsent(), CaptacaoGlobalConsentModel.activeAgendaPolicies()]);
  return toConfigDto(consent, agendas);
}

// ─── Admin: escrita ─────────────────────────────────────────────────────────

const CONFLICT = () =>
  new CaptacaoError(409, "CONSENT_CONFIG_CONFLICT", "O consentimento foi alterado por outra pessoa; recarregue e revise", {
    ifVersion: "Versão desatualizada",
  });

const REQUIRED_BY_ACTIVE = (fields: Record<string, string>) =>
  new CaptacaoError(
    422,
    "CONSENT_REQUIRED_BY_ACTIVE_AGENDAS",
    "Há agendas ativas que dependem destes textos; inative-as antes de remover ou encurtar o texto",
    fields,
  );

/** Próxima versão: G-(n+1) a partir da vigente (G-1 se vazio). */
export function nextGlobalVersion(current: string | null): string {
  const n = current ? /^G-(\d+)$/.exec(current) : null;
  return `G-${n ? BigInt(n[1]) + 1n : 1n}`;
}

/** Estado final dos textos vs. agendas ACTIVE: esvaziar/encurtar o que alguma delas exige => erros por campo. */
export function activeAgendaConsentErrors(texts: Texts, agendas: ActivePolicy[]): Record<string, string> {
  if (agendas.length === 0) return {};
  const fields: Record<string, string> = {};
  const privacy = privacyNoticeError("ACTIVE", texts.privacyNotice);
  if (privacy) fields.privacyNotice = privacy;
  for (const a of agendas) {
    Object.assign(
      fields,
      consentTextErrors({
        status: "ACTIVE",
        publishedQuestionnaireId: a.publishedQuestionnaireId,
        healthConsentText: texts.healthConsentText,
        guardianConsentText: texts.guardianConsentText,
        ...agendaAgePolicy(a),
      }),
    );
  }
  return fields;
}

type Actor = { userId: number | null; now: Date };

/**
 * PUT /consent-config. Em UMA transação: head FOR UPDATE (serializa PUTs e espera POSTs em andamento);
 * `ifVersion` divergente => 409; nenhum texto mudou => no-op (200, sem versão nova, sem auditoria); mudou =>
 * valida contra as agendas ACTIVE (422), grava uma linha por tipo não vazio sob a MESMA versão G-(n+1), move o
 * ponteiro e audita (inclui `approvalRef`, se enviada). O cache público e a disponibilidade em cache caem depois do commit.
 */
export async function updateConsentConfig(body: unknown, actor: Actor) {
  const input = parseOrThrow(GlobalConsentPutSchema, body);
  const approvalRef = input.approvalRef?.trim() || null;
  const next: Texts = {
    privacyNotice: normalizeGlobalConsentText(input.privacyNotice),
    healthConsentText: normalizeGlobalConsentText(input.healthConsentText),
    guardianConsentText: normalizeGlobalConsentText(input.guardianConsentText),
  };

  const outcome = await db().$transaction(async (tx) => {
    await CaptacaoGlobalConsentModel.ensureHead(tx);
    const head = await CaptacaoGlobalConsentModel.lockExclusive(tx);
    if ((head.currentVersion ?? null) !== input.ifVersion) throw CONFLICT();
    const current = await resolveGlobalConsent(tx, head);
    const agendas = await CaptacaoGlobalConsentModel.activeAgendaPolicies(tx);

    const changed = CONSENT_KINDS.filter((kind) => next[TEXT_FIELD[kind]] !== current[TEXT_FIELD[kind]]);
    if (changed.length === 0) return { changed: false as const, consent: current, agendas };

    const errors = activeAgendaConsentErrors(next, agendas);
    if (Object.keys(errors).length) throw REQUIRED_BY_ACTIVE(errors);

    const version = nextGlobalVersion(head.currentVersion);
    const rows = CONSENT_KINDS.flatMap((kind) => {
      const text = next[TEXT_FIELD[kind]];
      return text == null ? [] : [{ kind, noticeText: text, noticeSha256: noticeSha256(text) }];
    });
    await CaptacaoGlobalConsentModel.createVersion(tx, version, rows, actor.userId);
    await CaptacaoGlobalConsentModel.moveHead(tx, version, actor.userId, actor.now);

    const shaOf = (kind: ConsentKind, source: "from" | "to") =>
      source === "from" ? (current.proofs[kind]?.sha256 ?? null) : (rows.find((r) => r.kind === kind)?.noticeSha256 ?? null);
    await audit(
      "UPDATE_GLOBAL_CONSENT",
      actor.userId,
      actor.now,
      [
        {
          details: {
            kinds: changed,
            fromVersion: head.currentVersion,
            toVersion: version,
            ...(approvalRef ? { approvalRef } : {}),
            changes: changed.map((kind) => ({ kind, fromSha256: shaOf(kind, "from"), toSha256: shaOf(kind, "to") })),
          },
        },
      ],
      tx,
    );
    const consent = await resolveGlobalConsent(tx, { currentVersion: version, updatedAt: actor.now, updatedBy: actor.userId });
    return { changed: true as const, consent, agendas };
  }).catch((err: unknown) => {
    // Dois PUTs com a mesma ifVersion só passam em série (head FOR UPDATE); P2002 indica ponteiro adulterado.
    if (prismaCode(err) === "P2002") throw CONFLICT();
    throw err;
  });

  if (outcome.changed) {
    invalidateGlobalConsentCache(currentEmpresaId());
    invalidateAvailability(); // a oferta pública de todas as agendas depende do global (limpa tudo: invalidação a mais é só custo)
  }
  return toConfigDto(outcome.consent, outcome.agendas);
}
