import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPrismaMock, setGlobalConsent } from "../../../test/prismaMock.ts";
import { GUARDIAN_CONSENT_TEXT, HEALTH_CONSENT_TEXT, NOW, PRIVACY_NOTICE, sha256Hex } from "../../../test/captacaoFixtures.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));

const {
  activeAgendaConsentErrors,
  buildGlobalConsent,
  getConsentConfig,
  nextGlobalVersion,
  publicGlobalConsent,
  updateConsentConfig,
} = await import("./captacaoConsentGlobal.ts");
const { GLOBAL_CONSENT_CACHE_TTL_MS, getCachedGlobalConsent, invalidateGlobalConsentCache, setGlobalConsentCacheClock } = await import("./captacaoConsentCache.ts");
const { setCachedAvailability, availabilityCacheSize } = await import("./captacaoAvailabilityCache.ts");

const ACTOR = { userId: 42, now: NOW };
const FULL = { privacyNotice: PRIVACY_NOTICE, healthConsentText: HEALTH_CONSENT_TEXT, guardianConsentText: GUARDIAN_CONSENT_TEXT };
const put = (over: Record<string, unknown> = {}) => updateConsentConfig({ ...FULL, ifVersion: "G-1", ...over }, ACTOR);
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code ?? e.message);
const auditData = () => prismaMock.captacaoAuditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);
const createdRows = () => prismaMock.captacaoGlobalConsentVersion.createMany.mock.calls.flatMap((c: any) => c[0].data);

const activeAgenda = (over: Record<string, unknown> = {}) => ({ id: 1, publishedQuestionnaireId: null, minAge: null, acceptsMinors: false, ...over });

beforeEach(() => {
  prismaMock = createPrismaMock();
  setGlobalConsentCacheClock(null);
  prismaMock.captacaoAgenda.findMany.mockResolvedValue([]);
});

describe("nextGlobalVersion", () => {
  it("G-1 quando vazio; G-(n+1) a partir da vigente; versão fora do padrão recomeça em G-1", () => {
    expect(nextGlobalVersion(null)).toBe("G-1");
    expect(nextGlobalVersion("G-1")).toBe("G-2");
    expect(nextGlobalVersion("G-99")).toBe("G-100");
    expect(nextGlobalVersion("v7")).toBe("G-1");
  });
});

describe("GET (getConsentConfig)", () => {
  it("devolve versão, textos, quem/quando e o impacto nas agendas ACTIVE", async () => {
    prismaMock.operatorDirectory.findUnique.mockResolvedValue({ name: "Ana Admin" });
    prismaMock.captacaoAgenda.findMany.mockResolvedValue([
      activeAgenda({ id: 1 }),
      activeAgenda({ id: 2, publishedQuestionnaireId: 10 }),
      activeAgenda({ id: 3, minAge: 16 }),
      activeAgenda({ id: 4, acceptsMinors: true }),
    ]);
    const dto = await getConsentConfig();
    expect(dto).toEqual({
      consentVersion: "G-1",
      privacyNotice: PRIVACY_NOTICE,
      healthConsentText: HEALTH_CONSENT_TEXT,
      guardianConsentText: GUARDIAN_CONSENT_TEXT,
      updatedAt: NOW,
      updatedBy: { id: 7, name: "Ana Admin" },
      impact: { activeAgendas: 4, activeWithQuestionnaire: 1, activeAcceptingMinors: 2 },
      limits: { privacyNoticeMin: 200, textMax: 20000 },
    });
    expect(prismaMock.captacaoAgenda.findMany.mock.calls[0][0].where).toEqual({ status: "ACTIVE" });
  });

  it("global vazio: versão e textos nulos, sem updatedBy; operador desconhecido vira Operador #id", async () => {
    setGlobalConsent(prismaMock, null);
    expect(await getConsentConfig()).toMatchObject({ consentVersion: null, privacyNotice: null, updatedBy: null });
    setGlobalConsent(prismaMock, { PRIVACY: PRIVACY_NOTICE });
    expect((await getConsentConfig()).updatedBy).toEqual({ id: 7, name: "Operador #7" });
  });

  it("nunca usa o cache público (lê o banco a cada chamada)", async () => {
    await getConsentConfig();
    await getConsentConfig();
    expect(prismaMock.captacaoGlobalConsentVersion.findMany).toHaveBeenCalledTimes(2);
  });
});

describe("PUT (updateConsentConfig)", () => {
  it("sem mudança em nenhum texto: no-op 200, sem versão nova, sem auditoria, sem invalidar cache", async () => {
    await publicGlobalConsent();
    const dto = await put();
    expect(dto.consentVersion).toBe("G-1");
    expect(prismaMock.captacaoGlobalConsentVersion.createMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoGlobalConsentHead.update).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAuditLog.createMany).not.toHaveBeenCalled();
    expect(getCachedGlobalConsent()).toBeDefined();
  });

  it("vazio e só espaços contam como null: global já sem HEALTH continua no-op", async () => {
    setGlobalConsent(prismaMock, { PRIVACY: PRIVACY_NOTICE });
    expect(await code(put({ healthConsentText: "  \n", guardianConsentText: null }))).toBe("ok");
    expect(prismaMock.captacaoGlobalConsentVersion.createMany).not.toHaveBeenCalled();
  });

  it("mudou: UMA versão G-(n+1) para todos os tipos não vazios, ponteiro movido, texto EXATO (sem trim) e sha da coluna", async () => {
    const privacy = `  ${PRIVACY_NOTICE} (revisado)\n`;
    const dto = await put({ privacyNotice: privacy, guardianConsentText: null });
    expect(dto).toMatchObject({ consentVersion: "G-2", privacyNotice: privacy, guardianConsentText: null, updatedBy: { id: 42 } });

    expect(createdRows()).toEqual([
      { empresaOperadoraId: 1, version: "G-2", kind: "PRIVACY", noticeText: privacy, noticeSha256: sha256Hex(privacy), createdByUserId: 42 },
      { empresaOperadoraId: 1, version: "G-2", kind: "HEALTH", noticeText: HEALTH_CONSENT_TEXT, noticeSha256: sha256Hex(HEALTH_CONSENT_TEXT), createdByUserId: 42 },
    ]);
    expect(prismaMock.captacaoGlobalConsentHead.update).toHaveBeenCalledWith({
      where: { empresaOperadoraId: 1 },
      data: { currentVersion: "G-2", updatedBy: 42, updatedAt: NOW },
    });
    // A versão anterior fica intacta: nada é atualizado ou apagado
    expect(prismaMock.captacaoGlobalConsentVersion.update).not.toHaveBeenCalled();
    expect(prismaMock.captacaoGlobalConsentVersion.deleteMany).not.toHaveBeenCalled();
    // Ordem: head FOR UPDATE primeiro; a prova é lida só depois (resolve do estado novo)
    expect(prismaMock.lockLog[0]).toBe("head:UPDATE");
  });

  it("primeira configuração (global vazio, ifVersion null) cria G-1", async () => {
    setGlobalConsent(prismaMock, null);
    const dto = await updateConsentConfig({ ...FULL, ifVersion: null }, ACTOR);
    expect(dto.consentVersion).toBe("G-1");
    expect(createdRows().map((r: any) => r.kind)).toEqual(["PRIVACY", "HEALTH", "GUARDIAN"]);
  });

  it("ifVersion divergente (ou null com global preenchido) => 409 CONSENT_CONFIG_CONFLICT, nada gravado", async () => {
    for (const ifVersion of ["G-0", null, "G-2"]) {
      expect(await code(put({ ifVersion, privacyNotice: `${PRIVACY_NOTICE}!` }))).toBe("CONSENT_CONFIG_CONFLICT");
    }
    expect(prismaMock.captacaoGlobalConsentVersion.createMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAuditLog.createMany).not.toHaveBeenCalled();
  });

  it("o cliente NÃO envia a versão: consentVersion/version no corpo => 400; corpo incompleto ou texto > 20k => 400", async () => {
    for (const bad of [{ consentVersion: "G-9" }, { version: "G-9" }, { ifVersion: undefined }, { privacyNotice: "a".repeat(20001) }]) {
      expect(await code(put(bad))).toBe("VALIDATION_ERROR");
    }
    expect(await code(updateConsentConfig({ ifVersion: "G-1" }, ACTOR))).toBe("VALIDATION_ERROR");
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("auditoria UPDATE_GLOBAL_CONSENT: usuário, tipos, versões e sha256 anterior/novo; NUNCA o texto", async () => {
    const privacy = `${PRIVACY_NOTICE} (revisado)`;
    await put({ privacyNotice: privacy, healthConsentText: null });
    const rows = auditData();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: 42, action: "UPDATE_GLOBAL_CONSENT", at: NOW, agendaId: null, agendamentoId: null });
    expect(rows[0].details).toEqual({
      kinds: ["PRIVACY", "HEALTH"],
      fromVersion: "G-1",
      toVersion: "G-2",
      changes: [
        { kind: "PRIVACY", fromSha256: sha256Hex(PRIVACY_NOTICE), toSha256: sha256Hex(privacy) },
        { kind: "HEALTH", fromSha256: sha256Hex(HEALTH_CONSENT_TEXT), toSha256: null },
      ],
    });
    const raw = JSON.stringify(auditData());
    for (const text of [PRIVACY_NOTICE, privacy, HEALTH_CONSENT_TEXT, GUARDIAN_CONSENT_TEXT]) expect(raw).not.toContain(text);
  });

  it("approvalRef opcional vai para a auditoria (sem o texto); ausente => sem a chave; > 200 => 400; extras seguem barrados", async () => {
    await put({ privacyNotice: `${PRIVACY_NOTICE} (v2)`, approvalRef: "  JUR-123 / 2026-11-04  " });
    expect(auditData()[0].details).toMatchObject({ approvalRef: "JUR-123 / 2026-11-04", toVersion: "G-2" });
    await put({ privacyNotice: `${PRIVACY_NOTICE} (v2)`, ifVersion: "G-2", healthConsentText: null });
    expect(auditData()[1].details).not.toHaveProperty("approvalRef");
    expect(await code(put({ approvalRef: "x".repeat(201) }))).toBe("VALIDATION_ERROR");
    expect(await code(put({ approvalRefX: "x" }))).toBe("VALIDATION_ERROR");
  });

  it("saúde/responsável preenchidos exigem >= 20 caracteres (sem contar bordas); vazio/null seguem valendo; privacidade não muda", async () => {
    for (const field of ["healthConsentText", "guardianConsentText"]) {
      expect(await code(put({ [field]: "curto demais" })), field).toBe("VALIDATION_ERROR");
      expect(await code(put({ [field]: `   ${"a".repeat(19)}   ` })), field).toBe("VALIDATION_ERROR");
    }
    expect(await code(put({ healthConsentText: "   " }))).toBe("ok"); // G-1 -> G-2 (saúde vira null)
    expect(await code(put({ ifVersion: "G-2", healthConsentText: "b".repeat(20), guardianConsentText: null }))).toBe("ok");
  });

  it("a auditoria é gravada na MESMA transação (client da transação)", async () => {
    prismaMock.$transaction.mockImplementationOnce(async (cb: any) => cb(prismaMock));
    await put({ privacyNotice: `${PRIVACY_NOTICE}!` });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.captacaoAuditLog.createMany).toHaveBeenCalledTimes(1);
  });

  it("depois de mudar: cache público e disponibilidade em cache são invalidados", async () => {
    await publicGlobalConsent();
    setCachedAvailability("doacao", "2026-11-03", "2026-11-03", 1, { days: [] });
    expect(getCachedGlobalConsent()).toBeDefined();
    expect(availabilityCacheSize()).toBeGreaterThan(0);
    await put({ privacyNotice: `${PRIVACY_NOTICE}!` });
    expect(getCachedGlobalConsent()).toBeUndefined();
    expect(availabilityCacheSize()).toBe(0);
  });

  describe("bloqueios por agendas ACTIVE (422 CONSENT_REQUIRED_BY_ACTIVE_AGENDAS)", () => {
    const blocked = async (over: Record<string, unknown>) => {
      const err = await put(over).catch((e) => e);
      return err.code === "CONSENT_REQUIRED_BY_ACTIVE_AGENDAS" ? { status: err.status, fields: Object.keys(err.fields) } : "ok";
    };

    it("com qualquer ACTIVE: esvaziar ou encurtar (<200) o aviso é bloqueado", async () => {
      prismaMock.captacaoAgenda.findMany.mockResolvedValue([activeAgenda()]);
      expect(await blocked({ privacyNotice: null })).toEqual({ status: 422, fields: ["privacyNotice"] });
      expect(await blocked({ privacyNotice: "a".repeat(199) })).toEqual({ status: 422, fields: ["privacyNotice"] });
      expect(await blocked({ privacyNotice: "a".repeat(200) })).toBe("ok");
      // Saúde e responsável não são exigidos por esta agenda
      expect(await blocked({ healthConsentText: null, guardianConsentText: null, privacyNotice: PRIVACY_NOTICE })).toBe("ok");
    });

    it("saúde só é exigida por ACTIVE com questionário publicado", async () => {
      prismaMock.captacaoAgenda.findMany.mockResolvedValue([activeAgenda({ publishedQuestionnaireId: 10 })]);
      expect(await blocked({ healthConsentText: null })).toEqual({ status: 422, fields: ["healthConsentText"] });
      expect(await blocked({ healthConsentText: "   " })).toEqual({ status: 422, fields: ["healthConsentText"] });
    });

    it("responsável só é exigido por ACTIVE que aceita menores (acceptsMinors ou minAge < 18)", async () => {
      for (const minors of [{ acceptsMinors: true }, { minAge: 16 }]) {
        prismaMock.captacaoGlobalConsentVersion.createMany.mockClear();
        prismaMock.captacaoAgenda.findMany.mockResolvedValue([activeAgenda(minors)]);
        expect(await blocked({ guardianConsentText: null })).toEqual({ status: 422, fields: ["guardianConsentText"] });
      }
      prismaMock.captacaoAgenda.findMany.mockResolvedValue([activeAgenda({ minAge: 18 })]);
      expect(await blocked({ guardianConsentText: null })).toBe("ok");
    });

    it("sem agenda ACTIVE tudo pode ser esvaziado (global volta a vazio); bloqueado => nada gravado", async () => {
      expect(await blocked({ privacyNotice: null, healthConsentText: null, guardianConsentText: null })).toBe("ok");
      expect((await getConsentConfig()).consentVersion).toBe("G-2");

      prismaMock.captacaoGlobalConsentVersion.createMany.mockClear();
      prismaMock.captacaoAuditLog.createMany.mockClear();
      prismaMock.captacaoAgenda.findMany.mockResolvedValue([activeAgenda()]);
      const before = prismaMock.globalConsent.head.current_version;
      expect(await code(updateConsentConfig({ ...FULL, privacyNotice: null, ifVersion: "G-2" }, ACTOR))).toBe("CONSENT_REQUIRED_BY_ACTIVE_AGENDAS");
      expect(prismaMock.captacaoGlobalConsentVersion.createMany).not.toHaveBeenCalled();
      expect(prismaMock.captacaoAuditLog.createMany).not.toHaveBeenCalled();
      expect(prismaMock.globalConsent.head.current_version).toBe(before);
    });
  });
});

describe("activeAgendaConsentErrors (pura)", () => {
  const texts = { privacyNotice: PRIVACY_NOTICE, healthConsentText: null, guardianConsentText: null };
  it("sem agendas ACTIVE: nunca erra; com agendas: junta os erros de todas", () => {
    expect(activeAgendaConsentErrors({ privacyNotice: null, healthConsentText: null, guardianConsentText: null }, [])).toEqual({});
    const agendas = [activeAgenda({ publishedQuestionnaireId: 1 }), activeAgenda({ id: 2, acceptsMinors: true })] as any[];
    expect(Object.keys(activeAgendaConsentErrors(texts, agendas)).sort()).toEqual(["guardianConsentText", "healthConsentText"]);
  });
});

describe("buildGlobalConsent / cache público", () => {
  it("monta texto e prova por tipo; tipo ausente fica null", () => {
    const consent = buildGlobalConsent(
      { currentVersion: "G-3", updatedAt: NOW, updatedBy: 1 },
      [{ id: 5, kind: "PRIVACY", version: "G-3", noticeText: "x", noticeSha256: "s" }],
    );
    expect(consent).toMatchObject({ version: "G-3", privacyNotice: "x", healthConsentText: null, proofs: { PRIVACY: { id: 5, sha256: "s" } } });
  });

  it("cache de 30 s: segunda leitura não vai ao banco; depois do TTL lê de novo; invalidar força leitura", async () => {
    let now = 1_000;
    setGlobalConsentCacheClock(() => now);
    invalidateGlobalConsentCache();
    const reads = () => prismaMock.captacaoGlobalConsentVersion.findMany.mock.calls.length;
    await publicGlobalConsent();
    await publicGlobalConsent();
    expect(reads()).toBe(1);
    now += GLOBAL_CONSENT_CACHE_TTL_MS - 1;
    await publicGlobalConsent();
    expect(reads()).toBe(1);
    now += 1;
    await publicGlobalConsent();
    expect(reads()).toBe(2);
    invalidateGlobalConsentCache();
    await publicGlobalConsent();
    expect(reads()).toBe(3);
    setGlobalConsentCacheClock(null);
  });
});
