/**
 * Adapter do webhook da Evolution GO (whatsmeow) para o contrato neutro `InboundParser` (inbound.ts).
 *
 * ATENÇÃO: o formato do payload abaixo foi montado a partir da documentação/estrutura do whatsmeow (evento "Message" com `data.Info`
 * e `data.Message`) e AINDA NÃO FOI CONFIRMADO com uma entrega real. Quando o webhook for configurado de verdade, faça um teste de
 * integração manual (capturar um payload real, sem dados pessoais, e transformá-lo em fixture do teste) antes de confiar nos motivos
 * de descarte. Por isso tudo é `.passthrough()` e opcional: campo desconhecido nunca derruba a entrega.
 *
 * Mapeamento:
 *  - idMensagem <- data.Info.ID; instancia <- instanceId (top-level; comparado com EVOLUTION_INSTANCE_ID);
 *  - telefone   <- primeiro JID "@s.whatsapp.net" entre data.Info.Chat / Sender / SenderAlt (sem o sufixo de device ":NN"/agente ".N");
 *                  precisa ser brasileiro com DDI explícito (^55\d{10,11}$), senão SEM_TELEFONE;
 *  - texto      <- data.Message.conversation ou data.Message.extendedTextMessage.text;
 *  - recebidaEm <- data.Info.Timestamp (ISO; epoch em segundos/ms também é aceito; inválido => agora).
 * Ordem dos descartes: payload ilegível, evento, instância, fromMe, grupo, broadcast/status, newsletter, sem id, sem telefone,
 * edição, efêmera/visualização única, não-texto, texto vazio, antiga (> 72 h).
 */
import { z } from "zod";
import {
  autenticarSegredo,
  WebhookNaoConfiguradoError,
  type InboundParser,
  type MotivoIgnorado,
  type RequisicaoWebhook,
  type ResultadoParse,
} from "./inbound.ts";

/** Mensagem mais velha que isto é descartada (reentrega tardia / fila antiga do provedor). */
export const MAX_IDADE_MENSAGEM_MS = 72 * 60 * 60 * 1000;

const EVENTO_MENSAGEM = "Message";
const SUFIXO_USUARIO = "@s.whatsapp.net";

const InfoSchema = z
  .object({
    ID: z.string().optional(),
    Chat: z.string().optional(),
    Sender: z.string().optional(),
    SenderAlt: z.string().optional(),
    IsFromMe: z.boolean().optional(),
    IsGroup: z.boolean().optional(),
    Timestamp: z.union([z.string(), z.number()]).optional(),
    Edit: z.string().optional(),
  })
  .passthrough();

const MessageSchema = z
  .object({
    conversation: z.string().nullish(),
    extendedTextMessage: z.object({ text: z.string().nullish() }).passthrough().nullish(),
    editedMessage: z.unknown().optional(),
    protocolMessage: z.unknown().optional(),
    viewOnceMessage: z.unknown().optional(),
    viewOnceMessageV2: z.unknown().optional(),
    viewOnceMessageV2Extension: z.unknown().optional(),
    ephemeralMessage: z.unknown().optional(),
  })
  .passthrough();

const DataSchema = z
  .object({
    Info: InfoSchema,
    Message: MessageSchema.nullish(),
    IsEdit: z.boolean().optional(),
    IsEphemeral: z.boolean().optional(),
    IsViewOnce: z.boolean().optional(),
    IsViewOnceV2: z.boolean().optional(),
    IsViewOnceV2Extension: z.boolean().optional(),
  })
  .passthrough();

const EnvelopeSchema = z.object({ event: z.string().optional(), instanceId: z.string().optional(), data: z.unknown() }).passthrough();

type Info = z.infer<typeof InfoSchema>;
type Data = z.infer<typeof DataSchema>;

/** Dígitos do usuário de um JID "@s.whatsapp.net" ("5579999998888:12@s.whatsapp.net" => "5579999998888"); outro servidor => null. */
export function telefoneDoJid(jid: string | undefined): string | null {
  const m = /^(\d+)(?:[.:]\d+)*@s\.whatsapp\.net$/.exec((jid ?? "").trim());
  return m ? m[1] : null;
}

/**
 * Só celular/fixo BRASILEIRO com o DDI 55 explícito (55 + DDD + 8 ou 9 dígitos). O JID sempre traz o DDI: número de outro país não pode
 * seguir adiante, senão a canonização brasileira (chaveCanonicaWhatsapp aceita número sem 55) o confundiria com um doador real
 * (ex.: um número de 11 dígitos de outro país lido como DDD + celular).
 */
const TELEFONE_BR_RE = /^55\d{10,11}$/;

function primeiroTelefone(info: Info): string | null {
  for (const jid of [info.Chat, info.Sender, info.SenderAlt]) {
    if (jid?.trim().endsWith(SUFIXO_USUARIO)) {
      const tel = telefoneDoJid(jid);
      if (tel) return TELEFONE_BR_RE.test(tel) ? tel : null;
    }
  }
  return null;
}

function dataRecebida(ts: string | number | undefined, agora: Date): Date {
  if (ts === undefined || ts === "") return agora;
  const d = typeof ts === "number" ? new Date(ts < 1e12 ? ts * 1000 : ts) : new Date(ts);
  return Number.isNaN(d.getTime()) ? agora : d;
}

const chat = (info: Info) => (info.Chat ?? "").trim();

function ehEdicao(data: Data): boolean {
  return data.IsEdit === true || !!data.Info.Edit?.trim() || data.Message?.editedMessage != null || data.Message?.protocolMessage != null;
}

function ehEfemeraOuVisualizacaoUnica(data: Data): boolean {
  const m = data.Message;
  return (
    data.IsEphemeral === true ||
    data.IsViewOnce === true ||
    data.IsViewOnceV2 === true ||
    data.IsViewOnceV2Extension === true ||
    m?.viewOnceMessage != null ||
    m?.viewOnceMessageV2 != null ||
    m?.viewOnceMessageV2Extension != null ||
    m?.ephemeralMessage != null
  );
}

function textoDe(data: Data): string | null {
  const m = data.Message;
  if (typeof m?.conversation === "string") return m.conversation;
  if (typeof m?.extendedTextMessage?.text === "string") return m.extendedTextMessage.text;
  return null;
}

export type EvolutionGoInboundOpts = { env?: NodeJS.ProcessEnv; now?: () => Date };

export function createEvolutionGoInbound({ env = process.env, now = () => new Date() }: EvolutionGoInboundOpts = {}): InboundParser {
  const ignorar = (motivo: MotivoIgnorado): ResultadoParse => ({ ok: false, motivo });

  return {
    autenticar(req: RequisicaoWebhook) {
      autenticarSegredo(req, env);
      // Sem a instância esperada todo evento seria descartado em silêncio: melhor 503 (visível) que perder respostas.
      if (!env.EVOLUTION_INSTANCE_ID?.trim()) throw new WebhookNaoConfiguradoError(["EVOLUTION_INSTANCE_ID"]);
    },

    parse(corpo) {
      const envelope = EnvelopeSchema.safeParse(corpo);
      if (!envelope.success) return ignorar("PAYLOAD_INVALIDO");
      if (envelope.data.event !== EVENTO_MENSAGEM) return ignorar("EVENTO_NAO_MENSAGEM");
      const parsed = DataSchema.safeParse(envelope.data.data);
      if (!parsed.success) return ignorar("PAYLOAD_INVALIDO");
      const data = parsed.data;
      const info = data.Info;

      const instancia = (envelope.data.instanceId ?? "").trim();
      if (!instancia || instancia !== (env.EVOLUTION_INSTANCE_ID ?? "").trim()) return ignorar("INSTANCIA_DIFERENTE");
      if (info.IsFromMe === true) return ignorar("FROM_ME");
      if (info.IsGroup === true || chat(info).endsWith("@g.us")) return ignorar("GRUPO");
      if (chat(info).endsWith("@broadcast")) return ignorar("BROADCAST_STATUS");
      if (chat(info).endsWith("@newsletter")) return ignorar("NEWSLETTER");
      const idMensagem = (info.ID ?? "").trim();
      if (!idMensagem) return ignorar("SEM_ID");
      const telefone = primeiroTelefone(info);
      if (!telefone) return ignorar("SEM_TELEFONE");
      if (ehEdicao(data)) return ignorar("EDICAO");
      if (ehEfemeraOuVisualizacaoUnica(data)) return ignorar("EFEMERA_VIEW_ONCE");
      const texto = textoDe(data);
      if (texto === null) return ignorar("NAO_TEXTO");
      if (texto.trim() === "") return ignorar("TEXTO_VAZIO");
      const agora = now();
      const recebidaEm = dataRecebida(info.Timestamp, agora);
      if (agora.getTime() - recebidaEm.getTime() > MAX_IDADE_MENSAGEM_MS) return ignorar("ANTIGA");

      return { ok: true, mensagem: { idMensagem, instancia, telefone, texto, recebidaEm } };
    },
  };
}

/** Parser do processo (lê o env a cada chamada: rotação de segredo não exige restart do objeto). */
export const evolutionGoInbound: InboundParser = createEvolutionGoInbound();
