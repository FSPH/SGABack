import { describe, it, expect } from "vitest";
import {
  buildManageUrl,
  escapeHtml,
  formatSlot,
  renderCampaignInvite,
  renderCancellation,
  renderConfirmation,
  renderConfirmationRequest,
  renderDuplicateAttempt,
  sanitizeHeader,
  textToHtml,
  type ConfirmationEmailData,
  type ConfirmationRequestEmailData,
} from "./emailTemplates.ts";

const SLOT = new Date("2026-11-03T12:00:00.000Z"); // terça 09:00 em São Paulo
const TOKEN = "A".repeat(20) + "_-" + "b".repeat(21);

const confirmation = (overrides: Partial<ConfirmationEmailData> = {}): ConfirmationEmailData => ({
  donorName: "Maria Silva",
  agendaName: "Doação de sangue",
  slotStart: SLOT,
  timezone: "America/Sao_Paulo",
  instructions: "Traga documento com foto.\nVenha alimentado.",
  manageUrl: `https://site.example/agendamento/${TOKEN}`,
  ...overrides,
});

describe("escapeHtml / textToHtml", () => {
  it("escapa os 5 caracteres especiais", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  });

  it("texto puro: escapa e converte quebras de linha (LF, CRLF, CR) em <br>", () => {
    expect(textToHtml("a<b>\nb\r\nc\rd")).toBe("a&lt;b&gt;<br>b<br>c<br>d");
  });
});

describe("sanitizeHeader", () => {
  it("remove CR/LF/controles (injeção de cabeçalho) e colapsa espaços", () => {
    const evil = "Agenda\r\nBcc: vitima@example.com\u0000\tX";
    const out = sanitizeHeader(evil);
    expect(out).not.toMatch(/[\r\n\t]/);
    expect(out.includes(String.fromCharCode(0))).toBe(false);
    expect(out).toBe("Agenda Bcc: vitima@example.com X");
  });

  it("remove separadores de linha Unicode e limita o tamanho", () => {
    expect(sanitizeHeader(`a${String.fromCharCode(0x2028)}b${String.fromCharCode(0x2029)}c`)).toBe("a b c");
    expect(sanitizeHeader("x".repeat(500))).toHaveLength(150);
  });
});

describe("formatSlot", () => {
  it("formata no fuso da agenda", () => {
    expect(formatSlot(SLOT, "America/Sao_Paulo")).toBe("terça-feira, 03/11/2026 às 09:00");
    expect(formatSlot(SLOT, "UTC")).toBe("terça-feira, 03/11/2026 às 12:00");
  });
});

describe("buildManageUrl", () => {
  it("substitui {token} (codificado) ou usa ?token=", () => {
    expect(buildManageUrl("https://site.example/ag/{token}", TOKEN)).toBe(`https://site.example/ag/${TOKEN}`);
    expect(buildManageUrl("https://site.example/ag?x=1", TOKEN)).toBe(`https://site.example/ag?x=1&token=${TOKEN}`);
    expect(buildManageUrl("https://site.example/{token}", "a/b?c")).toBe("https://site.example/a%2Fb%3Fc");
  });

  it("URL com rota em fragmento (#): {token} no fragmento e, sem marcador, token como último segmento do fragmento", () => {
    expect(buildManageUrl("https://sga.example/#/agendar/agendamento/{token}", TOKEN)).toBe(
      `https://sga.example/#/agendar/agendamento/${TOKEN}`,
    );
    expect(buildManageUrl("https://sga.example/#/agendar/agendamento", TOKEN)).toBe(`https://sga.example/#/agendar/agendamento/${TOKEN}`);
    expect(buildManageUrl("https://sga.example/#/agendar/agendamento/", TOKEN)).toBe(`https://sga.example/#/agendar/agendamento/${TOKEN}`);
    // sem fragmento continua ?token=
    expect(buildManageUrl("https://sga.example/ag#", TOKEN)).toBe(`https://sga.example/ag?token=${TOKEN}#`);
  });

  it("base ausente, inválida ou não-http(s) => null", () => {
    expect(buildManageUrl(undefined, TOKEN)).toBeNull();
    expect(buildManageUrl("   ", TOKEN)).toBeNull();
    expect(buildManageUrl("não é url", TOKEN)).toBeNull();
    expect(buildManageUrl("javascript:alert(1)//{token}", TOKEN)).toBeNull();
    expect(buildManageUrl("ftp://site.example/x", TOKEN)).toBeNull();
  });
});

describe("renderConfirmation", () => {
  it("texto e HTML com data local, instruções e link; saudação só com o primeiro nome", () => {
    const { subject, text, html } = renderConfirmation(confirmation());
    expect(subject).toBe("Agendamento confirmado - Doação de sangue");
    expect(text).toContain("Olá, Maria!");
    expect(text).not.toContain("Silva");
    expect(text).toContain("terça-feira, 03/11/2026 às 09:00");
    expect(text).toContain("Traga documento com foto.\nVenha alimentado.");
    expect(text).toContain(`https://site.example/agendamento/${TOKEN}`);
    expect(html).toContain("Traga documento com foto.<br>Venha alimentado.");
    expect(html).toContain(`<a href="https://site.example/agendamento/${TOKEN}">`);
  });

  it("escapa todo valor interpolado: instruções do admin são texto, não HTML", () => {
    const { html, subject } = renderConfirmation(
      confirmation({
        donorName: `<img src=x onerror=alert(1)>`,
        agendaName: `Agenda "<script>alert(1)</script>"\r\nBcc: x@y.z`,
        instructions: `<a href="https://phishing.example">clique</a>\n<b>negrito</b>`,
      }),
    );
    expect(html).not.toMatch(/<script|<img|<a href="https:\/\/phishing|<b>negrito/);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;a href=&quot;https://phishing.example&quot;&gt;clique&lt;/a&gt;<br>&lt;b&gt;negrito&lt;/b&gt;");
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject).toBe('Agendamento confirmado - Agenda "<script>alert(1)</script>" Bcc: x@y.z');
  });

  it("sem instruções, sem link e sem nome: omite os blocos", () => {
    const { text, html } = renderConfirmation(confirmation({ instructions: "  ", manageUrl: null, donorName: "" }));
    expect(text).toContain("Olá!");
    expect(text).not.toContain("Instruções");
    expect(text).not.toContain("cancelar o agendamento");
    expect(html).not.toContain("<a ");
  });
});

describe("renderCancellation", () => {
  it("texto + HTML escapado, sem link nem token", () => {
    const { subject, text, html } = renderCancellation({
      donorName: "José <x>",
      agendaName: "Doação & cia",
      slotStart: SLOT,
      timezone: "America/Sao_Paulo",
    });
    expect(subject).toBe("Agendamento cancelado - Doação & cia");
    expect(text).toContain("Olá, José!");
    expect(text).toContain("terça-feira, 03/11/2026 às 09:00 foi cancelado");
    expect(html).toContain("Doação &amp; cia");
    expect(html).not.toContain("<a ");
  });

  it("nome nulo (anonimizado) => saudação genérica", () => {
    expect(renderCancellation({ donorName: null, agendaName: "A", slotStart: SLOT, timezone: "UTC" }).text).toContain("Olá!");
  });
});

describe("renderConfirmationRequest (double opt-in)", () => {
  const data = {
    agendaName: "Doação <b>de</b> sangue",
    slotStart: SLOT,
    timezone: "America/Sao_Paulo",
    expiresAt: new Date("2026-11-02T12:30:00.000Z"),
    confirmUrl: `https://site.example/agendamento/${TOKEN}`,
  };

  it("só o link e o prazo: sem nome do doador nem instruções; HTML escapado", () => {
    const mail = renderConfirmationRequest(data);
    expect(mail.subject).toBe("Confirme seu agendamento - Doação <b>de</b> sangue");
    expect(mail.text).toContain(data.confirmUrl);
    expect(mail.text).toContain("02/11/2026 às 09:30");
    expect(mail.text).toContain("ignore esta mensagem");
    expect(mail.text).not.toMatch(/Instruções|Maria/);
    expect(mail.html).toContain("Doação &lt;b&gt;de&lt;/b&gt; sangue");
    expect(mail.html).toContain(`href="${data.confirmUrl}"`);
  });

  it("sem base pública configurada: e-mail sem link, orienta procurar a unidade", () => {
    const mail = renderConfirmationRequest({ ...data, confirmUrl: null });
    expect(mail.text).toContain("link indisponível");
    expect(mail.html).not.toContain("href=");
  });
});

describe("renderDuplicateAttempt (aviso de tentativa duplicada)", () => {
  const base = { agendaName: "Doação <b>", slotStart: SLOT, timezone: "America/Sao_Paulo", pendingConfirmation: false };

  it("diz que já existe agendamento, sem token/link e sem nada do novo pedido; HTML escapado", () => {
    const mail = renderDuplicateAttempt(base);
    expect(mail.subject).toBe("Você já tem um agendamento - Doação <b>");
    expect(mail.text).toContain("terça-feira, 03/11/2026 às 09:00");
    expect(mail.text).toContain("Para consultar ou cancelar");
    expect(mail.text).toContain("nenhum novo agendamento foi criado");
    expect(mail.text).not.toMatch(/https?:\/\//);
    expect(mail.html).toContain("Doação &lt;b&gt;");
    expect(mail.html).not.toContain("<b>");
  });

  it("existente ainda pendente: orienta a usar o link do e-mail anterior", () => {
    const mail = renderDuplicateAttempt({ ...base, pendingConfirmation: true });
    expect(mail.text).toContain("aguardando confirmação");
    expect(mail.text).toContain("e-mail anterior");
    expect(mail.html).toContain("aguardando confirmação");
  });

  it("assunto sem quebra de linha (injeção de cabeçalho)", () => {
    expect(renderDuplicateAttempt({ ...base, agendaName: "A\r\nBcc: x@y" }).subject).toBe("Você já tem um agendamento - A Bcc: x@y");
  });
});

describe("textos personalizados por agenda", () => {
  const URL_B = `https://site.example/agendamento/${TOKEN}`;
  const request = (custom?: { subject: string | null; body: string | null }): ConfirmationRequestEmailData => ({
    agendaName: "Doação <b>",
    slotStart: SLOT,
    timezone: "America/Sao_Paulo",
    expiresAt: new Date("2026-11-02T12:30:00.000Z"),
    confirmUrl: `https://site.example/confirmar/${TOKEN}`,
    ...(custom ? { custom } : {}),
  });

  it.each([undefined, { subject: null, body: null }, { subject: "  ", body: "\n " }])(
    "regressão: sem custom/vazio a saída é idêntica à padrão (%j)",
    (custom) => {
      const base = renderConfirmationRequest(request());
      expect(renderConfirmationRequest(request(custom))).toEqual(base);
      expect(base.subject).toBe("Confirme seu agendamento - Doação <b>");
      expect(base.text).toBe(
        [
          "Olá!",
          "",
          'Recebemos um pedido de agendamento em "Doação <b>" para terça-feira, 03/11/2026 às 09:00.',
          "Para confirmar, acesse o link abaixo até segunda-feira, 02/11/2026 às 09:30:",
          `https://site.example/confirmar/${TOKEN}`,
          "",
          "Se você não fez este pedido, ignore esta mensagem: sem a confirmação, o horário é liberado.",
          "",
          "Esta é uma mensagem automática; não responda a este e-mail.",
        ].join("\n"),
      );
      const conf = renderConfirmation(confirmation({ custom }));
      expect(conf).toEqual(renderConfirmation(confirmation()));
      expect(conf.subject).toBe("Agendamento confirmado - Doação de sangue");
    },
  );

  it("A: substitui as variáveis no assunto e no corpo; ignore e rodapé continuam fixos", () => {
    const mail = renderConfirmationRequest(
      request({ subject: "Confirme {agenda} ({data_hora})", body: "Oi! {agenda} em {data_hora}. Prazo {prazo}. Link: {link}" }),
    );
    expect(mail.subject).toBe("Confirme Doação <b> (terça-feira, 03/11/2026 às 09:00)");
    expect(mail.text).toContain("Oi! Doação <b> em terça-feira, 03/11/2026 às 09:00. Prazo segunda-feira, 02/11/2026 às 09:30. Link: https://site.example/confirmar/");
    expect(mail.text).toContain("ignore esta mensagem");
    expect(mail.text).toContain("não responda a este e-mail");
    expect(mail.html).toContain("Doação &lt;b&gt;");
    expect(mail.html).toMatch(/Link: <a href="https:\/\/site\.example\/confirmar\/[^"]+">/);
  });

  it("A: corpo sem {link} recebe o link ao final e a linha do prazo se faltar {prazo}", () => {
    const mail = renderConfirmationRequest(request({ subject: null, body: "Quase lá, {agenda}." }));
    expect(mail.text).toContain("Quase lá, Doação <b>.\n\nPara confirmar, acesse o link abaixo:\nhttps://site.example/confirmar/");
    expect(mail.text).toContain("Prazo para confirmar: segunda-feira, 02/11/2026 às 09:30.");
    expect(mail.html).toContain("Prazo para confirmar:");
    expect(mail.html).toContain('href="https://site.example/confirmar/');
  });

  it("A: com {link} e {prazo} no corpo não duplica o link nem o prazo", () => {
    const mail = renderConfirmationRequest(request({ subject: null, body: "{prazo} {link}" }));
    expect(mail.text.match(/https:\/\/site\.example\/confirmar\//g)).toHaveLength(1);
    expect(mail.text).not.toContain("Prazo para confirmar:");
  });

  it("A: sem confirmUrl mantém o fallback (com {link} ou sem ele)", () => {
    const sem = renderConfirmationRequest({ ...request({ subject: null, body: "Oi." }), confirmUrl: null });
    expect(sem.text).toContain("(link indisponível; procure a unidade)");
    expect(sem.html).not.toContain("href=");
    const com = renderConfirmationRequest({ ...request({ subject: null, body: "Acesse {link}" }), confirmUrl: null });
    expect(com.text).toContain("Acesse (link indisponível; procure a unidade)");
    expect(com.html).not.toContain("href=");
  });

  it("A: nunca tem nome do doador nem instruções, mesmo com {nome}/{instrucoes} forçados (ficam literais)", () => {
    const forced = { ...request({ subject: "{nome}", body: "Oi {nome}, {cpf} {instrucoes}" }), donorName: "Maria Secreta", instructions: "Segredo" };
    const mail = renderConfirmationRequest(forced);
    const all = `${mail.subject}${mail.text}${mail.html}`;
    expect(all).not.toMatch(/Maria|Secreta|Segredo/);
    expect(mail.text).toContain("Oi {nome}, {cpf} {instrucoes}");
  });

  it("XSS: valores e texto livre escapados no HTML; só o {link} vira <a>", () => {
    const mail = renderConfirmationRequest(request({ subject: null, body: '<script>alert(1)</script> "{agenda}" & {link}' }));
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &quot;Doação &lt;b&gt;&quot; &amp; <a href=");
    expect(mail.html).not.toContain("<b>");
  });

  it("XSS: URL com aspas é escapada no href", () => {
    const mail = renderConfirmationRequest({ ...request({ subject: null, body: "{link}" }), confirmUrl: 'https://x/"onmouseover="y' });
    expect(mail.html).toContain('href="https://x/&quot;onmouseover=&quot;y"');
  });

  it("assunto: CRLF, U+2028 e controles são removidos DEPOIS da substituição e cortados em 150", () => {
    const evil = renderConfirmationRequest({ ...request({ subject: "{agenda} fim", body: null }), agendaName: "A\r\nBcc: x@y\u2028Z\u0000" });
    expect(evil.subject).toBe("A Bcc: x@y Z fim");
    // eslint-disable-next-line no-control-regex -- verificar ausência de controles é o objetivo
    expect(evil.subject).not.toMatch(/[\r\n\u2028\u2029\u0000]/);
    const long = renderConfirmationRequest(request({ subject: "{agenda}".repeat(40), body: null }));
    expect(long.subject.length).toBeLessThanOrEqual(150);
    expect(renderConfirmation(confirmation({ custom: { subject: "x".repeat(400), body: null } })).subject).toHaveLength(150);
  });

  it("assunto vazio após a substituição cai no padrão", () => {
    const mail = renderConfirmationRequest({ ...request({ subject: "{agenda}", body: null }), agendaName: "\r\n" });
    expect(mail.subject).toBe("Confirme seu agendamento -");
  });

  it('valor "{link}" no nome/agenda não é re-substituído', () => {
    const mail = renderConfirmationRequest({ ...request({ subject: "{agenda}", body: "{agenda} | {link}" }), agendaName: "{link}" });
    expect(mail.subject).toBe("{link}");
    expect(mail.text).toContain("{link} | https://site.example/confirmar/");
    const conf = renderConfirmation(confirmation({ donorName: "{link}", custom: { subject: null, body: "Olá {nome} {link}" } }));
    expect(conf.text).toContain(`Olá {link} ${URL_B}`);
  });

  it("B: variáveis ({nome} = primeiro nome), instruções após o corpo, link anexado se faltar, rodapé fixo", () => {
    const out = renderConfirmation(confirmation({ custom: { subject: "{nome}, {agenda} ok", body: "Oi {nome}! {agenda} em {data_hora}." } }));
    expect(out.subject).toBe("Maria, Doação de sangue ok");
    expect(out.text.startsWith("Oi Maria! Doação de sangue em terça-feira, 03/11/2026 às 09:00.\n\nInstruções:\nTraga documento com foto.")).toBe(true);
    expect(out.text).toContain(`Para consultar ou cancelar o agendamento, acesse:\n${URL_B}`);
    expect(out.text.endsWith("não responda a este e-mail.")).toBe(true);
    expect(out.html).toContain("<strong>Instruções:</strong><br>Traga documento com foto.<br>Venha alimentado.");
    expect(out.html).toContain(`<a href="${URL_B}">`);
  });

  it("B: com {link} no corpo não anexa; sem manageUrl não anexa nada e usa o fallback no {link}", () => {
    const com = renderConfirmation(confirmation({ custom: { subject: null, body: "Veja {link}" } }));
    expect(com.text.match(new RegExp(TOKEN, "g"))).toHaveLength(1);
    expect(com.text).not.toContain("Para consultar ou cancelar");
    const sem = renderConfirmation(confirmation({ manageUrl: null, custom: { subject: null, body: "Veja {link}" } }));
    expect(sem.text).toContain("Veja (link indisponível; procure a unidade)");
    expect(sem.html).not.toContain("href=");
    const semBody = renderConfirmation(confirmation({ manageUrl: null, custom: { subject: null, body: "Oi" } }));
    expect(semBody.text).not.toContain("Para consultar ou cancelar");
  });

  it("B: {prazo} fica literal e só assunto custom mantém o corpo padrão", () => {
    const so = renderConfirmation(confirmation({ custom: { subject: "S {prazo}", body: null } }));
    expect(so.subject).toBe("S {prazo}");
    expect(so.text).toContain('Seu agendamento em "Doação de sangue" está confirmado');
    const body = renderConfirmation(confirmation({ custom: { subject: null, body: "{prazo}" } }));
    expect(body.text.startsWith("{prazo}")).toBe(true);
  });

  it("regressão byte a byte: confirmação e pedido padrão (sem custom) têm texto e HTML exatos", () => {
    const conf = renderConfirmation(confirmation({ instructions: "Traga documento.\nVenha alimentado." }));
    expect(conf.text).toBe(
      [
        "Olá, Maria!",
        "",
        'Seu agendamento em "Doação de sangue" está confirmado para terça-feira, 03/11/2026 às 09:00.',
        "",
        "Instruções:",
        "Traga documento.\nVenha alimentado.",
        "",
        "Para consultar ou cancelar o agendamento, acesse:",
        `https://site.example/agendamento/${TOKEN}`,
        "",
        "Esta é uma mensagem automática; não responda a este e-mail.",
      ].join("\n"),
    );
    const url = `https://site.example/agendamento/${TOKEN}`;
    expect(conf.html).toBe(
      '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Agendamento confirmado</title></head>' +
        '<body style="font-family:Arial,Helvetica,sans-serif;line-height:1.5;color:#1f2937">' +
        "<p>Olá, Maria!</p>" +
        "<p>Seu agendamento em <strong>Doação de sangue</strong> está confirmado para <strong>terça-feira, 03/11/2026 às 09:00</strong>.</p>" +
        "<p><strong>Instruções:</strong><br>Traga documento.<br>Venha alimentado.</p>" +
        `<p>Para consultar ou cancelar o agendamento, acesse: <a href="${url}">${url}</a></p>` +
        "<p><small>Esta é uma mensagem automática; não responda a este e-mail.</small></p>" +
        "</body></html>",
    );

    const req = renderConfirmationRequest({
      agendaName: "Doação de sangue",
      slotStart: SLOT,
      timezone: "America/Sao_Paulo",
      expiresAt: new Date("2026-11-02T12:30:00.000Z"),
      confirmUrl: "https://site.example/c/x",
    });
    expect(req.html).toBe(
      '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Confirme seu agendamento</title></head>' +
        '<body style="font-family:Arial,Helvetica,sans-serif;line-height:1.5;color:#1f2937">' +
        "<p>Olá!</p>" +
        "<p>Recebemos um pedido de agendamento em <strong>Doação de sangue</strong> para <strong>terça-feira, 03/11/2026 às 09:00</strong>.</p>" +
        '<p>Para confirmar, acesse até <strong>segunda-feira, 02/11/2026 às 09:30</strong>: <a href="https://site.example/c/x">https://site.example/c/x</a></p>' +
        "<p>Se você não fez este pedido, ignore esta mensagem: sem a confirmação, o horário é liberado.</p>" +
        "<p><small>Esta é uma mensagem automática; não responda a este e-mail.</small></p>" +
        "</body></html>",
    );
  });

  it("bordas: só assunto custom mantém o corpo padrão; só corpo custom mantém o assunto padrão (A e B)", () => {
    const soAssunto = renderConfirmationRequest(request({ subject: "Oi {agenda}", body: null }));
    expect(soAssunto.subject).toBe("Oi Doação <b>");
    expect(soAssunto.text).toBe(renderConfirmationRequest(request()).text);
    expect(soAssunto.html).toBe(renderConfirmationRequest(request()).html);
    const soCorpo = renderConfirmationRequest(request({ subject: null, body: "x" }));
    expect(soCorpo.subject).toBe("Confirme seu agendamento - Doação <b>");
    expect(renderConfirmation(confirmation({ custom: { subject: null, body: "x" } })).subject).toBe("Agendamento confirmado - Doação de sangue");
  });

  it("bordas: {link} repetido vira <a> em cada ocorrência; CRLF/CR do corpo viram <br> no HTML e ficam no texto", () => {
    const mail = renderConfirmationRequest(request({ subject: null, body: "{link}\r\n{link}\rfim" }));
    expect(mail.html.match(/<a href=/g)).toHaveLength(2);
    expect(mail.html).toContain("</a><br><a href=");
    expect(mail.html).toContain("</a><br>fim");
    expect(mail.text.match(/https:\/\/site\.example\/confirmar\//g)).toHaveLength(2);
  });

  it("bordas: corpo só com {prazo} (sem {link}) anexa o link mas não repete o prazo; só com {link} anexa o prazo", () => {
    const soPrazo = renderConfirmationRequest(request({ subject: null, body: "Até {prazo}" }));
    expect(soPrazo.text).toContain("Para confirmar, acesse o link abaixo:\nhttps://site.example/confirmar/");
    expect(soPrazo.text).not.toContain("Prazo para confirmar:");
    const soLink = renderConfirmationRequest(request({ subject: null, body: "{link}" }));
    expect(soLink.text).not.toContain("acesse o link abaixo");
    expect(soLink.text).toContain("Prazo para confirmar: segunda-feira, 02/11/2026 às 09:30.");
  });

  it("bordas B: {nome} sem nome do doador vira vazio (não literal); nome só com espaços; {agenda} no assunto é sanitizada", () => {
    expect(renderConfirmation(confirmation({ donorName: "", custom: { subject: null, body: "Oi [{nome}]" } })).text).toContain("Oi []");
    expect(renderConfirmation(confirmation({ donorName: "   ", custom: { subject: "[{nome}]", body: null } })).subject).toBe("[]");
    expect(renderConfirmation(confirmation({ donorName: "João Pedro da Silva", custom: { subject: "{nome}", body: null } })).subject).toBe("João");
  });

  it("bordas: chaves malformadas, pares duplos e maiúsculas ficam literais no texto e no HTML (sem erro)", () => {
    const mail = renderConfirmationRequest(request({ subject: "{} {{agenda}} {Agenda}", body: "{ } {a b} {{link}} {1x} {agenda" }));
    expect(mail.subject).toBe("{} {{agenda}} {Agenda}");
    expect(mail.text).toContain("{ } {a b} {{link}} {1x} {agenda");
    expect(mail.html).toContain("{ } {a b} {{link}} {1x} {agenda");
  });

  it("cancelamento e tentativa duplicada não são afetados", () => {
    const base = { agendaName: "X", slotStart: SLOT, timezone: "America/Sao_Paulo" };
    expect(renderCancellation({ ...base, donorName: null }).subject).toBe("Agendamento cancelado - X");
    expect(renderDuplicateAttempt({ ...base, pendingConfirmation: false }).subject).toBe("Você já tem um agendamento - X");
  });
});

describe("assunto: {link} nunca é injetado (M1) e invisíveis são removidos (B2)", () => {
  const req: ConfirmationRequestEmailData = {
    agendaName: "Doação",
    slotStart: SLOT,
    timezone: "America/Sao_Paulo",
    expiresAt: new Date("2026-11-02T12:30:00.000Z"),
    confirmUrl: `https://site.example/confirmar/${TOKEN}`,
  };

  it("{link} no assunto (dado legado/forçado) fica literal; o token não vai ao cabeçalho", () => {
    const a = renderConfirmationRequest({ ...req, custom: { subject: "Confirme {link}", body: null } });
    expect(a.subject).toBe("Confirme {link}");
    expect(a.subject).not.toContain(TOKEN);
    const b = renderConfirmation(confirmation({ custom: { subject: "{nome} {link}", body: null } }));
    expect(b.subject).toBe("Maria {link}");
    expect(b.subject).not.toContain(TOKEN);
  });

  it("sanitizeHeader remove bidi/largura zero/BOM sem virar espaço", () => {
    expect(sanitizeHeader("Ag\u200benda\u202e \u2066X\u2069\ufeff\u2060")).toBe("Agenda X");
    const mail = renderConfirmationRequest({ ...req, agendaName: "Do\u202eação", custom: { subject: "{agenda}", body: null } });
    expect(mail.subject).toBe("Doação");
  });

  it("valor \"{link}\" em agenda/nome não é re-substituído no assunto nem no corpo; CR/LF no valor não quebram o assunto", () => {
    const mail = renderConfirmationRequest({ ...req, agendaName: "{link}\r\nBcc: x@y", custom: { subject: "{agenda}", body: "{agenda} {link}" } });
    expect(mail.subject).toBe("{link} Bcc: x@y");
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.text.match(new RegExp(TOKEN, "g"))).toHaveLength(1);
    const conf = renderConfirmation(confirmation({ donorName: "{link}", custom: { subject: "{nome}", body: null } }));
    expect(conf.subject).toBe("{link}");
  });
});

describe("renderCampaignInvite", () => {
  const data = { campaignName: "Mutirão <b>Novembro</b>\nX", inviteUrl: "https://site.example/convite/nv?c=abc_DEF-123", shortUrl: "https://site.example/c/ABCD2345" };
  it("traz o link (e o curto) em texto e HTML; nome escapado; assunto sem quebra de linha", () => {
    const mail = renderCampaignInvite(data);
    expect(mail.text).toContain(data.inviteUrl);
    expect(mail.text).toContain(data.shortUrl);
    expect(mail.html).toContain(`<a href="${data.inviteUrl}">`);
    expect(mail.html).toContain("&lt;b&gt;Novembro&lt;/b&gt;");
    expect(mail.html).not.toContain("<b>Novembro</b>");
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.subject).toContain("Convite - ");
  });
  it("rodapé LGPD: canal para corrigir/eliminar o e-mail de contato (controlador/encarregado), em texto e HTML, antes do rodapé automático", () => {
    const mail = renderCampaignInvite(data);
    expect(mail.text).toMatch(/pedir a eliminação desse dado, fale com o controlador de dados .* encarregado \(DPO\)/);
    expect(mail.html).toMatch(/pedir a eliminação desse dado/);
    expect(mail.text.indexOf("controlador")).toBeLessThan(mail.text.indexOf("mensagem automática"));
  });
  it("sem link curto: só o principal", () => {
    const mail = renderCampaignInvite({ campaignName: "Campanha", inviteUrl: data.inviteUrl });
    expect(mail.text).not.toContain("Versão curta");
    expect(mail.html).not.toContain("Versão curta");
  });
});

describe("texto personalizado com formatação (Markdown seguro)", () => {
  const custom = (body: string) => ({ subject: null, body });

  it("confirmação: negrito, itálico e lista no HTML; sem marcadores no texto puro; variáveis preservadas", () => {
    const { html, text } = renderConfirmation(
      confirmation({ custom: custom("Olá, **{nome}**!\nSeu horário é *{data_hora}*.\n\nLeve:\n- documento\n- **comprovante**") }),
    );
    expect(html).toContain("<strong>Maria</strong>");
    expect(html).toContain("<em>terça-feira, 03/11/2026 às 09:00</em>");
    expect(html).toContain("<ul><li>documento</li><li><strong>comprovante</strong></li></ul>");
    expect(html).not.toContain("<p><div>");
    expect(text).toContain("Olá, Maria!");
    expect(text).not.toContain("**");
    expect(text).toContain("- documento");
  });

  it("{link} dentro do negrito continua sendo o único link, íntegro", () => {
    const { html } = renderConfirmation(confirmation({ manageUrl: "https://sga.example/a?x=1&y=*2*", custom: custom("Acesse **{link}**") }));
    expect(html).toContain('<strong><a href="https://sga.example/a?x=1&amp;y=*2*">https://sga.example/a?x=1&amp;y=*2*</a></strong>');
  });

  it("HTML escrito pelo admin e valores de variáveis nunca viram tags (nem formatação indevida)", () => {
    const { html, text } = renderConfirmation(
      confirmation({ agendaName: "<img src=x onerror=a()> **hack**", custom: custom('<script>x</script> **{agenda}**') }),
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    // o valor da variável entra literal dentro do negrito do admin (os asteriscos do valor não são reinterpretados)
    expect(html).toContain("<strong>&lt;img src=x onerror=a()&gt; **hack**</strong>");
    expect(text).toContain("**hack**");
  });

  it("o admin não consegue forjar espaço reservado de variável", () => {
    const { html, text } = renderConfirmation(confirmation({ custom: custom("a\uE0000\uE001b {nome}") }));
    expect(html).toContain("a0b Maria");
    expect(text).toContain("a0b Maria");
  });

  it("pedido de confirmação também formata", () => {
    const { html } = renderConfirmationRequest({ agendaName: "Doação", slotStart: SLOT, timezone: "America/Sao_Paulo", expiresAt: new Date("2026-11-02T12:00:00.000Z"), confirmUrl: "https://sga.example/c", custom: { subject: null, body: "Confirme até **{prazo}**: {link}" } });
    expect(html).toContain("<strong>");
    expect(html).toContain("<a href=");
  });
});
