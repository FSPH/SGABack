import { describe, it, expect } from "vitest";
import {
  buildManageUrl,
  escapeHtml,
  formatSlot,
  renderCancellation,
  renderConfirmation,
  renderConfirmationRequest,
  renderDuplicateAttempt,
  sanitizeHeader,
  textToHtml,
  type ConfirmationEmailData,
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
