/**
 * E-mail institucional "Nossa missão também é salvar vidas" (aviso interno de estoque crítico). Funções puras.
 * O layout e os textos são FIXOS (arte aprovada pelo HEMOSE); só variam o nome do destinatário, o estoque dos 8 tipos, a data da
 * leitura e o link de agendamento. Tudo o que varia passa por `escapeHtml`.
 * Tabelas e estilos inline por causa dos clientes de e-mail; as imagens vão por `cid:` (estoqueEmailImagens.ts).
 */
import type { NivelPainel, PainelEstoque } from "../domain/estoquePainel.ts";
import { escapeHtml, type EmailContent } from "./emailTemplates.ts";
import { cid, type ImagemCid } from "./estoqueEmailImagens.ts";
import { doisPrimeirosNomes } from "./notificacaoInternaTemplate.ts";

export type EstoqueEmailData = {
  subject: string;
  /** Nome cadastrado do destinatário (saudação com os dois primeiros). */
  nome: string | null | undefined;
  painel: PainelEstoque;
  timeZone: string;
  /** Página pública de agendamento da empresa; null (sem origem pública configurada) => sem botão. */
  linkAgendamento: string | null;
};

/** Saudação de quem não tem nome cadastrado. */
const SEM_NOME = "colega";

const NIVEL: Record<NivelPainel, { ponto: ImagemCid; label: string }> = {
  EMERGENCIA: { ponto: "ponto-emergencia@hemose", label: "Emergência" },
  CRITICO: { ponto: "ponto-critico@hemose", label: "Crítico" },
  ALERTA: { ponto: "ponto-alerta@hemose", label: "Alerta" },
  ADEQUADO: { ponto: "ponto-adequado@hemose", label: "Adequado" },
  SEM_DADOS: { ponto: "ponto-sem-dados@hemose", label: "Sem dados" },
};

const FUNDO = "#f7cfd3";
const VERMELHO = "#c8102e";
const VINHO = "#6b0f1e";
const TEXTO = "#3a1118";
const FONTE = "'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const FONTE_BLACK = `'Segoe UI Black',${FONTE}`;

const TITULO = "Nossa missão também é salvar vidas.";
const CHAMADA = "Doe sangue. Faça parte dessa missão.";
const AVISO = "O HEMOSE está com níveis críticos de estoque para alguns tipos sanguíneos. Um único gesto seu pode ajudar a salvar";
const COMPARTILHE = "Não pode doar agora? Compartilhe esta mensagem.";
const COMUNICACAO = "Esta comunicação foi enviada pela ASTEC – Assessoria de Tecnologia, em apoio às ações de captação de doadores de sangue do HEMOSE.";

/** "O-" -> "O−" (sinal de menos tipográfico, da mesma largura do "+"). */
const rotuloTipo = (tipo: string): string => tipo.replace("-", "−");
const dataDe = (d: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("pt-BR", { timeZone, day: "2-digit", month: "2-digit", year: "numeric" }).format(d);

const TABELA = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';
const secao = (estilo: string, conteudo: string, cor = "#ffffff", classe = "pad"): string =>
  `<tr><td class="${classe}" bgcolor="${cor}" style="background:${cor};${estilo}">${conteudo}</td></tr>`;
const imagem = (id: ImagemCid, alt: string, largura: number, altura: number, extra = ""): string =>
  `<img src="${cid(id)}" alt="${escapeHtml(alt)}" width="${largura}" height="${altura}" style="display:block;border:0;${extra}">`;
/** Ícone decorativo na linha do texto (o rótulo ao lado já diz a situação). */
const icone = (id: ImagemCid, largura: number, altura: number, extra: string): string =>
  `<img src="${cid(id)}" alt="" width="${largura}" height="${altura}" style="border:0;${extra}">`;

function celulaTipo({ tipo, nivel }: PainelEstoque["itens"][number]): string {
  const { ponto, label } = NIVEL[nivel];
  return [
    '<td width="25%" align="center" valign="top" style="padding:0 0 15px">',
    `<table ${TABELA} align="center"><tr><td width="52" height="52" align="center" valign="middle" bgcolor="${VERMELHO}" style="width:52px;height:52px;background:${VERMELHO};border-radius:8px 26px 26px 26px;font-family:${FONTE};font-size:18px;font-weight:700;color:#ffffff;white-space:nowrap">${escapeHtml(rotuloTipo(tipo))}</td></tr></table>`,
    `<div class="nivel" style="padding-top:5px;font-family:${FONTE};font-size:15px;line-height:22px;font-weight:600;color:${TEXTO};white-space:nowrap">${icone(ponto, 15, 15, "margin-right:7px;vertical-align:-2px")}${label}</div>`,
    "</td>",
  ].join("");
}

function htmlDe(data: EstoqueEmailData, saudacao: string, atualizado: string): string {
  const linha = (inicio: number) => `<tr>${data.painel.itens.slice(inicio, inicio + 4).map(celulaTipo).join("")}</tr>`;
  const botao = data.linkAgendamento
    ? `<table ${TABELA} align="center"><tr><td align="center" bgcolor="${VERMELHO}" style="background:${VERMELHO};border-radius:31px"><a href="${escapeHtml(data.linkAgendamento)}" style="display:inline-block;padding:15px 41px 17px;font-family:${FONTE};font-size:19px;line-height:30px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:31px">${icone("coracao@hemose", 21, 19, "margin-right:13px;vertical-align:-3px")}Quero doar sangue</a></td></tr></table>`
    : "";
  return [
    '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light">',
    `<title>${escapeHtml(TITULO)}</title>`,
    "<style>@media (max-width:640px){.fora{padding:0!important}.pad{padding-left:20px!important;padding-right:20px!important}.painel{padding-left:6px!important;padding-right:6px!important}.logo{width:90px!important}.logo img{width:74px!important;height:85px!important}.titulo{font-size:28px!important;line-height:34px!important}.col{display:block!important;width:100%!important;padding-left:0!important;padding-bottom:10px!important}.fluida{width:100%!important;height:auto!important}.nivel{font-size:12px!important}.nivel img{width:11px!important;height:11px!important;margin-right:4px!important;vertical-align:-1px!important}}</style>",
    `</head><body style="margin:0;padding:0;background:${FUNDO}">`,
    `<table ${TABELA} width="100%" bgcolor="${FUNDO}" style="background:${FUNDO}"><tr><td class="fora" align="center" style="padding:28px 0 72px">`,
    `<table ${TABELA} width="640" style="width:100%;max-width:640px">`,
    `<tr><td bgcolor="${VERMELHO}" style="background:${VERMELHO};font-size:0;line-height:0">${imagem("arte-topo@hemose", "", 640, 140, "width:100%;height:auto")}</td></tr>`,
    secao(
      "padding:14px 44px 35px",
      `<h1 class="titulo" style="margin:0;font-family:${FONTE_BLACK};font-size:34px;line-height:40px;font-weight:900;color:#ffffff">Nossa missão também<br>é salvar vidas.</h1><p style="margin:7px 0 0;font-family:${FONTE};font-size:17px;line-height:24px;font-style:italic;color:#ffffff">${CHAMADA}</p>`,
      VERMELHO,
    ),
    secao("padding:32px 44px 28px", `<p style="margin:0;font-family:${FONTE};font-size:16px;line-height:27px;color:${TEXTO}"><strong>${escapeHtml(saudacao)}</strong> ${AVISO} <strong>até quatro vidas.</strong></p>`),
    secao(
      "padding:21px 26px 9px",
      `<h2 style="margin:0;font-family:${FONTE};font-size:18px;line-height:26px;font-weight:700;color:${VINHO};text-align:center">Estoque de sangue</h2><p style="margin:4px 0 19px;font-family:${FONTE};font-size:13px;line-height:20px;color:${VINHO};text-align:center">Atualizado em: ${atualizado}</p><table ${TABELA} width="100%">${linha(0)}${linha(4)}</table>`,
      "#ffe1e3",
      "painel",
    ),
    secao("padding:30px 44px 29px", `${botao}<p style="margin:${botao ? "15px" : "0"} 0 0;font-family:${FONTE};font-size:15px;line-height:24px;color:${TEXTO};text-align:center">${COMPARTILHE}</p>`),
    secao(
      "padding:17px 40px",
      `<table ${TABELA} width="100%"><tr><td class="col" width="281" valign="middle" style="font-family:${FONTE_BLACK};font-size:18px;line-height:22px;font-weight:900;color:#ffffff">Juntos, somos mais fortes.<br>Juntos, salvamos vidas.</td><td class="col" valign="middle" style="font-family:${FONTE};font-size:13px;line-height:22px;color:#ffffff"><strong style="white-space:nowrap">Fundação de Saúde Parreiras Horta | HEMOSE</strong><br>Cuidar das pessoas é a nossa missão.</td></tr></table>`,
      VINHO,
    ),
    secao(
      "padding:22px 40px",
      `<table ${TABELA} width="100%"><tr><td class="logo" width="128" valign="middle">${imagem("astec@hemose", "ASTEC – Assessoria de Tecnologia", 100, 115)}</td><td valign="middle" style="font-family:${FONTE};font-size:13px;line-height:19px;color:#454b59"><strong style="color:#13418e">COMUNICAÇÃO INSTITUCIONAL</strong><p style="margin:7px 0">${COMUNICACAO}</p><strong>ASTEC | Assessoria de Tecnologia</strong><br>Tecnologia a serviço da saúde, da gestão e das pessoas.</td></tr></table>`,
    ),
    `<tr><td bgcolor="#13418e" style="background:#13418e;font-size:0;line-height:0">${imagem("governo@hemose", "FSPH HEMOSE | Secretaria de Estado da Saúde | Governo do Estado de Sergipe", 640, 132, "width:100%;height:auto")}</td></tr>`,
    "</table></td></tr></table></body></html>",
  ].join("");
}

function textoDe(data: EstoqueEmailData, saudacao: string, atualizado: string): string {
  return [
    `${TITULO}\n${CHAMADA}`,
    `${saudacao} ${AVISO} até quatro vidas.`,
    `Estoque de sangue (atualizado em ${atualizado})\n${data.painel.itens.map((i) => `${i.tipo}: ${NIVEL[i.nivel].label}`).join("\n")}`,
    data.linkAgendamento ? `Quero doar sangue: ${data.linkAgendamento}` : null,
    COMPARTILHE,
    "Juntos, somos mais fortes. Juntos, salvamos vidas.\nFundação de Saúde Parreiras Horta | HEMOSE",
    `--\n${COMUNICACAO}\nPara deixar de receber, peça ao administrador do SGA para descadastrar seu e-mail.`,
  ]
    .filter((bloco) => bloco !== null)
    .join("\n\n");
}

export function renderEstoqueEmail(data: EstoqueEmailData): EmailContent {
  const saudacao = `Olá, ${(data.nome && doisPrimeirosNomes(data.nome)) || SEM_NOME}!`;
  const atualizado = dataDe(data.painel.lidoEm, data.timeZone);
  return { subject: data.subject, text: textoDe(data, saudacao, atualizado), html: htmlDe(data, saudacao, atualizado) };
}
