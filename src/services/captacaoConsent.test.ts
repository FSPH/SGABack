import { describe, it, expect, vi } from "vitest";
import { createHash } from "crypto";
import { createPrismaMock } from "../test/prismaMock.ts";

vi.mock("../lib/prisma.ts", () => ({ db: () => createPrismaMock() }));

const {
  bumpConsentVersion,
  consentTextsChanged,
  nextFreeConsentVersion,
  noticeSha256,
  recordConsentBundle,
  recordConsentVersion,
  resolveConsentVersion,
} = await import("./captacaoConsent.ts");
const { CaptacaoError } = await import("./captacaoErrors.ts");

const NOW = new Date("2026-11-02T12:00:00.000Z");
const NOTICE = "Aviso de privacidade v1";

describe("versão do consentimento", () => {
  it("noticeSha256: sha256 hex do texto UTF-8 (mesmo valor do backfill SQL)", () => {
    expect(noticeSha256("Ação")).toBe(createHash("sha256").update(Buffer.from("Ação", "utf8")).digest("hex"));
    expect(noticeSha256(NOTICE)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("bump: +1 no sufixo numérico (zeros preservados); sem número ganha -2; até 40 caracteres", () => {
    expect(bumpConsentVersion("v1")).toBe("v2");
    expect(bumpConsentVersion("v9")).toBe("v10");
    expect(bumpConsentVersion("2026-01")).toBe("2026-02");
    expect(bumpConsentVersion("v009")).toBe("v010");
    expect(bumpConsentVersion("inicial")).toBe("inicial-2");
    expect(bumpConsentVersion("x".repeat(40))).toHaveLength(40);
  });

  it("nextFree: pula versões já gravadas (imutáveis)", () => {
    expect(nextFreeConsentVersion("v1", ["v1"])).toBe("v2");
    expect(nextFreeConsentVersion("v1", ["v1", "v2", "v3"])).toBe("v4");
  });
});

describe("recordConsentVersion", () => {
  it("sem aviso: nada a gravar", async () => {
    const tx = createPrismaMock();
    await recordConsentVersion(tx, 1, "v1", "  ", NOW);
    expect(tx.captacaoConsentVersion.findUnique).not.toHaveBeenCalled();
    expect(tx.captacaoConsentVersion.create).not.toHaveBeenCalled();
  });

  it("versão nova: grava texto + sha256; existente com o mesmo texto: no-op; com outro texto: 409", async () => {
    const tx = createPrismaMock();
    tx.captacaoConsentVersion.findUnique.mockResolvedValueOnce(null);
    await recordConsentVersion(tx, 1, "v1", NOTICE, NOW);
    expect(tx.captacaoConsentVersion.findUnique.mock.calls[0][0].where).toEqual({ agendaId_kind_version: { agendaId: 1, kind: "PRIVACY", version: "v1" } });
    expect(tx.captacaoConsentVersion.create.mock.calls[0][0].data).toEqual({
      agendaId: 1,
      kind: "PRIVACY",
      version: "v1",
      noticeText: NOTICE,
      noticeSha256: noticeSha256(NOTICE),
      createdAt: NOW,
    });

    tx.captacaoConsentVersion.findUnique.mockResolvedValueOnce({ version: "v1", noticeSha256: noticeSha256(NOTICE) });
    await recordConsentVersion(tx, 1, "v1", NOTICE, NOW);
    expect(tx.captacaoConsentVersion.create).toHaveBeenCalledTimes(1);

    tx.captacaoConsentVersion.findUnique.mockResolvedValueOnce({ version: "v1", noticeSha256: noticeSha256("outro") });
    const err = await recordConsentVersion(tx, 1, "v1", NOTICE, NOW).catch((e) => e);
    expect(err).toBeInstanceOf(CaptacaoError);
    expect(err).toMatchObject({ status: 409, code: "CONSENT_VERSION_TAKEN", fields: { consentVersion: expect.any(String) } });
  });
});

describe("resolveConsentVersion", () => {
  const current = { consentVersion: "v1", privacyNotice: NOTICE };

  it("texto igual ou ausente no patch: mantém a versão pedida/atual", async () => {
    const tx = createPrismaMock();
    expect(await resolveConsentVersion(tx, 1, current, {})).toBe("v1");
    expect(await resolveConsentVersion(tx, 1, current, { privacyNotice: NOTICE })).toBe("v1");
    expect(await resolveConsentVersion(tx, 1, current, { consentVersion: "v7" })).toBe("v7");
    expect(tx.captacaoConsentVersion.findMany).not.toHaveBeenCalled();
  });

  it("texto mudou sem trocar a versão: sobe para a próxima livre; com versão nova explícita: respeita", async () => {
    const tx = createPrismaMock();
    tx.captacaoConsentVersion.findMany.mockResolvedValue([{ version: "v1" }, { version: "v2" }]);
    expect(await resolveConsentVersion(tx, 1, current, { privacyNotice: "novo texto" })).toBe("v3");
    expect(await resolveConsentVersion(tx, 1, current, { privacyNotice: "novo texto", consentVersion: "v1" })).toBe("v3");
    expect(await resolveConsentVersion(tx, 1, current, { privacyNotice: "novo texto", consentVersion: "2027" })).toBe("2027");
    expect(await resolveConsentVersion(tx, 1, { consentVersion: "v1", privacyNotice: null }, { privacyNotice: "primeiro" })).toBe("v3");
  });
});

describe("pacote de consentimento (aviso + saúde + responsável sob a mesma versão)", () => {
  it("recordConsentBundle grava cada texto presente com o seu kind; vazio não entra", async () => {
    const tx = createPrismaMock();
    tx.captacaoConsentVersion.findUnique.mockResolvedValue(null);
    await recordConsentBundle(tx, 1, "v3", { privacyNotice: NOTICE, healthConsentText: "Saúde", guardianConsentText: "  " }, NOW);
    const created = tx.captacaoConsentVersion.create.mock.calls.map((c: any) => [c[0].data.kind, c[0].data.version, c[0].data.noticeText]);
    expect(created).toEqual([
      ["PRIVACY", "v3", NOTICE],
      ["HEALTH", "v3", "Saúde"],
    ]);
    expect(tx.captacaoConsentVersion.findUnique.mock.calls[1][0].where).toEqual({
      agendaId_kind_version: { agendaId: 1, kind: "HEALTH", version: "v3" },
    });
  });

  it("consentTextsChanged: qualquer um dos três textos; ausente no patch não conta", () => {
    const current = { privacyNotice: NOTICE, healthConsentText: "Saúde", guardianConsentText: null };
    expect(consentTextsChanged(current, {})).toBe(false);
    expect(consentTextsChanged(current, { privacyNotice: NOTICE, healthConsentText: "Saúde" })).toBe(false);
    expect(consentTextsChanged(current, { healthConsentText: "Saúde 2" })).toBe(true);
    expect(consentTextsChanged(current, { guardianConsentText: "Responsável" })).toBe(true);
  });

  it("resolveConsentVersion: mudar só o texto de saúde também sobe a versão", async () => {
    const tx = createPrismaMock();
    tx.captacaoConsentVersion.findMany.mockResolvedValue([{ version: "v1" }]);
    const current = { consentVersion: "v1", privacyNotice: NOTICE, healthConsentText: "Saúde" };
    expect(await resolveConsentVersion(tx, 1, current, { healthConsentText: "Saúde nova" })).toBe("v2");
    expect(await resolveConsentVersion(tx, 1, current, { guardianConsentText: null })).toBe("v1");
  });
});
