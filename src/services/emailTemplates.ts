/**
 * Templates dos e-mails da Captação (texto + HTML). Funções puras.
 *
 * Segurança:
 * - Todo valor interpolado no HTML passa por `escapeHtml`; as instruções do admin são TEXTO PURO
 *   (escapadas e com quebras de linha convertidas em <br>), nunca HTML confiável.
 * - O assunto passa por `sanitizeHeader` (sem CR/LF/controles => sem injeção de cabeçalho).
 * - O link de cancelamento só é montado com base http(s) e token codificado.
 */
export type EmailContent = { subject: string; text: string; html: string };

export type ConfirmationEmailData = {
  donorName: string;
  agendaName: string;
  slotStart: Date;
  timezone: string;
  instructions: string | null;
  /** Link para consultar/cancelar (null se CAPTACAO_PUBLIC_BASE_URL não estiver configurada). */
  manageUrl: string | null;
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
    ...paragraphs.map((p) => `<p>${p}</p>`),
    "</body></html>",
  ].join("");
}

const FOOTER = "Esta é uma mensagem automática; não responda a este e-mail.";

export function renderConfirmation(data: ConfirmationEmailData): EmailContent {
  const when = formatSlot(data.slotStart, data.timezone);
  const name = firstName(data.donorName);
  const greeting = name ? `Olá, ${name}!` : "Olá!";
  const instructions = data.instructions?.trim() || null;

  const text = [
    greeting,
    "",
    `Seu agendamento em "${data.agendaName}" está confirmado para ${when}.`,
    ...(instructions ? ["", "Instruções:", instructions] : []),
    ...(data.manageUrl ? ["", "Para consultar ou cancelar o agendamento, acesse:", data.manageUrl] : []),
    "",
    FOOTER,
  ].join("\n");

  const html = layout("Agendamento confirmado", [
    escapeHtml(greeting),
    `Seu agendamento em <strong>${escapeHtml(data.agendaName)}</strong> está confirmado para <strong>${escapeHtml(when)}</strong>.`,
    ...(instructions ? [`<strong>Instruções:</strong><br>${textToHtml(instructions)}`] : []),
    ...(data.manageUrl
      ? [`Para consultar ou cancelar o agendamento, acesse: <a href="${escapeHtml(data.manageUrl)}">${escapeHtml(data.manageUrl)}</a>`]
      : []),
    `<small>${escapeHtml(FOOTER)}</small>`,
  ]);

  return { subject: sanitizeHeader(`Agendamento confirmado - ${data.agendaName}`), text, html };
}

/**
 * Pedido de confirmação. Vai para um endereço ainda não verificado: sem nome do doador, sem instruções e
 * sem nenhum dado além da agenda e do horário (quem não pediu só vê "ignore esta mensagem").
 */
export function renderConfirmationRequest(data: ConfirmationRequestEmailData): EmailContent {
  const when = formatSlot(data.slotStart, data.timezone);
  const deadline = formatSlot(data.expiresAt, data.timezone);
  const ignore = "Se você não fez este pedido, ignore esta mensagem: sem a confirmação, o horário é liberado.";

  const text = [
    "Olá!",
    "",
    `Recebemos um pedido de agendamento em "${data.agendaName}" para ${when}.`,
    `Para confirmar, acesse o link abaixo até ${deadline}:`,
    ...(data.confirmUrl ? [data.confirmUrl] : ["(link indisponível; procure a unidade)"]),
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

  return { subject: sanitizeHeader(`Confirme seu agendamento - ${data.agendaName}`), text, html };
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
