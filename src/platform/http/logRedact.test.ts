import { describe, expect, it } from "vitest";
import { redactSensitive } from "./logRedact.ts";

describe("redactSensitive: ?busca=", () => {
  it("redige o termo de busca (nome/e-mail digitado) em qualquer rota, preservando o resto da query", () => {
    expect(redactSensitive("GET /api/admin/usuarios?busca=ana%40acme.com&page=2 200")).toBe("GET /api/admin/usuarios?busca=[redacted]&page=2 200");
    expect(redactSensitive("GET /api/admin/usuarios?page=1&busca=joao 200")).toBe("GET /api/admin/usuarios?page=1&busca=[redacted] 200");
  });

  it("não mexe em linhas sem busca", () => {
    expect(redactSensitive("GET /api/admin/usuarios?page=1 200")).toBe("GET /api/admin/usuarios?page=1 200");
  });
});

describe("redactSensitive: tokens no path das rotas públicas da Captação", () => {
  const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

  it("redige o token do link da convocação por WhatsApp (/e/<empresa>/convocacao/<token>), no log de acesso e no de erro", () => {
    const acesso = redactSensitive(`<-- GET /api/public/captacao/e/hemose/convocacao/${TOKEN}`);
    expect(acesso).toBe("<-- GET /api/public/captacao/e/hemose/convocacao/[redacted]");
    expect(acesso).not.toContain(TOKEN);
    const erro = redactSensitive(`https://api.example/api/public/captacao/e/hemose/convocacao/${TOKEN}?x=1`);
    expect(erro).toBe("https://api.example/api/public/captacao/e/hemose/convocacao/[redacted]?x=1");
  });

  it("continua redigindo o token do agendamento e o código curto do convite (na raiz e sob /e/<empresa>/)", () => {
    expect(redactSensitive(`GET /api/public/captacao/agendamentos/${TOKEN}/cancelar 200`)).toBe("GET /api/public/captacao/agendamentos/[redacted]/cancelar 200");
    expect(redactSensitive(`GET /api/public/captacao/e/hemose/convite-curto/ABCD1234 200`)).toBe("GET /api/public/captacao/e/hemose/convite-curto/[redacted] 200");
  });
});

describe("redactSensitive: webhook da Evolution", () => {
  it("redige a querystring inteira (o segredo viaja em ?token=), em qualquer posição", () => {
    expect(redactSensitive("--> POST /api/webhooks/evolution?token=s3gr3d0 200 3ms")).toBe("--> POST /api/webhooks/evolution?[redacted] 200 3ms");
    expect(redactSensitive("<-- POST /api/webhooks/evolution/?x=1&token=abc")).toBe("<-- POST /api/webhooks/evolution/?[redacted]");
  });

  it("sem querystring nada muda", () => {
    expect(redactSensitive("POST /api/webhooks/evolution 401")).toBe("POST /api/webhooks/evolution 401");
  });
});

describe("redactSensitive: segredos do Stripe", () => {
  it("redige chaves (sk_/rk_/pk_), segredo de webhook e atribuições STRIPE_*", () => {
    expect(redactSensitive("erro com sk_test_51Habc123XYZ no cliente")).toBe("erro com [redacted] no cliente");
    expect(redactSensitive("chave rk_live_AbCdEf0123456789 e pk_live_ZZ99aa11bb22")).toBe("chave [redacted] e [redacted]");
    expect(redactSensitive("endpoint secret whsec_AbCd+Ef/12=34_x-y falhou")).toBe("endpoint secret [redacted] falhou");
    expect(redactSensitive("STRIPE_SECRET_KEY=abc123 STRIPE_WEBHOOK_SECRET: valorqualquer, ok")).toBe("STRIPE_SECRET_KEY=[redacted] STRIPE_WEBHOOK_SECRET: [redacted], ok");
    expect(redactSensitive("Authorization: Bearer sk_live_0123456789abcdef")).toBe("Authorization: Bearer [redacted]");
  });

  it("não mexe em texto comum parecido (task_test, ids de objeto do Stripe)", () => {
    expect(redactSensitive("risk_test_ok cus_123 sub_456 in_789 evt_1")).toBe("risk_test_ok cus_123 sub_456 in_789 evt_1");
    expect(redactSensitive("POST /api/webhooks/stripe 200")).toBe("POST /api/webhooks/stripe 200");
  });
});
