import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";
import { NOW, PEPPER } from "../../../test/captacaoFixtures.ts";

let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const donor = await import("./captacaoDonor.ts");
const { createCaptacaoHasher } = await import("../infra/captacaoToken.ts");
const { setTransport } = await import("../../../platform/mail/mailer.ts");
const { renderDonorRecoveryCode } = await import("../infra/emailTemplates.ts");

const KEY = "k".repeat(40);
const CPF = "52998224725";
const EMAIL = "maria@example.com";
const hasher = createCaptacaoHasher(PEPPER);
const src = (o: Record<string, unknown> = {}) => ({
  saveProfile: true,
  profileConsentSha256: "a".repeat(64),
  donorName: "Maria Silva",
  donorEmail: EMAIL,
  donorCpf: CPF,
  donorPhone: "11999998888",
  donorBirthDate: "1990-05-01",
  guardianConsentAt: null,
  ...o,
});

beforeEach(() => {
  prismaMock = createPrismaMock();
  process.env.CAPTACAO_PEPPER = PEPPER;
  process.env.CAPTACAO_DONOR_KEY = KEY;
  setTransport({ send: vi.fn(async () => {}) });
  prismaMock.captacaoDoador.upsert.mockResolvedValue({ id: 3 });
  prismaMock.captacaoEmailOutbox.create.mockResolvedValue({ id: 9, status: "PENDING" });
  prismaMock.captacaoEmailQuota.count.mockResolvedValue(0);
  prismaMock.captacaoEmailQuota.create.mockResolvedValue({ id: 1 });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.CAPTACAO_DONOR_KEY;
  setTransport(undefined);
  vi.restoreAllMocks();
});

describe("lookup_key e cifra", () => {
  it("lookup_key é do PAR CPF + e-mail canônico", () => {
    const k = hasher.donorLookupKey(CPF, EMAIL);
    expect(k).toBe(hasher.donorLookupKey("529.982.247-25", "Maria+x@Example.com"));
    expect(k).not.toBe(hasher.donorLookupKey(CPF, "outra@example.com"));
    expect(k).not.toBe(hasher.personKey({ cpf: CPF }));
  });

  it("roundtrip, chave errada, AAD errado e recurso desligado", () => {
    const c = donor.createDonorCipher(KEY);
    const t = c.encrypt("11999998888", "k:phone");
    expect(t).not.toContain("11999998888");
    expect(c.decrypt(t, "k:phone")).toBe("11999998888");
    expect(() => donor.createDonorCipher("z".repeat(40)).decrypt(t, "k:phone")).toThrow();
    expect(() => c.decrypt(t, "k:cpf")).toThrow();
    expect(() => donor.createDonorCipher(undefined)).toThrow(expect.objectContaining({ status: 503 }));
    expect(() => donor.createDonorCipher("curta")).toThrow(expect.objectContaining({ status: 503 }));
  });
});

describe("gravação a partir do agendamento", () => {
  it("grava cifrado, sem CPF/telefone em claro, e audita sem PII", async () => {
    expect(await donor.saveProfileFromAppointment(prismaMock, src(), NOW)).toBe(true);
    const arg = prismaMock.captacaoDoador.upsert.mock.calls[0][0];
    expect(arg.create.cpfEnc).not.toContain(CPF);
    expect(arg.create.phoneEnc).not.toContain("11999998888");
    expect(arg.update).toEqual(expect.objectContaining({ name: "Maria Silva" }));
    const audit = JSON.stringify(prismaMock.captacaoAuditLog.createMany.mock.calls);
    expect(audit).toContain("DONOR_PROFILE_SAVE");
    expect(audit).not.toContain(CPF);
    expect(audit).not.toContain(EMAIL);
  });

  it("não grava: sem caixa, menor, sem data de nascimento, responsável, sem CPF, sem e-mail, recurso desligado", async () => {
    for (const o of [
      { saveProfile: false },
      { donorBirthDate: "2015-01-01" },
      { donorBirthDate: null },
      { guardianConsentAt: NOW },
      { donorCpf: null },
      { donorEmail: null },
    ]) {
      expect(await donor.saveProfileFromAppointment(prismaMock, src(o), NOW)).toBe(false);
    }
    delete process.env.CAPTACAO_DONOR_KEY;
    expect(await donor.saveProfileFromAppointment(prismaMock, src(), NOW)).toBe(false);
    expect(prismaMock.captacaoDoador.upsert).not.toHaveBeenCalled();
  });
});

describe("pedido de código", () => {
  const ctx = { ipHash: "ip1", now: NOW };
  const req = () => donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, ctx);

  it("sem cadastro: não lança, não grava código nem e-mail, mas gasta o orçamento (mesmo trabalho)", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue(null);
    await expect(req()).resolves.toBeUndefined();
    expect(prismaMock.captacaoDoadorCodigo.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailQuota.create).toHaveBeenCalledTimes(1);
  });

  it("com cadastro: guarda só o HMAC (expira em 10 min) e enfileira o e-mail só com o código", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, email: EMAIL });
    await req();
    const c = prismaMock.captacaoDoadorCodigo.create.mock.calls[0][0].data;
    expect(c.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(c.expiresAt).toEqual(new Date(NOW.getTime() + 10 * 60_000));
    expect(prismaMock.captacaoDoadorCodigo.updateMany).toHaveBeenCalled();
    const mail = prismaMock.captacaoEmailOutbox.create.mock.calls[0][0].data;
    expect(mail).toMatchObject({ kind: "DONOR_RECOVERY_CODE", agendamentoId: null, toEmail: EMAIL, status: "PENDING" });
    const code = /(\d{6})/.exec(mail.textBody)![1];
    expect(hasher.donorCodeHash(3, "PREFILL", code)).toBe(c.codeHash);
    expect(mail.textBody).not.toMatch(/Maria|CPF/);
  });

  it("teto de e-mail estourado: nada enviado, sem erro", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, email: EMAIL });
    prismaMock.captacaoEmailQuota.count.mockResolvedValue(99);
    await expect(req()).resolves.toBeUndefined();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });

  it("recurso desligado => 503", async () => {
    delete process.env.CAPTACAO_DONOR_KEY;
    await expect(req()).rejects.toMatchObject({ status: 503 });
  });

  it("renderDonorRecoveryCode: só código, validade e aviso", () => {
    const r = renderDonorRecoveryCode({ code: "123456", purpose: "PREFILL", ttlMinutes: 10 });
    expect(r.text).toContain("123456");
    expect(r.text).toContain("10 minutos");
    expect(r.text).toContain("ignore");
    expect(r.text).not.toContain("http");
  });
});

describe("verificação do código", () => {
  const codeHash = hasher.donorCodeHash(3, "PREFILL", "123456");
  const row = () => {
    const cipher = donor.createDonorCipher(KEY);
    const lk = hasher.donorLookupKey(CPF, EMAIL);
    return {
      id: 3,
      lookupKey: lk,
      name: "Maria Silva",
      phoneEnc: cipher.encrypt("11999998888", `${lk}:phone`),
      birthDateEnc: cipher.encrypt("1990-05-01", `${lk}:birthDate`),
    };
  };
  const setup = (open: any, consume = 1, used = 1) => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue(row());
    prismaMock.captacaoDoadorCodigo.findFirst.mockResolvedValue(open);
    prismaMock.captacaoDoadorCodigo.updateMany.mockReset();
    prismaMock.captacaoDoadorCodigo.updateMany.mockResolvedValueOnce({ count: consume }).mockResolvedValueOnce({ count: used });
    prismaMock.captacaoDoador.update.mockResolvedValue({ id: 3 });
  };
  const verify = (code = "123456") => donor.verifyDonorCode({ cpf: CPF, email: EMAIL, code }, NOW);

  it("código certo devolve os dados decifrados, consome e audita", async () => {
    setup({ id: 7, codeHash });
    expect(await verify()).toEqual({ name: "Maria Silva", phone: "11999998888", birthDate: "1990-05-01" });
    expect(prismaMock.captacaoDoadorCodigo.updateMany.mock.calls[1][0].data).toEqual({ usedAt: NOW });
    expect(prismaMock.captacaoDoador.update.mock.calls[0][0].data).toEqual({ lastUsedAt: NOW });
    expect(JSON.stringify(prismaMock.captacaoAuditLog.createMany.mock.calls)).toContain("DONOR_PROFILE_PREFILL");
  });

  it("falhas viram o mesmo INVALID_CODE: errado, sem código aberto, tentativas esgotadas, uso concorrente, sem cadastro", async () => {
    setup({ id: 7, codeHash });
    await expect(verify("000000")).rejects.toMatchObject({ status: 400, code: "INVALID_CODE" });
    setup(null);
    await expect(verify()).rejects.toMatchObject({ code: "INVALID_CODE" });
    setup({ id: 7, codeHash }, 0);
    await expect(verify()).rejects.toMatchObject({ code: "INVALID_CODE" });
    setup({ id: 7, codeHash }, 1, 0);
    await expect(verify()).rejects.toMatchObject({ code: "INVALID_CODE" });
    prismaMock.captacaoDoador.findUnique.mockResolvedValue(null);
    await expect(verify()).rejects.toMatchObject({ code: "INVALID_CODE" });
  });

  it("consulta só códigos abertos da finalidade (não usado, não vencido, < 5 tentativas)", async () => {
    setup({ id: 7, codeHash });
    await verify();
    expect(prismaMock.captacaoDoadorCodigo.findFirst.mock.calls[0][0].where).toEqual({
      donorId: 3,
      purpose: "PREFILL",
      usedAt: null,
      expiresAt: { gt: NOW },
      attempts: { lt: 5 },
    });
    expect(prismaMock.captacaoDoadorCodigo.updateMany.mock.calls[0][0].where).toMatchObject({ usedAt: null, attempts: { lt: 5 } });
  });

  it("código de outra finalidade (HMAC amarrado ao purpose) não apaga o cadastro", async () => {
    setup({ id: 7, codeHash });
    await expect(donor.eraseDonorWithCode({ cpf: CPF, email: EMAIL, code: "123456" }, NOW)).rejects.toMatchObject({ code: "INVALID_CODE" });
    expect(prismaMock.captacaoDoador.deleteMany).not.toHaveBeenCalled();
  });

  it("ERASE correto apaga e audita sem PII", async () => {
    setup({ id: 7, codeHash: hasher.donorCodeHash(3, "ERASE", "123456") });
    prismaMock.captacaoDoador.deleteMany.mockResolvedValue({ count: 1 });
    await donor.eraseDonorWithCode({ cpf: CPF, email: EMAIL, code: "123456" }, NOW);
    expect(prismaMock.captacaoDoador.deleteMany).toHaveBeenCalledWith({ where: { lookupKey: hasher.donorLookupKey(CPF, EMAIL) } });
    const audit = JSON.stringify(prismaMock.captacaoAuditLog.createMany.mock.calls);
    expect(audit).toContain("DONOR_PROFILE_ERASE");
    expect(audit).not.toContain(CPF);
  });
});

describe("exclusão ligada ao agendamento", () => {
  const actor = { by: "ADMIN" as const, userId: 1 };
  const row = (o: Record<string, unknown> = {}) => ({ donorCpf: CPF, donorEmail: EMAIL, saveProfile: true, confirmedAt: NOW, ...o });

  it("apaga o cadastro do par só se o agendamento foi confirmado por e-mail verificado (save_profile + confirmed_at)", async () => {
    prismaMock.captacaoDoador.deleteMany.mockResolvedValue({ count: 1 });
    expect(await donor.eraseProfileOfAppointment(prismaMock, row(), actor, NOW)).toBe(true);
    expect(prismaMock.captacaoDoador.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("V6: agendamento sem confirmação por e-mail (NOTIFY_ONLY/pendente) ou sem CPF/e-mail NÃO toca no cadastro", async () => {
    for (const o of [{ saveProfile: false }, { confirmedAt: null }, { donorCpf: null }, { donorEmail: null }]) {
      expect(await donor.eraseProfileOfAppointment(prismaMock, row(o), actor, NOW)).toBe(false);
    }
    expect(prismaMock.captacaoDoador.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAgendamento.updateMany).not.toHaveBeenCalled();
  });

  it("M2: apagar o cadastro zera a intenção dos PENDENTES do par (e-mail canônico), para a confirmação não recriar", async () => {
    prismaMock.captacaoDoador.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([
      { id: 11, donorEmail: "Maria+x@Example.com" },
      { id: 12, donorEmail: "outra@example.com" },
    ]);
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    await donor.eraseProfile(prismaMock, CPF, EMAIL, actor, NOW);
    expect(prismaMock.captacaoAgendamento.findMany.mock.calls[0][0].where).toEqual({
      status: "PENDENTE_CONFIRMACAO",
      saveProfile: true,
      donorCpf: CPF,
    });
    expect(prismaMock.captacaoAgendamento.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [11] }, status: "PENDENTE_CONFIRMACAO" },
      data: { saveProfile: false, profileConsentSha256: null },
    });
  });

  it("M2: mesmo sem cadastro existente a intenção pendente é revogada", async () => {
    prismaMock.captacaoDoador.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.captacaoAgendamento.findMany.mockResolvedValue([{ id: 11, donorEmail: EMAIL }]);
    prismaMock.captacaoAgendamento.updateMany.mockResolvedValue({ count: 1 });
    expect(await donor.eraseProfile(prismaMock, CPF, EMAIL, actor, NOW)).toBe(false);
    expect(prismaMock.captacaoAgendamento.updateMany).toHaveBeenCalled();
  });
});

describe("M3: teto persistente de tentativas por cadastro (24 h)", () => {
  const ctx = { ipHash: "ip1", now: NOW };
  const over = (n: number) => prismaMock.captacaoDoadorCodigo.aggregate.mockResolvedValue({ _sum: { attempts: n } });

  it("pedido: acima de 15 não emite código nem e-mail (sem erro); no limite ainda emite", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, email: EMAIL });
    over(16);
    await expect(donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, ctx)).resolves.toBeUndefined();
    expect(prismaMock.captacaoDoadorCodigo.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
    expect(prismaMock.captacaoDoadorCodigo.aggregate.mock.calls[0][0].where).toEqual({
      donorId: 3,
      createdAt: { gte: new Date(NOW.getTime() - 24 * 60 * 60_000) },
    });
    over(15);
    await donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, ctx);
    expect(prismaMock.captacaoDoadorCodigo.create).toHaveBeenCalledTimes(1);
  });

  it("verificar/excluir: acima de 15 => INVALID_CODE sem nem consultar o código (mesmo com o código certo)", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, lookupKey: "k", name: "M", phoneEnc: null, birthDateEnc: null });
    prismaMock.captacaoDoadorCodigo.findFirst.mockResolvedValue({ id: 7, codeHash: hasher.donorCodeHash(3, "PREFILL", "123456") });
    over(16);
    await expect(donor.verifyDonorCode({ cpf: CPF, email: EMAIL, code: "123456" }, NOW)).rejects.toMatchObject({ code: "INVALID_CODE" });
    await expect(donor.eraseDonorWithCode({ cpf: CPF, email: EMAIL, code: "123456" }, NOW)).rejects.toMatchObject({ code: "INVALID_CODE" });
    expect(prismaMock.captacaoDoadorCodigo.findFirst).not.toHaveBeenCalled();
  });
});

describe("M5: balde de e-mail próprio para o código de doador", () => {
  it("o pedido grava HMACs do balde donorCode (não os do agendamento) e o teto do agendamento não o bloqueia", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, email: EMAIL });
    // Destinatário já no teto do agendamento (5): conta por hash — só o hash do balde de agendamento está cheio.
    prismaMock.captacaoEmailQuota.count.mockImplementation(async ({ where }: any) =>
      where.recipientHash === hasher.recipientHash(EMAIL) ? 99 : 0,
    );
    await donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, { ipHash: "ip1", now: NOW });
    expect(prismaMock.captacaoEmailOutbox.create).toHaveBeenCalledTimes(1);
    const recorded = prismaMock.captacaoEmailQuota.create.mock.calls[0][0].data;
    expect(recorded.recipientHash).toBe(hasher.donorQuotaHashes(EMAIL, "ip1").recipientHash);
    expect(recorded.recipientHash).not.toBe(hasher.recipientHash(EMAIL));
  });

  it("o balde tem teto próprio por destinatário/dia (CAPTACAO_DONOR_CODE_MAX_PER_RECIPIENT_DAY)", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, email: EMAIL });
    prismaMock.captacaoEmailQuota.count.mockImplementation(async ({ where }: any) =>
      where.recipientHash === hasher.donorQuotaHashes(EMAIL, null).recipientHash ? 5 : 0,
    );
    await donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, { ipHash: "ip1", now: NOW });
    expect(prismaMock.captacaoEmailOutbox.create).not.toHaveBeenCalled();
  });
});
