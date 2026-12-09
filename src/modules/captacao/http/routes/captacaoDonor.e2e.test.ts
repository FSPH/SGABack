import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { existsSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import { Hono } from "hono";
import { createPrismaMock } from "../../../../test/prismaMock.ts";
import { NOW, PEPPER, SLOT, agendaRow, appointmentBody, appointmentBodyNoEmail, POLICY, questionarioRow } from "../../../../test/captacaoFixtures.ts";

/**
 * Fluxo ponta a ponta do cadastro de doador pelas ROTAS REAIS (controller + service + model), com o Prisma
 * substituído por uma tabela em memória que reproduz a semântica de upsert/UPDATE ... WHERE:
 *   agendar (saveProfile) -> confirmar pelo link -> pedir código -> e-mail com o código -> verificar -> dados.
 * Cobre também: nada de saúde no cadastro, menor de idade, não sobrescrever em NOTIFY_ONLY, código de uso único,
 * exclusão pelo código e resposta uniforme do pedido (com e sem cadastro).
 */
let prismaMock: any = createPrismaMock();
vi.mock("../../../../platform/db/prisma.ts", async () => ({
  db: () => prismaMock,
  dbUnscoped: (await import("../../../../test/publicTenantFake.ts")).dbUnscopedFake,
}));
vi.mock("../../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const captacaoPublic = (await import("./captacaoPublic.ts")).default;
const { resetPublicRateLimits } = await import("./captacaoPublic.ts");
const { errorHandler } = await import("../../../../platform/http/errorHandler.ts");
const { generateToken, createCaptacaoHasher } = await import("../../infra/captacaoToken.ts");
const { setTransport } = await import("../../../../platform/mail/mailer.ts");

const MOUNT = "/api/public/captacao";
/** Rotas por empresa: slug da empresa no caminho (a empresa Padrão, id 1, no resolver de teste). */
const BASE = `${MOUNT}/e/padrao`;
const CPF = "52998224725";
const EMAIL = "maria@example.com";
const PHONE = "11999998888";
const KEY = "k".repeat(40);
const hasher = createCaptacaoHasher(PEPPER);
const LK = hasher.donorLookupKey(CPF, EMAIL);
let ipSeq = 0;
let ip = "";

function request(method: string, path: string, body?: unknown) {
  const a = new Hono();
  a.route(MOUNT, captacaoPublic);
  a.onError(errorHandler);
  return a.request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const post = (path: string, body: unknown) => request("POST", path, body);

// ─── Banco em memória ───────────────────────────────────────────────────────
let donors: Map<string, any>;
let codes: any[];
let mails: any[];
let appointments: any[];
let seq: number;

function installFakeDb() {
  donors = new Map();
  codes = [];
  mails = [];
  appointments = [];
  seq = 100;
  const d = prismaMock.captacaoDoador;
  d.findUnique.mockImplementation(async ({ where }: any) => donors.get(where.empresaOperadoraId_lookupKey.lookupKey) ?? null);
  d.upsert.mockImplementation(async ({ where, create, update }: any) => {
    const lookupKey = where.empresaOperadoraId_lookupKey.lookupKey;
    const cur = donors.get(lookupKey);
    if (cur) {
      Object.assign(cur, update);
      return { id: cur.id };
    }
    const row = { id: ++seq, lastUsedAt: null, ...create };
    donors.set(lookupKey, row);
    return { id: row.id };
  });
  d.update.mockImplementation(async ({ where, data }: any) => {
    const row = [...donors.values()].find((r) => r.id === where.id);
    Object.assign(row, data);
    return { id: row.id };
  });
  d.deleteMany.mockImplementation(async ({ where }: any) => {
    const had = donors.delete(where.lookupKey);
    if (had) codes = codes.filter((c) => [...donors.values()].some((r) => r.id === c.donorId));
    return { count: had ? 1 : 0 };
  });

  const c = prismaMock.captacaoDoadorCodigo;
  c.create.mockImplementation(async ({ data }: any) => {
    codes.push({ id: ++seq, attempts: 0, usedAt: null, ...data });
    return { id: seq };
  });
  c.findFirst.mockImplementation(async ({ where }: any) => {
    const open = codes.filter(
      (r) => r.donorId === where.donorId && r.purpose === where.purpose && r.usedAt === null && r.expiresAt > where.expiresAt.gt && r.attempts < where.attempts.lt,
    );
    const last = open.at(-1);
    return last ? { id: last.id, codeHash: last.codeHash } : null;
  });
  c.aggregate.mockImplementation(async ({ where }: any) => ({
    _sum: { attempts: codes.filter((r) => r.donorId === where.donorId).reduce((n, r) => n + r.attempts, 0) },
  }));
  c.updateMany.mockImplementation(async ({ where, data }: any) => {
    let n = 0;
    for (const r of codes) {
      if (where.id != null && r.id !== where.id) continue;
      if (where.donorId != null && r.donorId !== where.donorId) continue;
      if (where.purpose != null && r.purpose !== where.purpose) continue;
      if (where.usedAt === null && r.usedAt !== null) continue;
      if (where.attempts?.lt != null && !(r.attempts < where.attempts.lt)) continue;
      if (data.attempts?.increment) r.attempts += data.attempts.increment;
      if (data.usedAt) r.usedAt = data.usedAt;
      n++;
    }
    return { count: n };
  });

  prismaMock.captacaoEmailOutbox.create.mockImplementation(async ({ data }: any) => {
    mails.push(data);
    return { id: mails.length, status: "PENDING" };
  });
  prismaMock.captacaoAgendamento.create.mockImplementation(async ({ data }: any) => {
    const row = { id: 5, ...data };
    appointments.push(row);
    return row;
  });
}

const lastCode = (purpose: "PREFILL" | "ERASE") => {
  const mail = mails.filter((m) => m.kind === "DONOR_RECOVERY_CODE").at(-1);
  expect(mail, `e-mail de código ${purpose}`).toBeTruthy();
  return /(\d{6})/.exec(mail.textBody)![1];
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  prismaMock = createPrismaMock();
  resetPublicRateLimits();
  ip = `10.30.0.${++ipSeq}`;
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.CAPTACAO_DONOR_KEY = KEY;
  process.env.CAPTACAO_PUBLIC_BASE_URL = "https://site.example/agendamento/{token}";
  process.env.TRUST_PROXY_HOPS = "1";
  process.env.CAPTACAO_CAPTCHA_DISABLED = "true";
  process.env.NODE_ENV = "test";
  setTransport({ send: vi.fn(async () => {}) });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  prismaMock.captacaoEmailQuota.count.mockResolvedValue(0);
  prismaMock.captacaoEmailQuota.create.mockResolvedValue({ id: 1 });
  prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
    agendaRow({ requiredFields: { cpf: "REQUIRED", phone: "OPTIONAL", birthDate: "OPTIONAL" }, acceptsMinors: true }),
  );
  prismaMock.captacaoQuestionario.findUnique.mockResolvedValue(questionarioRow());
  prismaMock.captacaoAgendamento.findMany.mockResolvedValue([]);
  prismaMock.$queryRaw.mockResolvedValue([{ id: 1 }]);
  installFakeDb();
});

afterEach(() => {
  for (const k of ["CAPTACAO_DONOR_KEY", "CAPTACAO_PUBLIC_BASE_URL", "TRUST_PROXY_HOPS", "CAPTACAO_CAPTCHA_DISABLED"]) delete process.env[k];
  setTransport(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const bookBody = (o: Record<string, unknown> = {}, donor: Record<string, unknown> = {}) =>
  appointmentBody({ donor: { name: "Maria Silva", email: EMAIL, cpf: CPF, phone: PHONE, birthDate: "1990-05-01", ...donor }, saveProfile: true, ...o });
const book = (body: unknown) => post("/agendas/doacao-sangue/agendamentos", body);
const codeBody = (purpose: "PREFILL" | "ERASE") => ({ cpf: CPF, email: EMAIL, purpose, captchaToken: "t" });

/** O clique no link: a linha do agendamento criada vira a linha que o confirm lê. */
async function confirmCreated(index = 0) {
  const created = appointments[index];
  const token = generateToken();
  prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({
    ...created,
    slotStart: new Date(SLOT),
    slotDate: new Date("2026-11-03T00:00:00Z"),
    anonymizedAt: null,
    agenda: { slug: "doacao-sangue", name: "Doação", timezone: "America/Sao_Paulo", instructions: null, confirmedSubject: null, confirmedBody: null },
  });
  prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
  return post(`/agendamentos/${token}/confirmar`, {});
}

describe("fluxo feliz: agendar com saveProfile -> confirmar -> código -> verificar", () => {
  it("só depois da confirmação o cadastro existe; o código chega só por e-mail; verificar devolve o que foi informado", async () => {
    expect((await book(bookBody())).status).toBe(201);
    expect(appointments[0]).toMatchObject({ saveProfile: true });
    expect(donors.size).toBe(0);

    expect((await confirmCreated()).status).toBe(200);
    expect(donors.size).toBe(1);
    const stored = donors.get(LK);
    expect(stored).toMatchObject({ name: "Maria Silva", email: EMAIL, lookupKey: LK });
    expect(stored.profileConsentSha256).toMatch(/^[a-f0-9]{64}$/);

    const sentBefore = mails.length;
    const req = await post("/doadores/codigo", codeBody("PREFILL"));
    expect(req.status).toBe(202);
    expect(await req.json()).toEqual({ ok: true });
    expect(mails.length).toBe(sentBefore + 1);
    expect(mails.at(-1)).toMatchObject({ kind: "DONOR_RECOVERY_CODE", toEmail: EMAIL, agendamentoId: null });

    const code = lastCode("PREFILL");
    const ok = await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ donor: { name: "Maria Silva", phone: PHONE, birthDate: "1990-05-01" } });
    expect(stored.lastUsedAt).toEqual(NOW);
  });

  it("código de uso único: repetir o mesmo código depois de usado => 400 INVALID_CODE", async () => {
    await book(bookBody());
    await confirmCreated();
    await post("/doadores/codigo", codeBody("PREFILL"));
    const code = lastCode("PREFILL");
    expect((await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code })).status).toBe(200);
    const again = await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code });
    expect(again.status).toBe(400);
    expect((await again.json()).code).toBe("INVALID_CODE");
  });

  it("segundo pedido invalida o primeiro código; só o mais novo vale", async () => {
    await book(bookBody());
    await confirmCreated();
    await post("/doadores/codigo", codeBody("PREFILL"));
    const first = lastCode("PREFILL");
    await post("/doadores/codigo", codeBody("PREFILL"));
    const second = lastCode("PREFILL");
    if (first !== second) {
      expect((await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code: first })).status).toBe(400);
    }
    expect((await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code: second })).status).toBe(200);
  });

  it("5 palpites errados queimam o código: o código certo depois também falha", async () => {
    await book(bookBody());
    await confirmCreated();
    await post("/doadores/codigo", codeBody("PREFILL"));
    const code = lastCode("PREFILL");
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) {
      ip = `10.31.0.${++ipSeq}`;
      expect((await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code: wrong })).status).toBe(400);
    }
    ip = `10.31.0.${++ipSeq}`;
    expect((await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code })).status).toBe(400);
  });

  it("o código de uma finalidade não serve para a outra (PREFILL não apaga; ERASE não preenche)", async () => {
    await book(bookBody());
    await confirmCreated();
    await post("/doadores/codigo", codeBody("PREFILL"));
    const prefill = lastCode("PREFILL");
    expect((await post("/doadores/excluir", { cpf: CPF, email: EMAIL, code: prefill })).status).toBe(400);
    expect(donors.size).toBe(1);
  });

  it("exclusão pelo código apaga o cadastro; depois o pedido continua 202 mas NÃO envia e-mail", async () => {
    await book(bookBody());
    await confirmCreated();
    await post("/doadores/codigo", codeBody("ERASE"));
    const code = lastCode("ERASE");
    const del = await post("/doadores/excluir", { cpf: CPF, email: EMAIL, code });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ erased: true });
    expect(donors.size).toBe(0);

    const before = mails.filter((m) => m.kind === "DONOR_RECOVERY_CODE").length;
    const res = await post("/doadores/codigo", codeBody("PREFILL"));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(mails.filter((m) => m.kind === "DONOR_RECOVERY_CODE").length).toBe(before);
  });
});

describe("uniformidade do pedido de código (anti-enumeração)", () => {
  it("par com cadastro e par sem cadastro: mesmo status, mesmo corpo e mesmos cabeçalhos relevantes", async () => {
    await book(bookBody());
    await confirmCreated();
    const hit = await post("/doadores/codigo", codeBody("PREFILL"));
    ip = `10.32.0.${++ipSeq}`;
    const miss = await post("/doadores/codigo", { ...codeBody("PREFILL"), email: "ninguem@example.com" });
    expect(hit.status).toBe(miss.status);
    expect(await hit.text()).toBe(await miss.text());
    for (const h of ["content-type", "cache-control"]) expect(hit.headers.get(h)).toBe(miss.headers.get(h));
  });

  it("verificar: cadastro inexistente, código errado e código vencido produzem a MESMA resposta", async () => {
    await book(bookBody());
    await confirmCreated();
    await post("/doadores/codigo", codeBody("PREFILL"));
    const code = lastCode("PREFILL");
    const wrong = code === "000000" ? "000001" : "000000";
    const noProfile = await post("/doadores/verificar", { cpf: "11144477735", email: EMAIL, code: wrong });
    ip = `10.32.0.${++ipSeq}`;
    const badCode = await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code: wrong });
    vi.setSystemTime(new Date(NOW.getTime() + 11 * 60_000));
    ip = `10.32.0.${++ipSeq}`;
    const expired = await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code });
    const bodies = await Promise.all([noProfile, badCode, expired].map(async (r) => [r.status, await r.text()]));
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[1]).toEqual(bodies[2]);
    expect(bodies[0][0]).toBe(400);
  });
});

describe("minimização e privacidade do cadastro", () => {
  it("respostas do questionário (saúde) existem no agendamento, mas NUNCA chegam ao cadastro", async () => {
    await book(bookBody({ answers: { peso_acima_50: true } }));
    expect(appointments[0].respostas.create).toEqual([{ perguntaId: 100, value: true }]);
    await confirmCreated();
    const wire = JSON.stringify([...donors.values()]);
    expect(wire).not.toContain("peso_acima_50");
    expect(wire).not.toMatch(/resposta|answer|health|saude/i);
    expect(Object.keys(donors.get(LK)).sort()).toEqual(
      ["birthDateEnc", "cpfEnc", "email", "empresaOperadoraId", "id", "lastUsedAt", "lookupKey", "name", "phoneEnc", "profileConsentAt", "profileConsentSha256"],
    );
  });

  it("CPF, telefone e nascimento ficam cifrados no banco; só nome e e-mail em claro", async () => {
    await book(bookBody());
    await confirmCreated();
    const row = donors.get(LK);
    for (const enc of [row.cpfEnc, row.phoneEnc, row.birthDateEnc]) expect(enc).toMatch(/^v1\./);
    expect(JSON.stringify(row)).not.toContain(CPF);
    expect(JSON.stringify(row)).not.toContain(PHONE);
    expect(JSON.stringify(row)).not.toContain("1990-05-01");
  });

  it("menor de idade (autorizado pelo responsável): o agendamento é aceito, mas save_profile é false e nada vai ao cadastro", async () => {
    const minor = bookBody({ guardianConsent: true }, { birthDate: "2015-01-01" });
    const res = await book(minor);
    expect(res.status).toBe(201);
    expect(appointments).toHaveLength(1);
    expect(appointments[0].saveProfile).toBe(false);
    expect(appointments[0].guardianConsentAt).toEqual(NOW);
    await confirmCreated();
    expect(donors.size).toBe(0);
    expect(prismaMock.captacaoDoador.upsert).not.toHaveBeenCalled();
  });

  it("sem a caixa marcada: nada é gravado, nem na criação nem na confirmação", async () => {
    await book(bookBody({ saveProfile: undefined }));
    expect(appointments[0].saveProfile).toBe(false);
    await confirmCreated();
    expect(donors.size).toBe(0);
  });

  it("confirmar duas vezes (clique repetido) não duplica nem corrompe o cadastro", async () => {
    await book(bookBody());
    await confirmCreated();
    const snapshot = JSON.stringify(donors.get(LK));
    // Segundo clique: o agendamento já está AGENDADO => idempotente, sem nova gravação.
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({
      ...appointments[0], status: "AGENDADO", slotStart: new Date(SLOT), slotDate: new Date("2026-11-03T00:00:00Z"), anonymizedAt: null,
      agenda: { slug: "doacao-sangue", name: "Doação", timezone: "America/Sao_Paulo", instructions: null },
    });
    expect((await post(`/agendamentos/${generateToken()}/confirmar`, {})).status).toBe(200);
    expect(donors.size).toBe(1);
    expect(JSON.stringify(donors.get(LK))).toBe(snapshot);
  });
});

describe("e-mail verificado vs não verificado (envenenamento de cadastro)", () => {
  const existing = () => {
    donors.set(LK, { id: 1, lookupKey: LK, name: "Maria Original", email: EMAIL, cpfEnc: "v1.x", phoneEnc: null, birthDateEnc: null, profileConsentAt: NOW, profileConsentSha256: "b".repeat(64), lastUsedAt: null });
  };

  it("EMAIL_CONFIRM: a confirmação (e-mail verificado) ATUALIZA o cadastro existente", async () => {
    existing();
    await book(bookBody({}, { name: "Maria Atualizada" }));
    expect(donors.get(LK).name).toBe("Maria Original");
    await confirmCreated();
    expect(donors.get(LK).name).toBe("Maria Atualizada");
  });

  const notifyBody = (o: Record<string, unknown> = {}, donor: Record<string, unknown> = {}) => {
    const body: any = bookBody({ captchaToken: "tok", ...o }, donor);
    delete body.donor.phone;
    delete body.donor.birthDate;
    delete body.answers;
    delete body.healthConsent;
    return body;
  };
  const notifyAgenda = (policy: Record<string, unknown> = POLICY.notifyRequired) =>
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
      agendaRow({ ...policy, requiredFields: { cpf: "REQUIRED" }, publishedQuestionnaireId: null }),
    );

  it("V4/V6: NOTIFY_ONLY (e-mail NÃO verificado) com saveProfile => 400 no campo saveProfile; nada criado nem atualizado", async () => {
    existing();
    notifyAgenda();
    const res = await book(notifyBody({}, { name: "Impostor Silva" }));
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toHaveProperty("saveProfile");
    expect(donors.get(LK).name).toBe("Maria Original");
    expect(appointments).toHaveLength(0);

    donors.clear();
    expect((await book(notifyBody())).status).toBe(400);
    expect(donors.size).toBe(0);
  });

  it("NOTIFY_ONLY sem a caixa: agenda normalmente e NUNCA cria cadastro", async () => {
    notifyAgenda();
    const body = notifyBody();
    delete body.saveProfile;
    expect((await book(body)).status).toBe(201);
    expect(appointments[0]).toMatchObject({ saveProfile: false, profileConsentSha256: null });
    expect(donors.size).toBe(0);
  });

  it("agenda sem e-mail (OFF): saveProfile => 400 e nenhum cadastro", async () => {
    notifyAgenda(POLICY.off);
    const body: any = { ...appointmentBodyNoEmail(), saveProfile: true };
    delete body.answers;
    delete body.healthConsent;
    const res = await book(body);
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toHaveProperty("saveProfile");
    expect(donors.size).toBe(0);
  });

  it("V6: agendar em NOTIFY_ONLY com o par da vítima e excluir por token NÃO apaga o cadastro dela", async () => {
    existing();
    notifyAgenda();
    const body = notifyBody();
    delete body.saveProfile;
    expect((await book(body)).status).toBe(201);
    const row = appointments[0];
    expect(row.confirmedAt).toBeTruthy(); // NOTIFY_ONLY nasce AGENDADO/confirmado, mas sem e-mail verificado
    prismaMock.captacaoAgendamento.findUnique.mockResolvedValue({
      ...row,
      slotStart: new Date(SLOT),
      slotDate: new Date("2026-11-03T00:00:00Z"),
      anonymizedAt: null,
      agenda: { slug: "doacao-sangue", name: "Doação", timezone: "America/Sao_Paulo", instructions: null },
    });
    prismaMock.$queryRaw.mockResolvedValue([{ id: 5 }]);
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoResposta.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoEmailOutbox.updateMany.mockResolvedValue({ count: 0 });
    const res = await post(`/agendamentos/${generateToken()}/excluir`, {});
    expect(res.status).toBe(200);
    expect(donors.get(LK)).toBeTruthy();
    expect(donors.get(LK).name).toBe("Maria Original");
  });

  it("M2: apagar o cadastro (código ERASE) zera save_profile dos pendentes do par; a confirmação posterior não recria", async () => {
    await book(bookBody());
    expect(appointments[0].saveProfile).toBe(true);
    await confirmCreated();
    expect(donors.get(LK)).toBeTruthy();
    // novo agendamento pendente, depois o titular apaga o cadastro
    appointments.length = 0;
    await book(bookBody());
    prismaMock.captacaoAgendamento.findMany.mockImplementation(async () => appointments.filter((a) => a.status === "PENDENTE_CONFIRMACAO" && a.saveProfile));
    prismaMock.captacaoAgendamento.updateMany.mockImplementation(async ({ where, data }: any) => {
      for (const a of appointments) if (where.id?.in?.includes(a.id)) Object.assign(a, data);
      return { count: where.id?.in?.length ?? 0 };
    });
    await post("/doadores/codigo", codeBody("ERASE"));
    expect((await post("/doadores/excluir", { cpf: CPF, email: EMAIL, code: lastCode("ERASE") })).status).toBe(200);
    expect(donors.size).toBe(0);
    expect(appointments[0]).toMatchObject({ saveProfile: false, profileConsentSha256: null });
    await confirmCreated();
    expect(donors.size).toBe(0);
  });

  it("M1: sem data de nascimento, saveProfile => 400 no campo saveProfile (nada gravado)", async () => {
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
      agendaRow({ requiredFields: { cpf: "REQUIRED", phone: "OPTIONAL", birthDate: "OPTIONAL" }, acceptsMinors: false }),
    );
    const body: any = bookBody();
    delete body.donor.birthDate;
    const res = await book(body);
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toHaveProperty("saveProfile");
    expect(appointments).toHaveLength(0);
  });

  it("M1: menor de 18 com saveProfile (e autorização do responsável) agenda mas não guarda a intenção", async () => {
    const body: any = bookBody({ guardianConsent: true }, { birthDate: "2015-01-01" });
    prismaMock.captacaoAgenda.findUnique.mockResolvedValue(
      agendaRow({ requiredFields: { cpf: "REQUIRED", birthDate: "REQUIRED" }, acceptsMinors: true }),
    );
    await book(body);
    if (appointments[0]) expect(appointments[0].saveProfile).toBe(false);
    expect(donors.size).toBe(0);
  });
});

const FRONT_FILE = join(process.cwd(), "..", "SGAFront", "src", "shared", "captacao.ts");

// Contrato real: as RESPOSTAS das rotas passam pelos schemas do front (que o serviço público usa para validar).
describe.skipIf(!existsSync(FRONT_FILE))("contrato com o front: respostas reais das rotas passam nos schemas do espelho", () => {
  let front: any;
  beforeAll(async () => {
    front = await import(/* @vite-ignore */ pathToFileURL(FRONT_FILE).href);
  });

  it("GET agenda (donorProfileEnabled true/false), 202, verificar e excluir", async () => {
    const on = await (await request("GET", "/agendas/doacao-sangue")).json();
    expect(front.PublicAgendaSchema.safeParse(on).success).toBe(true);
    expect(on.donorProfileEnabled).toBe(true);

    await book(bookBody());
    await confirmCreated();
    const req = await post("/doadores/codigo", codeBody("PREFILL"));
    expect(front.DonorCodeResponseSchema.safeParse(await req.json()).success).toBe(true);
    const code = lastCode("PREFILL");
    const verified = await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code });
    const parsed = front.DonorVerifyResponseSchema.safeParse(await verified.json());
    expect(parsed.success).toBe(true);
    expect(parsed.data.donor).toEqual({ name: "Maria Silva", phone: PHONE, birthDate: "1990-05-01" });

    await post("/doadores/codigo", codeBody("ERASE"));
    const erased = await post("/doadores/excluir", { cpf: CPF, email: EMAIL, code: lastCode("ERASE") });
    expect(front.DonorEraseProfileResponseSchema.safeParse(await erased.json()).success).toBe(true);

    delete process.env.CAPTACAO_DONOR_KEY;
    const off = await (await request("GET", "/agendas/doacao-sangue")).json();
    expect(front.PublicAgendaSchema.safeParse(off).success).toBe(true);
    expect(off.donorProfileEnabled).toBe(false);
  });

  it("os corpos que o front envia (CPF só dígitos, e-mail aparado, código de 6 dígitos) passam no schema do front E na rota", async () => {
    const reqBody = { cpf: CPF, email: EMAIL, purpose: "PREFILL", captchaToken: "t" };
    expect(front.DonorCodeRequestSchema.safeParse(reqBody).success).toBe(true);
    expect((await post("/doadores/codigo", reqBody)).status).toBe(202);
    const verifyBody = { cpf: CPF, email: EMAIL, code: "000000" };
    expect(front.DonorCodeVerifySchema.safeParse(verifyBody).success).toBe(true);
    expect((await post("/doadores/verificar", verifyBody)).status).toBe(400); // INVALID_CODE, não 400 de validação
    const res = await post("/doadores/verificar", verifyBody);
    expect((await res.json()).code).toBe("INVALID_CODE");
  });
});

describe("recurso desligado (sem CAPTACAO_DONOR_KEY)", () => {
  it("agendar com saveProfile => 400; /doadores/* => 503; agendar sem saveProfile continua funcionando", async () => {
    delete process.env.CAPTACAO_DONOR_KEY;
    expect((await book(bookBody())).status).toBe(400);
    expect((await post("/doadores/codigo", codeBody("PREFILL"))).status).toBe(503);
    expect((await post("/doadores/verificar", { cpf: CPF, email: EMAIL, code: "123456" })).status).toBe(503);
    expect((await post("/doadores/excluir", { cpf: CPF, email: EMAIL, code: "123456" })).status).toBe(503);
    expect((await book(bookBody({ saveProfile: undefined }))).status).toBe(201);
  });

  it("a chave sumiu entre o agendamento e a confirmação: a confirmação funciona e não grava (falha silenciosa e segura)", async () => {
    await book(bookBody());
    delete process.env.CAPTACAO_DONOR_KEY;
    expect((await confirmCreated()).status).toBe(200);
    expect(donors.size).toBe(0);
  });
});
