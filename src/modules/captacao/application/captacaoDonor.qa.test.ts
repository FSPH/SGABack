import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPrismaMock } from "../../../test/prismaMock.ts";
import { NOW, PEPPER } from "../../../test/captacaoFixtures.ts";

/**
 * Revisão de QA do cadastro de doador (complementa captacaoDonor.test.ts): cifra com IV único e integridade,
 * borda de maioridade, minimização (nada de saúde/responsável), invalidação do código anterior e CONCORRÊNCIA do
 * contador de tentativas contra uma tabela de códigos simulada com a atomicidade do UPDATE ... WHERE.
 */
let prismaMock: any = createPrismaMock();
vi.mock("../../../platform/db/prisma.ts", () => ({ db: () => prismaMock }));
vi.mock("../infra/emailWorker.ts", () => ({ notifyEmailQueued: vi.fn() }));

const donor = await import("./captacaoDonor.ts");
const { createCaptacaoHasher } = await import("../infra/captacaoToken.ts");
const { setTransport } = await import("../../../platform/mail/mailer.ts");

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
  donorBirthDate: "1990-05-01" as Date | string | null,
  guardianConsentAt: null as Date | null,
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

describe("cifra: IV único, versão e integridade", () => {
  it("o mesmo texto cifrado várias vezes gera tokens e IVs diferentes; todos decifram", () => {
    const c = donor.createDonorCipher(KEY);
    const tokens = Array.from({ length: 200 }, () => c.encrypt(CPF, "k:cpf"));
    expect(new Set(tokens).size).toBe(200);
    const ivs = tokens.map((t) => Buffer.from(t.split(".")[1], "base64url").subarray(0, 12).toString("hex"));
    expect(new Set(ivs).size).toBe(200);
    for (const t of tokens.slice(0, 5)) expect(c.decrypt(t, "k:cpf")).toBe(CPF);
    expect(tokens[0]).toMatch(/^v1\./);
    expect(tokens[0]).not.toContain(CPF);
  });

  it("adulterar IV, tag ou corpo, trocar a versão ou truncar => falha (GCM autentica)", () => {
    const c = donor.createDonorCipher(KEY);
    const raw = Buffer.from(c.encrypt("11999998888", "k:phone").split(".")[1], "base64url");
    for (const i of [0, 11, 12, 27, 28, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[i] ^= 0x01;
      expect(() => c.decrypt(`v1.${bad.toString("base64url")}`, "k:phone"), `byte ${i}`).toThrow();
    }
    expect(() => c.decrypt(`v2.${raw.toString("base64url")}`, "k:phone")).toThrow();
    expect(() => c.decrypt(`v1.${raw.subarray(0, 20).toString("base64url")}`, "k:phone")).toThrow();
    expect(() => c.decrypt("", "k:phone")).toThrow();
  });

  it("o AAD amarra o valor ao cadastro e ao campo: não dá para transplantar a cifra de outra linha", () => {
    const c = donor.createDonorCipher(KEY);
    const lkA = hasher.donorLookupKey(CPF, EMAIL);
    const lkB = hasher.donorLookupKey(CPF, "outra@example.com");
    const t = c.encrypt("11999998888", `${lkA}:phone`);
    expect(() => c.decrypt(t, `${lkB}:phone`)).toThrow();
    expect(() => c.decrypt(t, `${lkA}:birthDate`)).toThrow();
  });

  it("segredo com espaços nas pontas deriva a mesma chave (trim)", () => {
    const a = donor.createDonorCipher(KEY);
    const b = donor.createDonorCipher(`  ${KEY}  `);
    expect(b.decrypt(a.encrypt("x", "aad"), "aad")).toBe("x");
  });
});

describe("elegibilidade: borda de maioridade e dados mínimos", () => {
  const today = NOW.toISOString().slice(0, 10);
  const yearsAgo = (years: number, dayShift = 0) => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCFullYear(d.getUTCFullYear() - years);
    d.setUTCDate(d.getUTCDate() + dayShift);
    return d.toISOString().slice(0, 10);
  };

  it("faz 18 anos hoje => elegível; falta 1 dia => não; Date do banco vale igual a string", () => {
    expect(donor.profileEligible(src({ donorBirthDate: yearsAgo(18) }), NOW)).toBe(true);
    expect(donor.profileEligible(src({ donorBirthDate: yearsAgo(18, 1) }), NOW)).toBe(false);
    expect(donor.profileEligible(src({ donorBirthDate: new Date(`${yearsAgo(18, 1)}T00:00:00Z`) }), NOW)).toBe(false);
    expect(donor.profileEligible(src({ donorBirthDate: new Date(`${yearsAgo(40)}T00:00:00Z`) }), NOW)).toBe(true);
  });

  it("nascimento no futuro (dado absurdo) não habilita cadastro", () => {
    expect(donor.profileEligible(src({ donorBirthDate: yearsAgo(-1) }), NOW)).toBe(false);
  });

  it("sem nascimento: NÃO elegível (M2: idade desconhecida não grava); sem nome, sem comprovante ou sem caixa: não", () => {
    expect(donor.profileEligible(src({ donorBirthDate: null }), NOW)).toBe(false);
    expect(donor.profileEligible(src({ donorName: "" }), NOW)).toBe(false);
    expect(donor.profileEligible(src({ profileConsentSha256: null }), NOW)).toBe(false);
    expect(donor.profileEligible(src({ saveProfile: false }), NOW)).toBe(false);
  });

  it("autorização do responsável preenchida nunca grava, mesmo com nascimento adulto; 17 anos nunca grava", async () => {
    expect(await donor.saveProfileFromAppointment(prismaMock, src({ guardianConsentAt: NOW, donorBirthDate: "1980-01-01" }), NOW)).toBe(false);
    expect(await donor.saveProfileFromAppointment(prismaMock, src({ donorBirthDate: yearsAgo(17) }), NOW)).toBe(false);
    expect(prismaMock.captacaoDoador.upsert).not.toHaveBeenCalled();
    expect(prismaMock.captacaoAuditLog.createMany).not.toHaveBeenCalled();
  });
});

describe("minimização: o cadastro não carrega saúde, respostas nem responsável", () => {
  it("só as colunas permitidas chegam ao banco, mesmo que a origem traga campos extras", async () => {
    const dirty = src({
      answers: { peso: 70, tatuagem: true },
      healthConsent: true,
      guardianName: "Pai Silva",
      guardianCpf: "11144477735",
      questionarioId: 4,
      respostas: [{ pergunta: "doenca", valor: "sim" }],
    });
    expect(await donor.saveProfileFromAppointment(prismaMock, dirty, NOW)).toBe(true);
    const arg = prismaMock.captacaoDoador.upsert.mock.calls[0][0];
    const allowed = ["birthDateEnc", "cpfEnc", "email", "name", "phoneEnc", "profileConsentAt", "profileConsentSha256"];
    expect(Object.keys(arg.update).sort()).toEqual(allowed);
    expect(Object.keys(arg.create).sort()).toEqual([...allowed, "empresaOperadoraId", "lookupKey"].sort());
    const wire = JSON.stringify(arg);
    for (const leak of ["peso", "tatuagem", "doenca", "Pai Silva", "11144477735", "answers", "guardian"]) expect(wire).not.toContain(leak);
    expect(prismaMock.captacaoResposta.create).not.toHaveBeenCalled();
  });

  it("opcionais ausentes ficam null; a data é cifrada como YYYY-MM-DD e o CPF decifra com o AAD do campo", async () => {
    await donor.saveProfileFromAppointment(prismaMock, src({ donorPhone: null, donorBirthDate: new Date("1990-05-01T00:00:00Z") }), NOW);
    const { create } = prismaMock.captacaoDoador.upsert.mock.calls[0][0];
    const lk = hasher.donorLookupKey(CPF, EMAIL);
    const cipher = donor.createDonorCipher(KEY);
    expect(create.phoneEnc).toBeNull();
    expect(create.lookupKey).toBe(lk);
    expect(cipher.decrypt(create.birthDateEnc, `${lk}:birthDate`)).toBe("1990-05-01");
    expect(cipher.decrypt(create.cpfEnc, `${lk}:cpf`)).toBe(CPF);
    expect(CPF).toHaveLength(11);
  });

  it("a verificação devolve exatamente {name, phone, birthDate} (nunca CPF, e-mail ou id)", async () => {
    const cipher = donor.createDonorCipher(KEY);
    const lk = hasher.donorLookupKey(CPF, EMAIL);
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({
      id: 3, lookupKey: lk, name: "Maria Silva", email: EMAIL, cpfEnc: cipher.encrypt(CPF, `${lk}:cpf`), phoneEnc: null, birthDateEnc: null,
    });
    prismaMock.captacaoDoadorCodigo.findFirst.mockResolvedValue({ id: 7, codeHash: hasher.donorCodeHash(3, "PREFILL", "123456") });
    prismaMock.captacaoDoadorCodigo.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoDoador.update.mockResolvedValue({ id: 3 });
    const out = await donor.verifyDonorCode({ cpf: CPF, email: EMAIL, code: "123456" }, NOW);
    expect(Object.keys(out).sort()).toEqual(["birthDate", "name", "phone"]);
    expect(out).toEqual({ name: "Maria Silva", phone: null, birthDate: null });
  });
});

describe("código: geração e HMAC amarrado", () => {
  it("6 dígitos (com zeros à esquerda), bem distribuídos; HMAC muda com cadastro, finalidade e código", () => {
    const codes = Array.from({ length: 3000 }, () => donor.generateDonorCode());
    expect(codes.every((c) => /^\d{6}$/.test(c))).toBe(true);
    expect(new Set(codes).size).toBeGreaterThan(2900);
    const base = hasher.donorCodeHash(3, "PREFILL", "123456");
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    expect(base).not.toBe(hasher.donorCodeHash(4, "PREFILL", "123456"));
    expect(base).not.toBe(hasher.donorCodeHash(3, "ERASE", "123456"));
    expect(base).not.toBe(hasher.donorCodeHash(3, "PREFILL", "123457"));
  });
});

describe("invalidação do código anterior", () => {
  const ctx = { ipHash: "ip1", now: NOW };

  it("novo pedido fecha os códigos abertos da MESMA finalidade ANTES de criar o novo", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, email: EMAIL });
    await donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, ctx);
    const close = prismaMock.captacaoDoadorCodigo.updateMany;
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.calls[0][0]).toEqual({ where: { donorId: 3, purpose: "PREFILL", usedAt: null }, data: { usedAt: NOW } });
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.captacaoDoadorCodigo.create.mock.invocationCallOrder[0]);
  });

  it("pedido ERASE só fecha/cria código ERASE (não derruba o PREFILL em aberto)", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, email: EMAIL });
    await donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "ERASE" }, ctx);
    expect(prismaMock.captacaoDoadorCodigo.updateMany.mock.calls[0][0].where.purpose).toBe("ERASE");
    expect(prismaMock.captacaoDoadorCodigo.create.mock.calls[0][0].data.purpose).toBe("ERASE");
  });

  it("par sem cadastro não mexe em nenhum código", async () => {
    prismaMock.captacaoDoador.findUnique.mockResolvedValue(null);
    await donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, ctx);
    expect(prismaMock.captacaoDoadorCodigo.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.captacaoDoadorCodigo.create).not.toHaveBeenCalled();
  });

  it("estado simulado: pedir de novo mata o código antigo (mesmo certo) e só o novo vale", async () => {
    const rows: any[] = [];
    let seq = 0;
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({
      id: 3, email: EMAIL, lookupKey: hasher.donorLookupKey(CPF, EMAIL), name: "Maria", phoneEnc: null, birthDateEnc: null,
    });
    prismaMock.captacaoDoador.update.mockResolvedValue({ id: 3 });
    prismaMock.captacaoDoadorCodigo.create.mockImplementation(async ({ data }: any) => {
      rows.push({ id: ++seq, attempts: 0, usedAt: null, ...data });
      return { id: seq };
    });
    prismaMock.captacaoDoadorCodigo.updateMany.mockImplementation(async ({ where, data }: any) => {
      let n = 0;
      for (const r of rows) {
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
    prismaMock.captacaoDoadorCodigo.findFirst.mockImplementation(async ({ where }: any) => {
      const open = rows.filter(
        (r) => r.donorId === where.donorId && r.purpose === where.purpose && r.usedAt === null && r.expiresAt > where.expiresAt.gt && r.attempts < where.attempts.lt,
      );
      const last = open.at(-1);
      return last ? { id: last.id, codeHash: last.codeHash } : null;
    });
    const sent: string[] = [];
    prismaMock.captacaoEmailOutbox.create.mockImplementation(async ({ data }: any) => {
      sent.push(/(\d{6})/.exec(data.textBody)![1]);
      return { id: sent.length, status: "PENDING" };
    });
    await donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, ctx);
    await donor.requestDonorCode({ cpf: CPF, email: EMAIL, purpose: "PREFILL" }, ctx);
    const [first, second] = sent;
    expect(rows).toHaveLength(2);
    expect(rows[0].usedAt).toEqual(NOW);
    expect(rows[1].usedAt).toBeNull();
    // Colisão de sorteio (1 em 1e6) tornaria o código antigo igual ao novo: só então a asserção negativa não se aplica.
    if (first !== second) await expect(donor.verifyDonorCode({ cpf: CPF, email: EMAIL, code: first }, NOW)).rejects.toMatchObject({ code: "INVALID_CODE" });
    await expect(donor.verifyDonorCode({ cpf: CPF, email: EMAIL, code: second }, NOW)).resolves.toMatchObject({ name: "Maria" });
  });

  it("validade: aceito 1 ms antes de vencer; no instante exato e depois, não", async () => {
    const lk = hasher.donorLookupKey(CPF, EMAIL);
    const hash = hasher.donorCodeHash(3, "PREFILL", "123456");
    prismaMock.captacaoDoador.findUnique.mockResolvedValue({ id: 3, lookupKey: lk, name: "M", phoneEnc: null, birthDateEnc: null });
    const expires = new Date(NOW.getTime() + 10 * 60_000);
    prismaMock.captacaoDoadorCodigo.findFirst.mockImplementation(async ({ where }: any) => (expires > where.expiresAt.gt ? { id: 7, codeHash: hash } : null));
    prismaMock.captacaoDoadorCodigo.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.captacaoDoador.update.mockResolvedValue({ id: 3 });
    const at = (ms: number) => donor.verifyDonorCode({ cpf: CPF, email: EMAIL, code: "123456" }, new Date(expires.getTime() + ms));
    await expect(at(-1)).resolves.toBeTruthy();
    await expect(at(0)).rejects.toMatchObject({ code: "INVALID_CODE" });
    await expect(at(1)).rejects.toMatchObject({ code: "INVALID_CODE" });
  });
});

describe("contador de tentativas: atomicidade e concorrência", () => {
  const lk = hasher.donorLookupKey(CPF, EMAIL);
  const goodHash = hasher.donorCodeHash(3, "PREFILL", "123456");
  type Row = { id: number; codeHash: string; attempts: number; usedAt: Date | null; expiresAt: Date };
  let row: Row;
  let updates: { kind: "attempt" | "used"; count: number }[];

  /** Banco simulado: cada UPDATE ... WHERE é atômico (checa e altera num passo); leituras e escritas intercalam entre chamadas. */
  function fakeCodeTable() {
    row = { id: 7, codeHash: goodHash, attempts: 0, usedAt: null, expiresAt: new Date(NOW.getTime() + 600_000) };
    updates = [];
    prismaMock.captacaoDoador.findUnique.mockImplementation(async () => {
      await Promise.resolve();
      return { id: 3, lookupKey: lk, name: "Maria", phoneEnc: null, birthDateEnc: null };
    });
    prismaMock.captacaoDoador.update.mockResolvedValue({ id: 3 });
    prismaMock.captacaoDoadorCodigo.findFirst.mockImplementation(async ({ where }: any) => {
      await Promise.resolve();
      const open = row.usedAt === null && row.expiresAt > where.expiresAt.gt && row.attempts < where.attempts.lt;
      return open ? { id: row.id, codeHash: row.codeHash } : null;
    });
    prismaMock.captacaoDoadorCodigo.updateMany.mockImplementation(async ({ where, data }: any) => {
      await Promise.resolve();
      if (data.attempts) {
        const ok = row.usedAt === null && row.attempts < where.attempts.lt;
        if (ok) row.attempts += data.attempts.increment;
        updates.push({ kind: "attempt", count: ok ? 1 : 0 });
        return { count: ok ? 1 : 0 };
      }
      const ok = row.usedAt === null;
      if (ok) row.usedAt = data.usedAt;
      updates.push({ kind: "used", count: ok ? 1 : 0 });
      return { count: ok ? 1 : 0 };
    });
  }
  const verify = (code: string) => donor.verifyDonorCode({ cpf: CPF, email: EMAIL, code }, NOW);
  beforeEach(fakeCodeTable);

  it("a tentativa é contada ANTES da comparação e persiste no erro (a transação confirma; rollback devolveria a tentativa)", async () => {
    const outcome: string[] = [];
    const real = prismaMock.$transaction;
    prismaMock.$transaction = vi.fn(async (cb: any) => {
      try {
        const r = await real(cb);
        outcome.push("commit");
        return r;
      } catch (e) {
        outcome.push("rollback");
        throw e;
      }
    });
    await expect(verify("000000")).rejects.toMatchObject({ code: "INVALID_CODE" });
    expect(row.attempts).toBe(1);
    expect(outcome).toEqual(["commit"]);
    await expect(verify("123456")).resolves.toMatchObject({ name: "Maria" });
    expect(row.attempts).toBe(2);
  });

  it("12 palpites errados em paralelo: só 5 contam; depois disso nem o código CERTO passa (sem brute force)", async () => {
    const wrong = Array.from({ length: 12 }, (_, i) => String(i).padStart(6, "0"));
    const res = await Promise.allSettled(wrong.map(verify));
    expect(res.every((r) => r.status === "rejected")).toBe(true);
    expect(row.attempts).toBe(5);
    expect(updates.filter((u) => u.kind === "attempt" && u.count === 1)).toHaveLength(5);
    await expect(verify("123456")).rejects.toMatchObject({ code: "INVALID_CODE" });
    expect(row.usedAt).toBeNull();
    expect(row.attempts).toBe(5);
  });

  it("corrida entre palpites e o código certo: contador nunca passa de 5 e quem perde recebe INVALID_CODE", async () => {
    const calls = [...Array.from({ length: 6 }, (_, i) => `00000${i}`), "123456", "123456"];
    const res = await Promise.allSettled(calls.map(verify));
    expect(row.attempts).toBeLessThanOrEqual(5);
    expect(res.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
    for (const r of res) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "INVALID_CODE" });
  });

  it("uso único sob concorrência: dois pedidos corretos simultâneos => um recebe os dados, o outro INVALID_CODE", async () => {
    const res = await Promise.allSettled([verify("123456"), verify("123456")]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 400, code: "INVALID_CODE" });
    expect(row.usedAt).toEqual(NOW);
    await expect(verify("123456")).rejects.toMatchObject({ code: "INVALID_CODE" });
  });

  it("exclusão com código: dois ERASE simultâneos apagam uma vez só", async () => {
    row.codeHash = hasher.donorCodeHash(3, "ERASE", "123456");
    prismaMock.captacaoDoador.deleteMany.mockResolvedValue({ count: 1 });
    const res = await Promise.allSettled([1, 2].map(() => donor.eraseDonorWithCode({ cpf: CPF, email: EMAIL, code: "123456" }, NOW)));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(prismaMock.captacaoDoador.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("ERASE aceito mas cadastro já apagado (0 linhas) => INVALID_CODE, sem auditar exclusão", async () => {
    row.codeHash = hasher.donorCodeHash(3, "ERASE", "123456");
    prismaMock.captacaoDoador.deleteMany.mockResolvedValue({ count: 0 });
    await expect(donor.eraseDonorWithCode({ cpf: CPF, email: EMAIL, code: "123456" }, NOW)).rejects.toMatchObject({ code: "INVALID_CODE" });
    expect(prismaMock.captacaoAuditLog.createMany).not.toHaveBeenCalled();
  });
});
