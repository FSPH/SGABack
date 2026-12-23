import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const createTransport = vi.fn();
vi.mock("nodemailer", () => ({ default: { createTransport: (...args: unknown[]) => createTransport(...args) } }));

const { MailerConfigError, createSmtpTransport, getTransport, isMailerEnabled, loadSmtpConfig, setTransport } = await import(
  "./mailer.ts"
);

const SMTP_KEYS = ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of SMTP_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  setTransport(undefined);
  createTransport.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of SMTP_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setTransport(undefined);
  vi.restoreAllMocks();
});

describe("loadSmtpConfig", () => {
  it("sem SMTP_HOST => null (desabilitado)", () => {
    expect(loadSmtpConfig({})).toBeNull();
    expect(loadSmtpConfig({ SMTP_HOST: "  " })).toBeNull();
  });

  it("config completa, com defaults (porta 587, secure false)", () => {
    expect(loadSmtpConfig({ SMTP_HOST: "smtp.example", SMTP_FROM: "Hemo <no-reply@example.com>" })).toEqual({
      host: "smtp.example",
      port: 587,
      secure: false,
      from: "Hemo <no-reply@example.com>",
    });
    expect(
      loadSmtpConfig({
        SMTP_HOST: "smtp.example",
        SMTP_PORT: "465",
        SMTP_SECURE: "true",
        SMTP_USER: "u",
        SMTP_PASS: "p",
        SMTP_FROM: "a@b.c",
      }),
    ).toEqual({ host: "smtp.example", port: 465, secure: true, auth: { user: "u", pass: "p" }, from: "a@b.c" });
  });

  it("inválida => MailerConfigError só com os NOMES das variáveis (nunca os valores)", () => {
    const bad = () =>
      loadSmtpConfig({ SMTP_HOST: "smtp.example", SMTP_PORT: "99999", SMTP_SECURE: "talvez", SMTP_USER: "u", SMTP_FROM: "segredo-sem-arroba" });
    expect(bad).toThrow(MailerConfigError);
    try {
      bad();
    } catch (e) {
      const err = e as InstanceType<typeof MailerConfigError>;
      expect(err.variables.sort()).toEqual(["SMTP_FROM", "SMTP_PORT", "SMTP_SECURE"]);
      expect(err.message).not.toContain("segredo");
    }
    // Usuário sem senha (ou o contrário)
    expect(() => loadSmtpConfig({ SMTP_HOST: "smtp.example", SMTP_USER: "u", SMTP_FROM: "a@b.c" })).toThrow(/SMTP_PASS/);
    expect(() => loadSmtpConfig({ SMTP_HOST: "smtp.example\r\nX: y", SMTP_FROM: "a@b.c" })).toThrow(MailerConfigError);
    expect(() => loadSmtpConfig({ SMTP_HOST: "smtp.example", SMTP_FROM: "a@b.c\r\nBcc: x@y.z" })).toThrow(MailerConfigError);
  });
});

describe("createSmtpTransport (adapter nodemailer)", () => {
  it("cria o transporte com timeouts e envia com o remetente configurado, cabeçalhos sem CR/LF", async () => {
    const sendMail = vi.fn(async () => ({}));
    const factory = vi.fn(() => ({ sendMail }));
    const t = createSmtpTransport({ host: "h", port: 25, secure: false, auth: { user: "u", pass: "p" }, from: "f@x.y" }, factory);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ host: "h", port: 25, secure: false, auth: { user: "u", pass: "p" }, socketTimeout: 20_000 }));
    // Sem TLS direto: STARTTLS obrigatório (nunca texto puro) e TLS >= 1.2
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ requireTLS: true, tls: { minVersion: "TLSv1.2" } }));
    await t.send({ to: "a@b.c\r\nBcc: z@z.z", subject: "Oi\nBcc: z@z.z", text: "t", html: "<p>h</p>" });
    expect(sendMail).toHaveBeenCalledWith({ from: "f@x.y", to: "a@b.c Bcc: z@z.z", subject: "Oi Bcc: z@z.z", text: "t", html: "<p>h</p>" });
    const attachments = [{ filename: "a.png", path: "/x/a.png", cid: "a@x" }];
    await t.send({ to: "a@b.c", subject: "s", text: "t", html: "h", attachments });
    expect(sendMail).toHaveBeenLastCalledWith(expect.objectContaining({ attachments }));
  });

  it("propaga a falha do SMTP (o worker decide o retry)", async () => {
    const t = createSmtpTransport({ host: "h", port: 25, secure: false, from: "f@x.y" }, () => ({
      sendMail: async () => {
        throw Object.assign(new Error("boom"), { code: "ECONNECTION" });
      },
    }));
    await expect(t.send({ to: "a@b.c", subject: "s", text: "t", html: "h" })).rejects.toMatchObject({ code: "ECONNECTION" });
  });
});

describe("getTransport / setTransport", () => {
  it("sem SMTP_HOST: desabilitado com UM único aviso", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(getTransport()).toBeNull();
    expect(isMailerEnabled()).toBe(false);
    expect(getTransport()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("config inválida: desabilitado com erro único, sem valores no log", () => {
    process.env.SMTP_HOST = "smtp.example";
    process.env.SMTP_FROM = "segredo-sem-arroba";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(getTransport()).toBeNull();
    expect(getTransport()).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.flat().join(" ")).not.toContain("segredo");
  });

  it("com SMTP_HOST: usa o nodemailer (resolvido uma vez)", async () => {
    process.env.SMTP_HOST = "smtp.example";
    process.env.SMTP_FROM = "a@b.c";
    const sendMail = vi.fn(async () => ({}));
    createTransport.mockReturnValue({ sendMail });
    const t = getTransport();
    expect(t).not.toBeNull();
    expect(getTransport()).toBe(t);
    expect(createTransport).toHaveBeenCalledTimes(1);
    await t!.send({ to: "x@y.z", subject: "s", text: "t", html: "h" });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: "a@b.c", to: "x@y.z" }));
  });

  it("setTransport força um fake ou o desabilitado; undefined volta ao env", () => {
    const fake = { send: vi.fn(async () => {}) };
    setTransport(fake);
    expect(getTransport()).toBe(fake);
    setTransport(null);
    expect(isMailerEnabled()).toBe(false);
    process.env.SMTP_HOST = "smtp.example";
    process.env.SMTP_FROM = "a@b.c";
    createTransport.mockReturnValue({ sendMail: vi.fn() });
    setTransport(undefined);
    expect(isMailerEnabled()).toBe(true);
  });
});

describe("TLS do transporte", () => {
  it("TLS direto (secure, 465): sem requireTLS (já é TLS) e mínimo TLS 1.2", () => {
    const factory = vi.fn(() => ({ sendMail: vi.fn() }));
    createSmtpTransport({ host: "h", port: 465, secure: true, from: "f@x.y" }, factory);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ secure: true, requireTLS: false, tls: { minVersion: "TLSv1.2" } }));
  });
});
