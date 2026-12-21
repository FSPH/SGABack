/**
 * SENT de um envio do outbox + abertura da conversa da convocação, numa ÚNICA transação (chamado por
 * HemovidaConvocacaoRepository.marcarEnviado, no contexto da empresa do worker).
 *
 * Por que dbUnscoped (arquivo na allowlist do architecture.test.ts, mesma linha de convocacaoRespostaPrisma.ts): a conversa é única
 * por telefone em TODAS as empresas (índice único parcial hemovida_conv_conversa_aberta_telefone_key). Quando a convocação de uma
 * empresa chega a um telefone que tem conversa aberta com OUTRA empresa, essa conversa precisa virar SUBSTITUIDA na mesma transação
 * (senão o INSERT da nova violaria o índice e a resposta do doador cairia na conversa errada). Regras deste arquivo:
 *  - o envio é lido/atualizado com `empresaOperadoraId` EXPLÍCITO (a do contexto, passada pelo repositório) + id + status SENDING;
 *  - a conversa nova grava a empresa/convocação/registro/chave DO ENVIO lido acima (nunca de fora);
 *  - a única escrita cross-empresa é a troca de estado das conversas abertas da MESMA chave para SUBSTITUIDA (sem ler nem devolver
 *    nada delas);
 *  - advisory lock pela chave: dois SENT simultâneos para o mesmo telefone (empresas diferentes) se serializam em vez de um falhar no
 *    índice único (a mensagem já saiu: falhar aqui deixaria o envio SENDING e ele seria reenviado na recuperação).
 */
import { dbUnscoped } from "../../../../platform/db/prisma.ts";
import { CONVERSA_SUBSTITUIDA, abrirConversa } from "../../domain/convocacaoConversa.ts";
import { CHAVE_WHATSAPP_VERSAO } from "../../domain/telefone.ts";

/** SENT/FAILED/CANCELED apagam telefone e texto (LGPD). */
export const CLEARED_CONTENT = { telefone: null, texto: null } as const;

/** Namespace do advisory lock (pg_advisory_xact_lock(int, int)) da abertura de conversa por telefone. */
const LOCK_CONVERSA_TELEFONE = 7302;

const ESTADOS_ABERTOS = { OR: [{ estado: "AGUARDANDO_RESPOSTA" }, { estado: "RECUSADA", permanencia: "PENDENTE" }] };

export async function marcarEnviadoAbrindoConversa(empresaId: number, id: number, now: Date): Promise<void> {
  await dbUnscoped().$transaction(async (tx) => {
    const envio = await tx.hemovidaConvocacaoEnvio.findFirst({
      where: { id, empresaOperadoraId: empresaId, status: "SENDING" },
      select: { tipo: true, telefoneChave: true, convocacaoId: true, registro: true },
    });
    if (!envio) return; // outro finalizou (ou não é da empresa): nada muda
    const { count } = await tx.hemovidaConvocacaoEnvio.updateMany({
      where: { id, empresaOperadoraId: empresaId, status: "SENDING" },
      data: { status: "SENT", sentAt: now, lastError: null, ...CLEARED_CONTENT, updatedAt: now },
    });
    // Só a convocação abre conversa; sem chave (HMAC não configurada / envio antigo) não há como casar a resposta.
    if (count === 0 || envio.tipo !== "CONVOCACAO" || !envio.telefoneChave) return;

    const chave = envio.telefoneChave;
    await tx.$executeRaw`/* tenant-ok: advisory lock pela chave do telefone, sem tabela */ SELECT pg_advisory_xact_lock(${LOCK_CONVERSA_TELEFONE}::int, hashtext(${chave}::text))`;
    await tx.hemovidaConvocacaoConversa.updateMany({
      where: { telefoneChave: chave, ...ESTADOS_ABERTOS },
      data: { ...CONVERSA_SUBSTITUIDA, encerradaEm: now, updatedAt: now },
    });
    const conversa = abrirConversa(now);
    await tx.hemovidaConvocacaoConversa.create({
      data: {
        empresaOperadoraId: empresaId,
        convocacaoId: envio.convocacaoId,
        envioId: id,
        registro: envio.registro,
        telefoneChave: chave,
        chaveVersao: CHAVE_WHATSAPP_VERSAO,
        estado: conversa.estado,
        permanencia: conversa.permanencia,
        reformulacoes: conversa.reformulacoes,
        expiraEm: conversa.expiraEm,
      },
      select: { id: true },
    });
  });
}
