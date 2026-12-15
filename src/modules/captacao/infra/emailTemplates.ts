/**
 * Templates dos e-mails da Captação (texto + HTML). Funções puras.
 *
 * Segurança:
 * - Todo valor interpolado no HTML passa por `escapeHtml`; as instruções do admin são TEXTO PURO
 *   (escapadas e com quebras de linha convertidas em <br>), nunca HTML confiável.
 * - O assunto passa por `sanitizeHeader` (sem CR/LF/controles => sem injeção de cabeçalho).
 * - O link de cancelamento só é montado com base http(s) e token codificado.
 */
import { fillTemplate, HIDDEN_CHARS_GLOBAL_RE, tokenizeTemplate } from "../domain/captacaoEmailTemplate.ts";
import { markdownToHtml, markdownToText, stripPrivateMarkers, VAR_CLOSE, VAR_OPEN } from "../domain/captacaoEmailMarkdown.ts";

export type EmailContent = { subject: string; text: string; html: string };

/**
 * Texto personalizado da agenda (assunto e/ou corpo; null/vazio = padrão). Variáveis: shared/captacaoEmailTemplate.ts.
 * O aviso "ignore" e o rodapé NUNCA fazem parte do texto livre: são sempre acrescentados pelo sistema.
 */
export type CustomEmailText = { subject: string | null; body: string | null };

export type ConfirmationEmailData = {
  donorName: string;
  agendaName: string;
  slotStart: Date;
  timezone: string;
  instructions: string | null;
  /** Link para consultar/cancelar (null se CAPTACAO_PUBLIC_BASE_URL não estiver configurada). */
  manageUrl: string | null;
  custom?: CustomEmailText;
};

/** Pedido de confirmação (double opt-in): SÓ o link; instruções vão no e-mail de confirmação. */
export type ConfirmationRequestEmailData = {
  agendaName: string;
  slotStart: Date;
  timezone: string;
  /** Prazo para confirmar (depois disso a vaga é liberada). */
  expiresAt: Date;
  /** Link para confirmar (null se a base pública não estiver configurada). */
  confirmUrl: string | null;
  custom?: CustomEmailText;
};

export type CancellationEmailData = {
  donorName: string | null;
  agendaName: string;
  slotStart: Date;
  timezone: string;
};

/** Aviso de tentativa duplicada: vai para o e-mail do agendamento que JÁ existe (nunca para o do novo pedido). */
export type DuplicateAttemptEmailData = {
  agendaName: string;
  /** Horário do agendamento existente. */
  slotStart: Date;
  timezone: string;
  /** O existente ainda espera o clique no link do e-mail anterior. */
  pendingConfirmation: boolean;
};

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/** Texto puro -> HTML seguro: escapa e converte quebras de linha em <br>. */
export function textToHtml(value: string): string {
  return escapeHtml(value).replace(/\r\n|\r|\n/g, "<br>");
}

const MAX_SUBJECT = 150;

/** Valor de cabeçalho: sem CR/LF/controles (injeção de header), espaços colapsados, tamanho limitado. */
export function sanitizeHeader(value: string, max = MAX_SUBJECT): string {
  return value
    // eslint-disable-next-line no-control-regex -- remover controles é justamente o objetivo
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(HIDDEN_CHARS_GLOBAL_RE, "") // bidi/largura zero: removidos (não viram espaço)
    .replace(/\s+/g, " ") // \s também cobre os separadores de linha Unicode U+2028/U+2029
    .trim()
    .slice(0, max);
}

/** Primeiro nome para a saudação (minimiza o dado exposto no corpo). */
function firstName(name: string | null): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return first.slice(0, 60);
}

/** "terça-feira, 03/11/2026 às 09:00" no fuso da agenda. */
export function formatSlot(slotStart: Date, timeZone: string): string {
  const date = new Intl.DateTimeFormat("pt-BR", {
    timeZone,
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(slotStart);
  const time = new Intl.DateTimeFormat("pt-BR", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(
    slotStart,
  );
  return `${date} às ${time}`;
}

/**
 * Link de consulta/cancelamento. `baseUrl` aceita o marcador `{token}` (ex.: https://site/agendamento/{token});
 * sem marcador, o token vai no parâmetro `token`. Base ausente/inválida/não-http(s) => null (e-mail sem link).
 */
export function buildManageUrl(baseUrl: string | undefined, token: string): string | null {
  const base = baseUrl?.trim();
  if (!base) return null;
  const encoded = encodeURIComponent(token);
  let url: URL;
  try {
    url = base.includes("{token}") ? new URL(base.split("{token}").join(encoded)) : new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!base.includes("{token}")) {
    // Rota em fragmento (https://sga/#/agendar/agendamento): ?token= antes do # seria ignorado pela rota; o token vira
    // o último segmento do fragmento (que o navegador não envia ao servidor nem em Referer).
    if (url.hash.length > 1) url.hash = `${url.hash.replace(/\/+$/, "")}/${encoded}`;
    else url.searchParams.set("token", token);
  }
  return url.toString();
}

function layout(title: string, paragraphs: string[]): string {
  return [
    '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title></head>`,
    '<body style="font-family:Arial,Helvetica,sans-serif;line-height:1.5;color:#1f2937">',
    // Bloco já em HTML próprio (corpo formatado: <div> com <p>/<ul>) não é embrulhado em outro <p>.
    ...paragraphs.map((p) => (p.startsWith("<div>") ? p : `<p>${p}</p>`)),
    "</body></html>",
  ].join("");
}

const FOOTER = "Esta é uma mensagem automática; não responda a este e-mail.";
/** LGPD: o endereço do coordenador foi tratado só para enviar este convite; canal para corrigir ou eliminar o dado. */
const INVITE_DATA_NOTICE =
  "Seu e-mail de contato foi usado apenas para enviar este convite. Para corrigir ou pedir a eliminação desse dado, fale com o controlador de dados da instituição ou com o encarregado (DPO) indicado no aviso de privacidade do agendamento.";
const IGNORE_NOTICE = "Se você não fez este pedido, ignore esta mensagem: sem a confirmação, o horário é liberado.";
const LINK_UNAVAILABLE = "(link indisponível; procure a unidade)";
const MANAGE_LINK_LABEL = "Para consultar ou cancelar o agendamento, acesse:";
const CONFIRM_LINK_LABEL = "Para confirmar, acesse o link abaixo:";
const DEADLINE_LABEL = "Prazo para confirmar:";
const INSTRUCTIONS_LABEL = "Instruções:";

const clean = (value: string | null | undefined): string | null => value?.trim() || null;

/** Assunto personalizado: substitui as variáveis e só depois sanitiza (CR/LF/controles/tamanho); vazio => padrão. */
function customSubject(template: string | null | undefined, values: Record<string, string>, fallback: string): string {
  const t = clean(template);
  return (t && sanitizeHeader(fillTemplate(t, values))) || sanitizeHeader(fallback);
}

type CustomBody = { text: string; html: string; usesLink: boolean; usesVar: (name: string) => boolean };

/**
 * Corpo personalizado: texto com as variáveis substituídas em UMA passada e o HTML equivalente. O texto do admin aceita
 * Markdown mínimo (**negrito**, *itálico*, lista com "- "); as variáveis ficam protegidas por marcadores durante a
 * formatação (o valor injetado nunca é reinterpretado como Markdown) e o HTML é todo escapado antes de virar tag
 * (`{link}` vira <a>). Variável sem valor (fora do conjunto do e-mail) fica literal.
 */
function renderCustomBody(template: string, values: Record<string, string>, link: string | null): CustomBody {
  const parts = tokenizeTemplate(template);
  const raw: string[] = [];
  const html: string[] = [];
  const masked = parts
    .map((part) => {
      if (part.kind === "text") return stripPrivateMarkers(part.text);
      let text: string;
      let rich: string;
      if (part.name === "link") {
        text = link ?? LINK_UNAVAILABLE;
        rich = link ? `<a href="${escapeHtml(link)}">${escapeHtml(link)}</a>` : escapeHtml(LINK_UNAVAILABLE);
      } else {
        text = Object.prototype.hasOwnProperty.call(values, part.name) ? values[part.name] : `{${part.name}}`;
        rich = escapeHtml(text);
      }
      raw.push(text);
      html.push(rich);
      return `${VAR_OPEN}${raw.length - 1}${VAR_CLOSE}`;
    })
    .join("");
  const unmask = (value: string, table: string[]) => value.replace(new RegExp(`${VAR_OPEN}(\\d+)${VAR_CLOSE}`, "g"), (_m, i: string) => table[Number(i)] ?? "");
  const names = new Set(parts.flatMap((p) => (p.kind === "var" ? [p.name] : [])));
  return {
    text: unmask(markdownToText(masked), raw),
    html: unmask(markdownToHtml(masked), html),
    usesLink: names.has("link"),
    usesVar: (name) => names.has(name),
  };
}

export function renderConfirmation(data: ConfirmationEmailData): EmailContent {
  const when = formatSlot(data.slotStart, data.timezone);
  const name = firstName(data.donorName);
  const greeting = name ? `Olá, ${name}!` : "Olá!";
  const instructions = data.instructions?.trim() || null;
  const customBody = clean(data.custom?.body);
  const subject = customSubject(
    data.custom?.subject,
    { nome: name, agenda: data.agendaName, data_hora: when },
    `Agendamento confirmado - ${data.agendaName}`,
  );
  if (customBody) {
    const body = renderCustomBody(customBody, { nome: name, agenda: data.agendaName, data_hora: when }, data.manageUrl);
    const appendLink = !body.usesLink && data.manageUrl;
    const customText = [
      body.text,
      ...(instructions ? ["", INSTRUCTIONS_LABEL, instructions] : []),
      ...(appendLink ? ["", MANAGE_LINK_LABEL, data.manageUrl!] : []),
      "",
      FOOTER,
    ].join("\n");
    const customHtml = layout("Agendamento confirmado", [
      body.html,
      ...(instructions ? [`<strong>${escapeHtml(INSTRUCTIONS_LABEL)}</strong><br>${textToHtml(instructions)}`] : []),
      ...(appendLink ? [`${escapeHtml(MANAGE_LINK_LABEL)} <a href="${escapeHtml(data.manageUrl!)}">${escapeHtml(data.manageUrl!)}</a>`] : []),
      `<small>${escapeHtml(FOOTER)}</small>`,
    ]);
    return { subject, text: customText, html: customHtml };
  }

  const text = [
    greeting,
    "",
    `Seu agendamento em "${data.agendaName}" está confirmado para ${when}.`,
    ...(instructions ? ["", INSTRUCTIONS_LABEL, instructions] : []),
    ...(data.manageUrl ? ["", MANAGE_LINK_LABEL, data.manageUrl] : []),
    "",
    FOOTER,
  ].join("\n");

  const html = layout("Agendamento confirmado", [
    escapeHtml(greeting),
    `Seu agendamento em <strong>${escapeHtml(data.agendaName)}</strong> está confirmado para <strong>${escapeHtml(when)}</strong>.`,
    ...(instructions ? [`<strong>${escapeHtml(INSTRUCTIONS_LABEL)}</strong><br>${textToHtml(instructions)}`] : []),
    ...(data.manageUrl
      ? [`${escapeHtml(MANAGE_LINK_LABEL)} <a href="${escapeHtml(data.manageUrl)}">${escapeHtml(data.manageUrl)}</a>`]
      : []),
    `<small>${escapeHtml(FOOTER)}</small>`,
  ]);

  return { subject, text, html };
}

/**
 * Pedido de confirmação. Vai para um endereço ainda não verificado: sem nome do doador, sem instruções e
 * sem nenhum dado além da agenda e do horário (quem não pediu só vê "ignore esta mensagem").
 */
export function renderConfirmationRequest(data: ConfirmationRequestEmailData): EmailContent {
  const when = formatSlot(data.slotStart, data.timezone);
  const deadline = formatSlot(data.expiresAt, data.timezone);
  const ignore = IGNORE_NOTICE;
  const customBody = clean(data.custom?.body);
  const subject = customSubject(
    data.custom?.subject,
    { agenda: data.agendaName, data_hora: when, prazo: deadline },
    `Confirme seu agendamento - ${data.agendaName}`,
  );
  if (customBody) {
    const body = renderCustomBody(customBody, { agenda: data.agendaName, data_hora: when, prazo: deadline }, data.confirmUrl);
    const linkLines = body.usesLink ? [] : data.confirmUrl ? [CONFIRM_LINK_LABEL, data.confirmUrl] : [LINK_UNAVAILABLE];
    const addDeadline = !body.usesVar("prazo");
    const customText = [
      body.text,
      ...(linkLines.length ? ["", ...linkLines] : []),
      ...(addDeadline ? ["", `${DEADLINE_LABEL} ${deadline}.`] : []),
      "",
      ignore,
      "",
      FOOTER,
    ].join("\n");
    const customHtml = layout("Confirme seu agendamento", [
      body.html,
      ...(body.usesLink
        ? []
        : [
            data.confirmUrl
              ? `${escapeHtml(CONFIRM_LINK_LABEL)} <a href="${escapeHtml(data.confirmUrl)}">${escapeHtml(data.confirmUrl)}</a>`
              : escapeHtml(LINK_UNAVAILABLE),
          ]),
      ...(addDeadline ? [`${escapeHtml(DEADLINE_LABEL)} <strong>${escapeHtml(deadline)}</strong>.`] : []),
      escapeHtml(ignore),
      `<small>${escapeHtml(FOOTER)}</small>`,
    ]);
    return { subject, text: customText, html: customHtml };
  }

  const text = [
    "Olá!",
    "",
    `Recebemos um pedido de agendamento em "${data.agendaName}" para ${when}.`,
    `Para confirmar, acesse o link abaixo até ${deadline}:`,
    ...(data.confirmUrl ? [data.confirmUrl] : [LINK_UNAVAILABLE]),
    "",
    ignore,
    "",
    FOOTER,
  ].join("\n");

  const html = layout("Confirme seu agendamento", [
    "Olá!",
    `Recebemos um pedido de agendamento em <strong>${escapeHtml(data.agendaName)}</strong> para <strong>${escapeHtml(when)}</strong>.`,
    data.confirmUrl
      ? `Para confirmar, acesse até <strong>${escapeHtml(deadline)}</strong>: <a href="${escapeHtml(data.confirmUrl)}">${escapeHtml(data.confirmUrl)}</a>`
      : `Para confirmar até <strong>${escapeHtml(deadline)}</strong>, procure a unidade (link indisponível).`,
    escapeHtml(ignore),
    `<small>${escapeHtml(FOOTER)}</small>`,
  ]);

  return { subject, text, html };
}

export function renderCancellation(data: CancellationEmailData): EmailContent {
  const when = formatSlot(data.slotStart, data.timezone);
  const name = firstName(data.donorName);
  const greeting = name ? `Olá, ${name}!` : "Olá!";

  const text = [
    greeting,
    "",
    `Seu agendamento em "${data.agendaName}" para ${when} foi cancelado.`,
    "Se quiser, faça um novo agendamento pelo site.",
    "",
    FOOTER,
  ].join("\n");

  const html = layout("Agendamento cancelado", [
    escapeHtml(greeting),
    `Seu agendamento em <strong>${escapeHtml(data.agendaName)}</strong> para <strong>${escapeHtml(when)}</strong> foi cancelado.`,
    "Se quiser, faça um novo agendamento pelo site.",
    `<small>${escapeHtml(FOOTER)}</small>`,
  ]);

  return { subject: sanitizeHeader(`Agendamento cancelado - ${data.agendaName}`), text, html };
}

/**
 * Aviso de tentativa duplicada (resposta pública uniforme: quem tentou de novo não fica sabendo se já havia
 * agendamento). Vai só para o endereço do agendamento existente, sem token, sem nome e sem nada do novo
 * pedido: o titular fica sabendo da tentativa e onde está o link que ele já recebeu.
 */
export function renderDuplicateAttempt(data: DuplicateAttemptEmailData): EmailContent {
  const when = formatSlot(data.slotStart, data.timezone);
  const state = data.pendingConfirmation ? "um pedido de agendamento aguardando confirmação" : "um agendamento";
  const where = data.pendingConfirmation
    ? "Para confirmá-lo, use o link do e-mail anterior antes do prazo indicado nele."
    : "Para consultar ou cancelar, use o link do e-mail de confirmação que você recebeu.";
  const notYou = "Se não foi você, nada muda: nenhum novo agendamento foi criado.";

  const text = [
    "Olá!",
    "",
    `Recebemos uma nova tentativa de agendamento em "${data.agendaName}" com os seus dados, mas você já tem ${state} para ${when} neste dia.`,
    where,
    notYou,
    "",
    FOOTER,
  ].join("\n");

  const html = layout("Você já tem um agendamento", [
    "Olá!",
    `Recebemos uma nova tentativa de agendamento em <strong>${escapeHtml(data.agendaName)}</strong> com os seus dados, mas você já tem ${escapeHtml(state)} para <strong>${escapeHtml(when)}</strong> neste dia.`,
    escapeHtml(where),
    escapeHtml(notYou),
    `<small>${escapeHtml(FOOTER)}</small>`,
  ]);

  return { subject: sanitizeHeader(`Você já tem um agendamento - ${data.agendaName}`), text, html };
}

export type DonorRecoveryCodeEmailData = {
  code: string;
  purpose: "PREFILL" | "ERASE";
  /** Validade do código em minutos. */
  ttlMinutes: number;
};

/**
 * Código de recuperação do cadastro de doador: SÓ o código, a validade e o "ignore se não foi você". Sem nome,
 * sem link e sem dado do cadastro (o pedido é público e pode vir de terceiro).
 */
export function renderDonorRecoveryCode(data: DonorRecoveryCodeEmailData): EmailContent {
  const action = data.purpose === "ERASE" ? "excluir o seu cadastro de doador" : "recuperar os seus dados de doador";
  const validity = `O código vale por ${data.ttlMinutes} minutos e só pode ser usado uma vez.`;
  const ignore = "Se não foi você, ignore esta mensagem: nada será feito sem o código.";

  const text = [`Seu código para ${action}: ${data.code}`, "", validity, ignore, "", FOOTER].join("\n");

  const html = layout("Seu código de verificação", [
    `Seu código para ${escapeHtml(action)}: <strong>${escapeHtml(data.code)}</strong>`,
    escapeHtml(validity),
    escapeHtml(ignore),
    `<small>${escapeHtml(FOOTER)}</small>`,
  ]);

  return { subject: "Seu código de verificação", text, html };
}

export type CampaignInviteEmailData = {
  campaignName: string;
  /** Link de convite (montado pelo sistema com a origem pública; nunca texto livre). */
  inviteUrl: string;
  /** Versão curta do mesmo link, quando existe. */
  shortUrl?: string | null;
};

/**
 * Convite da campanha fechada ao coordenador do parceiro: nome da campanha e o link. Sem nome de pessoa nem dado de doador.
 * O link é de uso restrito: quem tem o link agenda; vale só com a campanha ativa e dentro da janela de inscrição.
 */
export function renderCampaignInvite(data: CampaignInviteEmailData): EmailContent {
  const intro = `Você recebeu o convite para a campanha "${data.campaignName}". Compartilhe o link abaixo apenas com as pessoas que devem agendar:`;
  const validity = "O link só funciona enquanto a campanha estiver ativa e dentro do período de inscrição.";
  const replaced = "Se um novo link for gerado, este deixa de funcionar.";
  const short = data.shortUrl ? `Versão curta: ${data.shortUrl}` : null;

  const text = [intro, data.inviteUrl, ...(short ? ["", short] : []), "", validity, replaced, "", INVITE_DATA_NOTICE, "", FOOTER].join("\n");
  const link = (url: string) => `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
  const html = layout("Convite para campanha", [
    escapeHtml(intro),
    link(data.inviteUrl),
    ...(data.shortUrl ? [`Versão curta: ${link(data.shortUrl)}`] : []),
    escapeHtml(validity),
    escapeHtml(replaced),
    `<small>${escapeHtml(INVITE_DATA_NOTICE)}</small>`,
    `<small>${escapeHtml(FOOTER)}</small>`,
  ]);
  return { subject: sanitizeHeader(`Convite - ${data.campaignName}`), text, html };
}
