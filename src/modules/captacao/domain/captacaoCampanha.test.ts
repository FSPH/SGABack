import { describe, it, expect } from "vitest";
import {
  BLOOD_TYPES,
  BRAZIL_UFS,
  CAMPAIGN_CODE_RE,
  CAMPAIGN_STATUSES,
  CAMPAIGN_TRANSITIONS,
  CLOSED_WINDOW,
  CampaignInputSchema,
  CampaignListQuerySchema,
  CampaignStatusPatchSchema,
  CampaignUpdateSchema,
  campaignBlocksOffer,
  campaignBookingWindow,
  campaignIndicators,
  campaignInvariantErrors,
  campaignKeepsPartner,
  canTransitionCampaign,
  effectiveCampaignStatus,
  PARTNER_REQUIRED_AUDIENCE,
  PARTNER_REQUIRED_LOCATION,
  progressPct,
} from "./captacaoCampanha.ts";

const NOW_T = new Date("2026-06-10T15:00:00Z");

const valid = {
  name: "Campanha Junho Vermelho",
  slug: "junho-vermelho",
  campaignCode: "jv-2026",
  actionTypeId: 2,
  startsOn: "2026-06-01",
  endsOn: "2026-06-30",
  unitId: 1,
  serviceId: 2,
  locationType: "UNIDADE_FIXA",
  goalDonors: 500,
};

describe("transições de status", () => {
  it("DRAFT só ativa ou cancela; ENDED e CANCELLED são terminais", () => {
    expect(CAMPAIGN_TRANSITIONS.DRAFT).toEqual(["ACTIVE", "CANCELLED"]);
    expect(CAMPAIGN_TRANSITIONS.ENDED).toEqual([]);
    expect(CAMPAIGN_TRANSITIONS.CANCELLED).toEqual([]);
    expect(canTransitionCampaign("ACTIVE", "PAUSED")).toBe(true);
    expect(canTransitionCampaign("PAUSED", "ACTIVE")).toBe(true);
    expect(canTransitionCampaign("DRAFT", "PAUSED")).toBe(false);
    expect(canTransitionCampaign("ACTIVE", "ACTIVE")).toBe(false);
    expect(canTransitionCampaign("ENDED", "ACTIVE")).toBe(false);
  });

  it("toda transição aponta para um status válido", () => {
    for (const targets of Object.values(CAMPAIGN_TRANSITIONS)) for (const t of targets) expect(CAMPAIGN_STATUSES).toContain(t);
  });
});

describe("status efetivo (ENDED derivado do fim do período)", () => {
  it("ACTIVE/PAUSED com fim anterior a hoje vira ENDED; no dia do fim ainda vale", () => {
    expect(effectiveCampaignStatus("ACTIVE", "2026-06-30", "2026-07-01")).toBe("ENDED");
    expect(effectiveCampaignStatus("PAUSED", new Date("2026-06-30T00:00:00Z"), "2026-07-01")).toBe("ENDED");
    expect(effectiveCampaignStatus("ACTIVE", "2026-06-30", "2026-06-30")).toBe("ACTIVE");
  });

  it("DRAFT, CANCELLED e ENDED não mudam", () => {
    for (const s of ["DRAFT", "CANCELLED", "ENDED"]) expect(effectiveCampaignStatus(s, "2020-01-01", "2026-11-01")).toBe(s);
  });
});

describe("janela imposta à agenda", () => {
  const active = { status: "ACTIVE", startsOn: new Date("2026-06-01T00:00:00Z"), endsOn: "2026-06-30" };

  it("sem campanha: sem restrição", () => {
    expect(campaignBookingWindow(null)).toBeNull();
    expect(campaignBookingWindow(undefined)).toBeNull();
    expect(campaignBlocksOffer(null, "2026-06-10", NOW_T)).toBe(false);
  });

  it("ACTIVE: [startsOn, endsOn] inclusive; outros status: janela fechada", () => {
    expect(campaignBookingWindow(active)).toEqual({ from: "2026-06-01", to: "2026-06-30" });
    for (const status of ["DRAFT", "PAUSED", "ENDED", "CANCELLED"]) {
      expect(campaignBookingWindow({ ...active, status })).toEqual(CLOSED_WINDOW);
    }
    expect(CLOSED_WINDOW.from > CLOSED_WINDOW.to).toBe(true);
  });

  it("bloqueia a oferta antes do início, depois do fim (ENDED derivado) e quando não está ACTIVE", () => {
    expect(campaignBlocksOffer(active, "2026-05-31", NOW_T)).toBe(true);
    expect(campaignBlocksOffer(active, "2026-06-01", NOW_T)).toBe(false);
    expect(campaignBlocksOffer(active, "2026-06-30", NOW_T)).toBe(false);
    expect(campaignBlocksOffer(active, "2026-07-01", NOW_T)).toBe(true);
    for (const status of ["DRAFT", "PAUSED", "ENDED", "CANCELLED"]) expect(campaignBlocksOffer({ ...active, status }, "2026-06-10", NOW_T)).toBe(true);
  });
});

describe("janela de inscrição em instante (bookingOpensAt/bookingClosesAt)", () => {
  const opens = new Date("2026-06-10T12:00:00Z");
  const closes = new Date("2026-06-20T20:00:00Z");
  const camp = { status: "ACTIVE", startsOn: "2026-06-01", endsOn: "2026-06-30", bookingOpensAt: opens, bookingClosesAt: closes };
  const at = (iso: string) => campaignBlocksOffer(camp, iso.slice(0, 10), new Date(iso));

  it("um instante antes de abrir fecha; no instante de abrir já oferece", () => {
    expect(at("2026-06-10T11:59:59.999Z")).toBe(true);
    expect(at("2026-06-10T12:00:00.000Z")).toBe(false);
  });

  it("até o instante de fechar oferece; um instante depois fecha", () => {
    expect(at("2026-06-20T20:00:00.000Z")).toBe(false);
    expect(at("2026-06-20T20:00:00.001Z")).toBe(true);
  });

  it("pontas opcionais (só abre / só fecha) e aceita strings ISO", () => {
    expect(campaignBlocksOffer({ ...camp, bookingClosesAt: null }, "2026-06-25", new Date("2026-06-25T10:00:00Z"))).toBe(false);
    expect(campaignBlocksOffer({ ...camp, bookingOpensAt: undefined }, "2026-06-05", new Date("2026-06-05T10:00:00Z"))).toBe(false);
    expect(campaignBlocksOffer({ ...camp, bookingOpensAt: "2026-06-10T12:00:00Z" }, "2026-06-10", new Date("2026-06-10T11:00:00Z"))).toBe(true);
  });

  it("a janela não reabre fora do período: antes de startsOn e depois de endsOn continua fechado", () => {
    const early = { ...camp, bookingOpensAt: new Date("2026-05-01T00:00:00Z"), bookingClosesAt: null };
    expect(campaignBlocksOffer(early, "2026-05-15", new Date("2026-05-15T15:00:00Z"))).toBe(true);
    expect(campaignBlocksOffer(early, "2026-07-02", new Date("2026-07-02T15:00:00Z"))).toBe(true);
  });

  it("invariante: fechamento > abertura", () => {
    expect(campaignInvariantErrors({ bookingOpensAt: opens, bookingClosesAt: opens }).bookingClosesAt).toBeTruthy();
    expect(campaignInvariantErrors({ bookingOpensAt: opens, bookingClosesAt: closes })).toEqual({});
  });
});

describe("invariantes do estado final", () => {
  it("fim >= início (um dia só é válido)", () => {
    expect(campaignInvariantErrors({ startsOn: "2026-06-02", endsOn: "2026-06-01" }).endsOn).toBeTruthy();
    expect(campaignInvariantErrors({ startsOn: "2026-06-01", endsOn: "2026-06-01" })).toEqual({});
  });

  it("idade mínima <= máxima; mínima < 18 exige aceitar menores", () => {
    expect(campaignInvariantErrors({ minAge: 30, maxAge: 20 }).maxAge).toBeTruthy();
    expect(campaignInvariantErrors({ minAge: 16, acceptsMinors: false }).acceptsMinors).toBeTruthy();
    expect(campaignInvariantErrors({ minAge: 16, acceptsMinors: true })).toEqual({});
    expect(campaignInvariantErrors({ minAge: 18, acceptsMinors: false })).toEqual({});
  });

  it("fechamento das inscrições depois da abertura", () => {
    const a = new Date("2026-06-01T10:00:00Z");
    expect(campaignInvariantErrors({ bookingOpensAt: a, bookingClosesAt: a }).bookingClosesAt).toBeTruthy();
    expect(campaignInvariantErrors({ bookingOpensAt: a, bookingClosesAt: new Date("2026-06-02T10:00:00Z") })).toEqual({});
  });

  it("parceiro: público FECHADO_PARCEIRO e local PARCEIRO exigem partnerId (fields.partnerId); ABERTO em unidade não exige", () => {
    expect(campaignInvariantErrors({ audienceKind: "FECHADO_PARCEIRO" }).partnerId).toBe(PARTNER_REQUIRED_AUDIENCE);
    expect(campaignInvariantErrors({ audienceKind: "FECHADO_PARCEIRO", partnerId: null }).partnerId).toBe("Público fechado exige um parceiro");
    expect(campaignInvariantErrors({ locationType: "PARCEIRO", audienceKind: "ABERTO" }).partnerId).toBe(PARTNER_REQUIRED_LOCATION);
    expect(PARTNER_REQUIRED_LOCATION).toBe("Local parceiro exige um parceiro");
    // os dois ao mesmo tempo: a mensagem do público fechado prevalece (um único erro por campo)
    expect(campaignInvariantErrors({ locationType: "PARCEIRO", audienceKind: "FECHADO_PARCEIRO" }).partnerId).toBe(PARTNER_REQUIRED_AUDIENCE);
    expect(campaignInvariantErrors({ audienceKind: "FECHADO_PARCEIRO", partnerId: 3 })).toEqual({});
    expect(campaignInvariantErrors({ locationType: "PARCEIRO", partnerId: 3 })).toEqual({});
    expect(campaignInvariantErrors({ audienceKind: "ABERTO", locationType: "UNIDADE_FIXA" })).toEqual({});
  });

  it("campaignKeepsPartner: só com local PARCEIRO ou público FECHADO_PARCEIRO", () => {
    expect(campaignKeepsPartner({ audienceKind: "ABERTO", locationType: "UNIDADE_FIXA" })).toBe(false);
    expect(campaignKeepsPartner({ audienceKind: "ABERTO", locationType: "UNIDADE_MOVEL" })).toBe(false);
    expect(campaignKeepsPartner({ audienceKind: "ABERTO", locationType: "PARCEIRO" })).toBe(true);
    expect(campaignKeepsPartner({ audienceKind: "FECHADO_PARCEIRO", locationType: "UNIDADE_FIXA" })).toBe(true);
    expect(campaignKeepsPartner({})).toBe(false);
  });
});

describe("CampaignInputSchema (strict)", () => {
  it("mínimo válido ganha os defaults e normaliza o código para maiúsculas", () => {
    const r = CampaignInputSchema.parse(valid);
    expect(r).toMatchObject({
      campaignCode: "JV-2026",
      timezone: "America/Sao_Paulo",
      acceptsMinors: false,
      audienceKind: "ABERTO",
      priorityBloodTypes: [],
      materialUrls: [],
    });
  });

  it("campo desconhecido, status e id são recusados (.strict)", () => {
    for (const extra of [{ foo: 1 }, { status: "ACTIVE" }, { id: 9 }, { createdBy: 1 }, { campanhaId: 2 }]) {
      const r = CampaignInputSchema.safeParse({ ...valid, ...extra });
      expect(r.success, JSON.stringify(extra)).toBe(false);
    }
  });

  it("obrigatórios: name, slug, campaignCode, actionTypeId, startsOn, endsOn, unitId, serviceId, locationType, goalDonors", () => {
    for (const key of Object.keys(valid)) {
      const rest = Object.fromEntries(Object.entries(valid).filter(([k]) => k !== key));
      expect(CampaignInputSchema.safeParse(rest).success, key).toBe(false);
    }
  });

  it("coordenador e parceiro em texto livre saíram da campanha (.strict): agora é partnerId inteiro positivo, anulável", () => {
    for (const extra of [{ coordinatorName: "Ana" }, { coordinatorEmail: "a@b.co" }, { coordinatorPhone: "11999999999" }, { partnerName: "X" }, { partnerLogoUrl: "https://x.example/a.png" }]) {
      expect(CampaignInputSchema.safeParse({ ...valid, ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
    expect(CampaignInputSchema.parse({ ...valid, locationType: "PARCEIRO", partnerId: 5 }).partnerId).toBe(5);
    expect(CampaignInputSchema.parse({ ...valid, partnerId: null }).partnerId).toBeNull();
    for (const partnerId of [0, -1, 1.5, "5"]) expect(CampaignInputSchema.safeParse({ ...valid, partnerId }).success, String(partnerId)).toBe(false);
  });

  it("estado: local PARCEIRO ou público FECHADO_PARCEIRO sem partnerId => erro em partnerId", () => {
    for (const patch of [{ locationType: "PARCEIRO" }, { audienceKind: "FECHADO_PARCEIRO" }, { audienceKind: "FECHADO_PARCEIRO", partnerId: null }]) {
      const r = CampaignInputSchema.safeParse({ ...valid, ...patch });
      expect(r.success, JSON.stringify(patch)).toBe(false);
      expect(!r.success && r.error.issues.some((i) => i.path[0] === "partnerId")).toBe(true);
    }
  });

  it("domínios fechados, datas reais, fuso IANA e metas > 0", () => {
    const bad = (patch: Record<string, unknown>) => CampaignInputSchema.safeParse({ ...valid, ...patch }).success;
    expect(bad({ actionTypeId: 0 })).toBe(false);
    expect(bad({ actionTypeId: "2" })).toBe(false);
    expect(bad({ actionType: "MUTIRAO" })).toBe(false); // o enum saiu da entrada (.strict)
    expect(bad({ locationType: "NOPE" })).toBe(false);
    expect(bad({ audienceKind: "NOPE" })).toBe(false);
    expect(bad({ startsOn: "2026-02-30" })).toBe(false);
    expect(bad({ timezone: "Mars/Base" })).toBe(false);
    expect(bad({ goalDonors: 0 })).toBe(false);
    expect(bad({ goalBags: 0 })).toBe(false);
    expect(bad({ goalAppointments: -1 })).toBe(false);
    expect(bad({ goalFirstTimePct: 101 })).toBe(false);
    expect(bad({ goalFirstTimePct: 0, goalBags: 10 })).toBe(true);
    expect(bad({ minWeightKg: 0 })).toBe(false);
    expect(bad({ minAge: 121 })).toBe(false);
  });

  it("código: 3..20, maiúsculas/dígitos/hífen, sem hífen nas pontas", () => {
    expect(CAMPAIGN_CODE_RE.test("JV-2026")).toBe(true);
    for (const code of ["AB", "-ABC", "ABC-", "AB C", "A".repeat(21)]) expect(CAMPAIGN_CODE_RE.test(code), code).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, campaignCode: "a b" }).success).toBe(false);
  });

  it("slug minúsculo com hífens", () => {
    expect(CampaignInputSchema.safeParse({ ...valid, slug: "Junho Vermelho" }).success).toBe(false);
  });

  it("estado: fim antes do início => erro em endsOn", () => {
    const r = CampaignInputSchema.safeParse({ ...valid, startsOn: "2026-06-30", endsOn: "2026-06-01" });
    expect(r.success).toBe(false);
    expect(!r.success && r.error.issues.some((i) => i.path[0] === "endsOn")).toBe(true);
  });

  it("tipos sanguíneos: só os 8 válidos, sem repetição; mapa de metas só com chaves válidas e inteiros >= 0", () => {
    const ok = CampaignInputSchema.parse({ ...valid, priorityBloodTypes: ["O-", "O-", "A+"] });
    expect(ok.priorityBloodTypes).toEqual(["O-", "A+"]);
    expect(CampaignInputSchema.safeParse({ ...valid, priorityBloodTypes: ["Z+"] }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, goalByBloodType: { "O-": 50, "A+": 10 } }).success).toBe(true);
    expect(CampaignInputSchema.safeParse({ ...valid, goalByBloodType: { X: 5 } }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, goalByBloodType: { "O-": -1 } }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, goalByBloodType: { "O-": 1.5 } }).success).toBe(false);
    expect(BLOOD_TYPES).toHaveLength(8);
  });

  it("URLs só https (materiais), sem credenciais; máximo de materiais", () => {
    const url = (u: string) => CampaignInputSchema.safeParse({ ...valid, materialUrls: [u] }).success;
    expect(url("https://cdn.example/logo.png")).toBe(true);
    for (const bad of ["http://cdn.example/logo.png", "javascript:alert(1)", "https://user:pw@x.example/a", "not a url", "//x.example"]) {
      expect(url(bad), bad).toBe(false);
    }
    // B1: o CHECK do banco é `LIKE 'https://%'` (minúsculo): o cru precisa começar por https:// e é gravado normalizado
    expect(url("https:x.example")).toBe(false);
    expect(url("https:/x.example")).toBe(false);
    expect(CampaignInputSchema.parse({ ...valid, materialUrls: [" HTTPS://x.example "] }).materialUrls).toEqual(["https://x.example/"]);
    expect(CampaignInputSchema.safeParse({ ...valid, materialUrls: ["https://x.example/a", "ftp://x"] }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, materialUrls: Array(21).fill("https://x.example/a") }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, materialUrls: ["https://x.example/a"] }).success).toBe(true);
  });

  it("publicText rejeita caracteres bidi/invisíveis (como os textos de e-mail)", () => {
    const text = (publicText: string) => CampaignInputSchema.safeParse({ ...valid, publicText }).success;
    expect(text("Doe sangue, salve vidas")).toBe(true);
    expect(text("Doe \u202Esangue")).toBe(false);
    expect(text("Doe​sangue")).toBe(false);
  });

  it("endereço: UF de 2 letras, CEP de 8 dígitos (máscara removida), em branco vira null", () => {
    const r = CampaignInputSchema.parse({ ...valid, state: "sp", zip: "01310-100", city: "   " });
    expect(r).toMatchObject({ state: "SP", zip: "01310100", city: null });
    expect(CampaignInputSchema.safeParse({ ...valid, state: "SPP" }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, zip: "123" }).success).toBe(false);
  });

  it("UF validada contra as 27 siglas: 'ZZ' recusada com 'UF inválida'; ' se ' aceita e normalizada para 'SE'", () => {
    const zz = CampaignInputSchema.safeParse({ ...valid, state: "ZZ" });
    expect(zz.success).toBe(false);
    expect(zz.error?.issues.find((i) => i.path[0] === "state")?.message).toBe("UF inválida");
    expect(CampaignInputSchema.parse({ ...valid, state: " se " }).state).toBe("SE");
    expect(BRAZIL_UFS).toHaveLength(27);
    expect(new Set(BRAZIL_UFS).size).toBe(27);
    for (const uf of BRAZIL_UFS) expect(CampaignInputSchema.safeParse({ ...valid, state: uf.toLowerCase() }).success).toBe(true);
    // Continua opcional: ausente ou em branco vira null, como os demais campos de endereço.
    expect(CampaignInputSchema.parse({ ...valid, state: "  " }).state).toBeNull();
  });

  it("UF: lista literal independente das 27 siglas (não itera sobre a própria constante) e siglas parecidas recusadas", () => {
    const EXPECTED = [
      "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA",
      "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO",
    ];
    expect([...BRAZIL_UFS].sort()).toEqual([...EXPECTED].sort());
    for (const uf of EXPECTED) expect(CampaignInputSchema.parse({ ...valid, state: uf }).state, uf).toBe(uf);
    for (const bad of ["BR", "GB", "FN", "SG", "MM", "RG", "DFF", "S P", "S-P", "1A"]) {
      expect(CampaignInputSchema.safeParse({ ...valid, state: bad }).success, bad).toBe(false);
    }
  });

  it("complemento opcional (<= 100, em branco vira null) e latitude/longitude não existem mais (.strict)", () => {
    expect(CampaignInputSchema.parse({ ...valid, addressComplement: " Sala 2 " }).addressComplement).toBe("Sala 2");
    expect(CampaignInputSchema.parse({ ...valid, addressComplement: "  " }).addressComplement).toBeNull();
    expect(CampaignInputSchema.safeParse({ ...valid, addressComplement: "x".repeat(101) }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, latitude: -23.5, longitude: -46.6 }).success).toBe(false);
  });

  it("orçamento: >= 0, até 2 casas; datas de inscrição ISO com fuso viram Date", () => {
    expect(CampaignInputSchema.safeParse({ ...valid, budgetPlanned: 1234.56 }).success).toBe(true);
    expect(CampaignInputSchema.safeParse({ ...valid, budgetPlanned: 10.123 }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, budgetActual: -1 }).success).toBe(false);
    const r = CampaignInputSchema.parse({ ...valid, bookingOpensAt: "2026-05-20T12:00:00-03:00" });
    expect(r.bookingOpensAt).toEqual(new Date("2026-05-20T15:00:00Z"));
    expect(CampaignInputSchema.safeParse({ ...valid, bookingOpensAt: "2026-05-20" }).success).toBe(false);
  });

  it("limites de tamanho dos textos", () => {
    expect(CampaignInputSchema.safeParse({ ...valid, publicText: "x".repeat(5001) }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, internalNotes: "x".repeat(5001) }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, name: "x".repeat(151) }).success).toBe(false);
  });
});

describe("requiredFields (prefill dos dados pedidos ao doador)", () => {
  it("aceita {}, objeto válido e null; ausente continua válido", () => {
    expect(CampaignInputSchema.parse({ ...valid, requiredFields: {} }).requiredFields).toEqual({});
    expect(CampaignInputSchema.parse({ ...valid, requiredFields: { cpf: "REQUIRED" } }).requiredFields).toEqual({ cpf: "REQUIRED" });
    expect(CampaignInputSchema.parse({ ...valid, requiredFields: null }).requiredFields).toBeNull();
    expect(CampaignInputSchema.parse(valid).requiredFields).toBeUndefined();
  });

  it("rejeita chave desconhecida e modo inválido (OFF)", () => {
    expect(CampaignInputSchema.safeParse({ ...valid, requiredFields: { email: "REQUIRED" } }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...valid, requiredFields: { cpf: "OFF" } }).success).toBe(false);
  });

  it("o update aceita null (volta ao padrão) e ausente não muda", () => {
    expect(CampaignUpdateSchema.parse({ requiredFields: null }).requiredFields).toBeNull();
    expect("requiredFields" in CampaignUpdateSchema.parse({ name: "Nome ok" })).toBe(false);
  });
});

describe("CampaignUpdateSchema / status / listagem", () => {
  it("update é parcial, strict e permite null nos opcionais; status não passa por aqui", () => {
    expect(CampaignUpdateSchema.parse({})).toEqual({});
    expect(CampaignUpdateSchema.parse({ goalBags: null, description: "" })).toEqual({ goalBags: null, description: null });
    expect(CampaignUpdateSchema.safeParse({ status: "ACTIVE" }).success).toBe(false);
    expect(CampaignUpdateSchema.safeParse({ nome: "x" }).success).toBe(false);
    expect(CampaignUpdateSchema.safeParse({ goalDonors: null }).success).toBe(false);
    // defaults do create NÃO se aplicam no patch (campo ausente = não muda)
    expect(Object.keys(CampaignUpdateSchema.parse({ name: "Novo nome" }))).toEqual(["name"]);
  });

  it("PATCH /status: só o domínio fechado, strict", () => {
    expect(CampaignStatusPatchSchema.parse({ status: "PAUSED" })).toEqual({ status: "PAUSED" });
    expect(CampaignStatusPatchSchema.safeParse({ status: "OPEN" }).success).toBe(false);
    expect(CampaignStatusPatchSchema.safeParse({ status: "PAUSED", x: 1 }).success).toBe(false);
  });

  it("listagem: defaults, coerção de inteiros e strict", () => {
    expect(CampaignListQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(CampaignListQuerySchema.parse({ unitId: "3", status: "ACTIVE", page: "2", limit: "50", q: " junho " })).toEqual({
      unitId: 3,
      status: "ACTIVE",
      page: 2,
      limit: 50,
      q: "junho",
    });
    expect(CampaignListQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
    expect(CampaignListQuerySchema.safeParse({ q: "a" }).success).toBe(false);
    expect(CampaignListQuerySchema.safeParse({ foo: "1" }).success).toBe(false);
  });
});

describe("indicadores", () => {
  it("agrega por status e calcula o progresso vs meta sem teto (meta só indicador)", () => {
    const r = campaignIndicators(
      { goalDonors: 100, goalAppointments: 200 },
      { totalAgendas: 2, byStatus: { AGENDADO: 30, COMPARECEU: 120, FALTOU: 10, CANCELADO: 5, EXPIRADO: 9, PENDENTE_CONFIRMACAO: 4 } },
    );
    expect(r).toEqual({
      totalAgendas: 2,
      scheduled: 30,
      attended: 120,
      noShow: 10,
      cancelled: 5,
      progress: {
        donors: { goal: 100, value: 120, pct: 120 },
        appointments: { goal: 200, value: 160, pct: 80 },
      },
    });
  });

  it("sem agendamentos: zeros; sem meta de agendamentos: pct null", () => {
    const r = campaignIndicators({ goalDonors: 10, goalAppointments: null }, { totalAgendas: 0, byStatus: {} });
    expect(r.progress.donors).toEqual({ goal: 10, value: 0, pct: 0 });
    expect(r.progress.appointments).toEqual({ goal: null, value: 0, pct: null });
    expect(progressPct(5, 0)).toBeNull();
    expect(progressPct(1, 3)).toBe(33);
  });

  it("o contrato de indicadores não tem campo pessoal", () => {
    const r = campaignIndicators({ goalDonors: 1, goalAppointments: null }, { totalAgendas: 1, byStatus: { AGENDADO: 1 } });
    expect(Object.keys(r).sort()).toEqual(["attended", "cancelled", "noShow", "progress", "scheduled", "totalAgendas"]);
    expect(Object.keys(r.progress.donors).sort()).toEqual(["goal", "pct", "value"]);
    expect(JSON.stringify(r)).not.toMatch(/email|cpf|phone|donorName|slotStart|personKey/i);
  });
});
