/**
 * Adapters Prisma das portas do webhook de respostas (application/convocacaoConversaPorts.ts), todos presos à MESMA transação.
 *
 * Por que dbUnscoped (arquivo na allowlist do architecture.test.ts, mesma linha dos resolvers públicos): a mensagem chega de um
 * telefone, sem empresa no contexto. A conversa é localizada pela chave HMAC do telefone, que é GLOBAL por desenho (índice único parcial
 * hemovida_conv_conversa_aberta_telefone_key: no máximo uma conversa aberta por chave, em todas as empresas). Regras deste arquivo:
 *  - leitura de conversa: só pela chave (nunca por id vindo do cliente), devolvendo a empresa dona da linha;
 *  - toda escrita em tabela escopada (conversa, envio) usa o id da conversa travada ou grava empresaOperadoraId EXPLÍCITO dela;
 *  - bloqueio e inbox são tabelas globais (sem empresa); o cancelamento de pendentes e a revogação dos links de agendamento são
 *    deliberadamente de TODAS as empresas (quem pediu para parar não recebe de ninguém) e só trocam o status/limpam telefone e texto,
 *    ou zeram hash/validade do link, filtrando pela chave.
 */
import type { Prisma } from "@prisma/client";
import { dbUnscoped } from "../../../../platform/db/prisma.ts";
import type {
  ConversaPersistida,
  RepositoriosResposta,
  UnidadeDeTrabalho,
} from "../../application/convocacaoConversaPorts.ts";
import type { EstadoConversa, Permanencia } from "../../domain/convocacaoConversa.ts";

type ConversaRow = {
  id: number;
  empresaOperadoraId: number;
  convocacaoId: number;
  registro: string;
  agendaId: number | null;
  estado: string;
  permanencia: string | null;
  reformulacoes: number;
  expiraEm: Date;
  respondidaEm: Date | null;
  encerradaEm: Date | null;
};

function toConversa(r: ConversaRow): ConversaPersistida {
  return {
    id: r.id,
    empresaOperadoraId: r.empresaOperadoraId,
    convocacaoId: r.convocacaoId,
    registro: r.registro,
    agendaId: r.agendaId,
    respondidaEm: r.respondidaEm,
    encerradaEm: r.encerradaEm,
    conversa: {
      estado: r.estado as EstadoConversa,
      permanencia: r.permanencia as Permanencia | null,
      reformulacoes: Number(r.reformulacoes),
      expiraEm: r.expiraEm,
    },
  };
}

export function repositoriosResposta(tx: Prisma.TransactionClient): RepositoriosResposta {
  return {
    conversas: {
      async buscarAberta(chaves) {
        if (chaves.length === 0) return null;
        // FOR UPDATE OF c: duas mensagens do mesmo telefone transicionam em série (a segunda relê o estado já gravado).
        const rows = await tx.$queryRaw<ConversaRow[]>`
          /* tenant-ok: webhook sem empresa; a conversa é achada pela chave global do telefone e devolve a empresa dona */
          SELECT c."id", c."empresa_operadora_id" AS "empresaOperadoraId", c."convocacao_id" AS "convocacaoId", c."registro",
                 v."agenda_id" AS "agendaId", c."estado", c."permanencia", c."reformulacoes", c."expira_em" AS "expiraEm",
                 c."respondida_em" AS "respondidaEm", c."encerrada_em" AS "encerradaEm"
          FROM "hemovida_convocacao_conversa" c
          JOIN "hemovida_convocacao" v ON v."id" = c."convocacao_id" AND v."empresa_operadora_id" = c."empresa_operadora_id"
          WHERE c."telefone_chave" = ANY(${[...chaves]}::text[])
            AND (c."estado" = 'AGUARDANDO_RESPOSTA' OR (c."estado" = 'RECUSADA' AND c."permanencia" = 'PENDENTE'))
          ORDER BY c."id" DESC
          LIMIT 1
          FOR UPDATE OF c`;
        return rows[0] ? toConversa(rows[0]) : null;
      },

      async buscarRecente(chaves, desde) {
        if (chaves.length === 0) return null;
        const rows = await tx.$queryRaw<ConversaRow[]>`
          /* tenant-ok: webhook sem empresa (PARAR sem conversa aberta); devolve a empresa dona da conversa mais recente */
          SELECT c."id", c."empresa_operadora_id" AS "empresaOperadoraId", c."convocacao_id" AS "convocacaoId", c."registro",
                 v."agenda_id" AS "agendaId", c."estado", c."permanencia", c."reformulacoes", c."expira_em" AS "expiraEm",
                 c."respondida_em" AS "respondidaEm", c."encerrada_em" AS "encerradaEm"
          FROM "hemovida_convocacao_conversa" c
          JOIN "hemovida_convocacao" v ON v."id" = c."convocacao_id" AND v."empresa_operadora_id" = c."empresa_operadora_id"
          WHERE c."telefone_chave" = ANY(${[...chaves]}::text[]) AND c."created_at" >= ${desde}
          ORDER BY c."created_at" DESC, c."id" DESC
          LIMIT 1
          FOR UPDATE OF c`;
        return rows[0] ? toConversa(rows[0]) : null;
      },

      async salvar(id, { conversa, respondidaEm, encerradaEm, agora }) {
        await tx.hemovidaConvocacaoConversa.update({
          where: { id },
          data: {
            estado: conversa.estado,
            permanencia: conversa.permanencia,
            reformulacoes: conversa.reformulacoes,
            respondidaEm,
            encerradaEm,
            updatedAt: agora,
          },
        });
      },

      /** Só o hash do token (o token em claro vive só no texto da resposta, apagado no SENT/FAILED). Empresa da conversa explícita. */
      async gravarLink({ id, empresaOperadoraId }, { tokenHash, expiraEm }) {
        await tx.hemovidaConvocacaoConversa.updateMany({
          where: { id, empresaOperadoraId },
          data: { linkTokenHash: tokenHash, linkExpiraEm: expiraEm },
        });
      },
    },

    inbox: {
      async jaProcessada(hash) {
        return (await tx.hemovidaWhatsappInbox.findUnique({ where: { mensagemHash: hash }, select: { id: true } })) !== null;
      },

      async registrar(hash, resultado, recebidaEm) {
        // ON CONFLICT DO NOTHING: a reentrega concorrente espera o índice único e não volta linha (=> DUPLICADO, sem erro na transação).
        const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
          INSERT INTO "hemovida_whatsapp_inbox" ("mensagem_hash", "resultado", "recebida_em")
          VALUES (${hash}, ${resultado}, ${recebidaEm})
          ON CONFLICT ("mensagem_hash") DO NOTHING
          RETURNING "id"`;
        return rows[0] ? BigInt(rows[0].id) : null;
      },
    },

    envios: {
      async enfileirar(e) {
        await tx.hemovidaConvocacaoEnvio.create({
          data: {
            empresaOperadoraId: e.empresaOperadoraId,
            convocacaoId: e.convocacaoId,
            registro: e.registro,
            tipo: e.tipo,
            telefone: e.telefone,
            telefoneChave: e.telefoneChave,
            conversaId: e.conversaId,
            origemInboundId: e.origemInboundId,
            texto: e.texto,
          },
          select: { id: true },
        });
      },
    },

    bloqueios: {
      async bloquear(telefoneChave, chaveVersao, motivo) {
        const { count } = await tx.hemovidaBloqueioContato.createMany({ data: [{ telefoneChave, chaveVersao, motivo }], skipDuplicates: true });
        return count > 0;
      },

      /**
       * Só envios PENDING (SENDING já está com o worker). telefone/texto apagados como no SENT/FAILED (LGPD).
       * Os envios de CONVOCACAO só passam a ter telefone_chave quando a fatia 3 (worker/seleção) gravá-la na criação.
       */
      async cancelarPendentes(telefoneChave) {
        await tx.hemovidaConvocacaoEnvio.updateMany({
          where: { telefoneChave, status: "PENDING" },
          data: { status: "CANCELED", lastError: "CONTATO_BLOQUEADO", telefone: null, texto: null },
        });
      },

      /** Mesma linha do cancelamento: pela chave, em todas as empresas, e só zera hash/validade do link (nada mais da conversa muda). */
      async revogarLinks(telefoneChave) {
        await tx.hemovidaConvocacaoConversa.updateMany({
          where: { telefoneChave, linkTokenHash: { not: null } },
          data: { linkTokenHash: null, linkExpiraEm: null },
        });
      },
    },
  };
}

export const unidadeDeTrabalhoResposta: UnidadeDeTrabalho = {
  transacao(fn) {
    return dbUnscoped().$transaction((tx) => fn(repositoriosResposta(tx)));
  },
};
