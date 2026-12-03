import { describe, it, expect, vi } from "vitest";
import {
  generateToken,
  hashToken,
  isWellFormedToken,
  createCaptacaoHasher,
  captacaoHasherFromEnv,
  CaptacaoPepperError,
  CaptacaoIdentityError,
  SHORT_CODE_ALPHABET,
  generateShortCode,
  inviteTokenMatches,
  inviteTokenValid,
  isWellFormedShortCode,
  sameHash,
} from "./captacaoToken.ts";

const PEPPER = "p".repeat(32);

describe("captacaoToken - token do doador", () => {
  it("gera 32 bytes em base64url (43 chars), únicos", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, "base64url")).toHaveLength(32);
    expect(a).not.toBe(b);
    expect(isWellFormedToken(a)).toBe(true);
  });

  it("isWellFormedToken rejeita tamanho/alfabeto errados e não-string", () => {
    expect(isWellFormedToken("a".repeat(42))).toBe(false);
    expect(isWellFormedToken("a".repeat(44))).toBe(false);
    expect(isWellFormedToken("a".repeat(42) + "=")).toBe(false);
    expect(isWellFormedToken("a".repeat(42) + "+")).toBe(false);
    expect(isWellFormedToken(undefined)).toBe(false);
    expect(isWellFormedToken(123)).toBe(false);
  });

  it("hashToken é sha256 hex determinístico e não devolve o token", () => {
    const t = generateToken();
    const h = hashToken(t);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(t)).toBe(h);
    expect(h).not.toContain(t);
    expect(hashToken("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("captacaoToken - hasher (pepper)", () => {
  it("exige pepper com 32+ caracteres", () => {
    expect(() => createCaptacaoHasher(undefined)).toThrow(CaptacaoPepperError);
    expect(() => createCaptacaoHasher("curto")).toThrow(CaptacaoPepperError);
    expect(() => createCaptacaoHasher(PEPPER)).not.toThrow();
  });

  it("personKey usa CPF normalizado quando presente (com ou sem máscara)", () => {
    const h = createCaptacaoHasher(PEPPER);
    const k1 = h.personKey({ cpf: "529.982.247-25", email: "a@x.com" });
    const k2 = h.personKey({ cpf: "52998224725", email: "outro@x.com" });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).not.toContain("52998224725");
  });

  it("sem CPF, personKey usa e-mail normalizado (trim + minúsculas)", () => {
    const h = createCaptacaoHasher(PEPPER);
    expect(h.personKey({ email: "  Doador@Ex.com " })).toBe(h.personKey({ email: "doador@ex.com", cpf: null }));
    expect(h.personKey({ email: "doador@ex.com", cpf: "" })).toBe(h.personKey({ email: "doador@ex.com" }));
    expect(h.personKey({ email: "a@ex.com" })).not.toBe(h.personKey({ email: "b@ex.com" }));
  });

  it("sem CPF e sem e-mail usa o telefone (prefixo phone:, só dígitos); CPF e e-mail têm precedência", () => {
    const h = createCaptacaoHasher(PEPPER);
    const phone = h.personKey({ phone: "(11) 98765-0001" });
    expect(phone).toBe(h.personKey({ phone: "11987650001", email: "" }));
    expect(phone).toMatch(/^[0-9a-f]{64}$/);
    expect(h.personKey({ phone: "11987650001", email: "a@ex.com" })).toBe(h.personKey({ email: "a@ex.com" }));
    expect(h.personKey({ phone: "11987650001", cpf: "52998224725" })).toBe(h.personKey({ cpf: "52998224725" }));
    // espaços de identidade separados: um telefone nunca colide com um e-mail/CPF de mesmos caracteres
    expect(h.personKey({ phone: "52998224725" })).not.toBe(h.personKey({ cpf: "52998224725" }));
  });

  it("sem nenhuma identidade (CPF, e-mail e telefone vazios) lança CaptacaoIdentityError", () => {
    const h = createCaptacaoHasher(PEPPER);
    expect(() => h.personKey({})).toThrow(CaptacaoIdentityError);
    expect(() => h.personKey({ cpf: "", email: "  ", phone: null })).toThrow(CaptacaoIdentityError);
  });

  it("chaves dependem do pepper", () => {
    const a = createCaptacaoHasher(PEPPER).personKey({ email: "d@ex.com" });
    const b = createCaptacaoHasher("q".repeat(32)).personKey({ email: "d@ex.com" });
    expect(a).not.toBe(b);
  });

  it("ipHash é HMAC (não sha256 puro) e nulo para IP vazio", () => {
    const h = createCaptacaoHasher(PEPPER);
    const ip = h.ipHash("203.0.113.7");
    expect(ip).toMatch(/^[0-9a-f]{64}$/);
    expect(ip).not.toBe(hashToken("203.0.113.7"));
    expect(h.ipHash(" 203.0.113.7 ")).toBe(ip);
    expect(h.ipHash("")).toBeNull();
    expect(h.ipHash(null)).toBeNull();
    expect(h.ipHash(undefined)).toBeNull();
  });

  it("ipHash agrupa IPv6 por /64 (IPv4 por /32; IPv4 mapeado = IPv4)", () => {
    const h = createCaptacaoHasher(PEPPER);
    expect(h.ipHash("2001:db8:1:2::1")).toBe(h.ipHash("2001:db8:1:2:aaaa:bbbb:cccc:dddd"));
    expect(h.ipHash("2001:db8:1:2::1")).not.toBe(h.ipHash("2001:db8:1:3::1"));
    expect(h.ipHash("::ffff:203.0.113.7")).toBe(h.ipHash("203.0.113.7"));
    expect(h.ipHash("203.0.113.7")).not.toBe(h.ipHash("203.0.113.8"));
  });

  it("e-mail canônico (sem +tag; Gmail sem pontos/googlemail) na personKey e no recipientHash", () => {
    const h = createCaptacaoHasher(PEPPER);
    const same = ["mariasilva@gmail.com", "Maria.Silva+promo@gmail.com", "m.a.r.i.a.silva@googlemail.com"];
    for (const email of same) {
      expect(h.personKey({ email }), email).toBe(h.personKey({ email: same[0] }));
      expect(h.recipientHash(email), email).toBe(h.recipientHash(same[0]));
    }
    // +tag cai em todo provedor; pontos só no Gmail
    expect(h.recipientHash("ana+x@empresa.example")).toBe(h.recipientHash("ana@empresa.example"));
    expect(h.recipientHash("a.na@empresa.example")).not.toBe(h.recipientHash("ana@empresa.example"));
    // Espaços de chave separados: o recipientHash nunca coincide com a personKey do mesmo e-mail
    expect(h.recipientHash("ana@empresa.example")).not.toBe(h.personKey({ email: "ana@empresa.example" }));
    expect(h.recipientHash("ana@empresa.example")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("captacaoHasherFromEnv lê CAPTACAO_PEPPER, reaproveita a instância e falha sem segredo", () => {
    const env = { CAPTACAO_PEPPER: PEPPER } as NodeJS.ProcessEnv;
    const a = captacaoHasherFromEnv(env);
    expect(captacaoHasherFromEnv(env)).toBe(a);
    expect(a.personKey({ email: "d@ex.com" })).toBe(createCaptacaoHasher(PEPPER).personKey({ email: "d@ex.com" }));
    expect(captacaoHasherFromEnv({ CAPTACAO_PEPPER: "z".repeat(40) } as NodeJS.ProcessEnv)).not.toBe(a);
    expect(() => captacaoHasherFromEnv({} as NodeJS.ProcessEnv)).toThrow(CaptacaoPepperError);
  });
});

describe("requireCaptacaoHasher (fluxos HTTP)", () => {
  it("devolve o hasher do env; sem segredo => CaptacaoError 503 SERVICE_UNAVAILABLE, log sem o valor", async () => {
    const { requireCaptacaoHasher } = await import("./captacaoToken.ts");
    const { CaptacaoError } = await import("../application/captacaoErrors.ts");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(requireCaptacaoHasher({ CAPTACAO_PEPPER: "q".repeat(40) } as NodeJS.ProcessEnv).personKey({ email: "a@b.co" })).toMatch(/^[a-f0-9]{64}$/);
    let err: unknown;
    try {
      requireCaptacaoHasher({ CAPTACAO_PEPPER: "segredoXYZ" } as NodeJS.ProcessEnv);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CaptacaoError);
    expect(err).toMatchObject({ status: 503, code: "SERVICE_UNAVAILABLE" });
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("segredoXYZ");
    errorSpy.mockRestore();
  });
});

describe("captacaoToken - convite da campanha fechada", () => {
  const hasher = createCaptacaoHasher(PEPPER);

  it("inviteToken: determinístico, 256 bits em base64url (passa em isWellFormedToken), muda com campanha, instante e pepper", () => {
    const t = hasher.inviteToken(1, 0);
    expect(t).toBe(hasher.inviteToken(1, 0));
    expect(isWellFormedToken(t)).toBe(true);
    expect(Buffer.from(t, "base64url")).toHaveLength(32);
    expect(new Set([t, hasher.inviteToken(2, 0), hasher.inviteToken(1, 1), createCaptacaoHasher("q".repeat(32)).inviteToken(1, 0)]).size).toBe(4);
  });

  it("inviteToken não colide com os outros HMACs do pepper (prefixo próprio)", () => {
    expect(hasher.inviteToken(1, 0)).not.toBe(hasher.personKey({ phone: "1" }));
  });

  it("inviteTokenMatches: só o token cujo sha256 está guardado; nulo/malformado/ausente => false", () => {
    const t = hasher.inviteToken(1, 5);
    const stored = hashToken(t);
    expect(inviteTokenMatches(t, stored)).toBe(true);
    expect(inviteTokenMatches(hasher.inviteToken(1, 6), stored)).toBe(false);
    expect(inviteTokenMatches(t, null)).toBe(false);
    expect(inviteTokenMatches(t, undefined)).toBe(false);
    expect(inviteTokenMatches(t, "")).toBe(false);
    expect(inviteTokenMatches(null, stored)).toBe(false);
    expect(inviteTokenMatches(123, stored)).toBe(false);
    expect(inviteTokenMatches("", hashToken(""))).toBe(false);
    expect(inviteTokenMatches(t.slice(1), stored)).toBe(false);
  });

  it("inviteTokenValid: RECALCULA o esperado (campanha + instante da troca + pepper atual); o hash guardado só marca 'convite criado'", () => {
    const campaign = { id: 1, inviteRotatedAt: new Date(5), inviteTokenHash: "a".repeat(64) }; // hash guardado NÃO bate com o token: irrelevante
    const t = hasher.inviteToken(1, 5);
    expect(inviteTokenValid(hasher, t, campaign)).toBe(true);
    // instante de troca diferente => outro token esperado
    expect(inviteTokenValid(hasher, t, { ...campaign, inviteRotatedAt: new Date(6) })).toBe(false);
    expect(inviteTokenValid(hasher, t, { ...campaign, id: 2 })).toBe(false);
    // link original (nunca trocado) = instante 0
    expect(inviteTokenValid(hasher, hasher.inviteToken(1, 0), { ...campaign, inviteRotatedAt: null })).toBe(true);
    // convite ainda não criado (sem hash), campanha ausente, token ausente/malformado/de outro tipo
    expect(inviteTokenValid(hasher, t, { ...campaign, inviteTokenHash: null })).toBe(false);
    expect(inviteTokenValid(hasher, t, null)).toBe(false);
    expect(inviteTokenValid(hasher, t, undefined)).toBe(false);
    for (const bad of [null, undefined, "", 123, {}, t.slice(1), `${t}x`]) expect(inviteTokenValid(hasher, bad, campaign)).toBe(false);
    // um hash que bate com o token forjado NÃO autoriza: a fonte de verdade é a derivação
    const forged = "B".repeat(43);
    expect(inviteTokenValid(hasher, forged, { ...campaign, inviteTokenHash: hashToken(forged) })).toBe(false);
  });

  it("pepper trocado invalida o token antigo (validação recalcula) e o link curto deixa de bater no hash guardado", () => {
    const campaign = { id: 1, inviteRotatedAt: new Date(5), inviteTokenHash: hashToken(hasher.inviteToken(1, 5)) };
    const old = hasher.inviteToken(1, 5);
    const rotated = createCaptacaoHasher("q".repeat(32));
    expect(inviteTokenValid(hasher, old, campaign)).toBe(true);
    expect(inviteTokenValid(rotated, old, campaign)).toBe(false);
    // link curto: token derivado com o pepper NOVO contra o hash gravado com o antigo => não bate (404 até regravar)
    expect(inviteTokenMatches(rotated.inviteToken(1, 5), campaign.inviteTokenHash)).toBe(false);
    // depois de regravar o hash com o pepper novo, tudo volta a bater
    const regrouped = { ...campaign, inviteTokenHash: hashToken(rotated.inviteToken(1, 5)) };
    expect(inviteTokenValid(rotated, rotated.inviteToken(1, 5), regrouped)).toBe(true);
    expect(inviteTokenMatches(rotated.inviteToken(1, 5), regrouped.inviteTokenHash)).toBe(true);
  });

  it("sameHash: tempo constante, tamanhos diferentes => false", () => {
    expect(sameHash("abc", "abc")).toBe(true);
    expect(sameHash("abc", "abd")).toBe(false);
    expect(sameHash("abc", "abcd")).toBe(false);
  });

  it("código curto: 8 símbolos do alfabeto sem I/O/0/1; validação estrita", () => {
    expect(SHORT_CODE_ALPHABET).toHaveLength(32);
    expect(SHORT_CODE_ALPHABET).not.toMatch(/[IO01]/);
    const codes = new Set(Array.from({ length: 200 }, () => generateShortCode()));
    expect(codes.size).toBeGreaterThan(190);
    for (const c of codes) {
      expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
      expect(isWellFormedShortCode(c)).toBe(true);
    }
    for (const bad of ["abcdefgh", "ABCDEFG", "ABCDEFGHJ", "0O1IABCD", "ABCD-EFG", null, 12345678]) expect(isWellFormedShortCode(bad)).toBe(false);
  });
});
