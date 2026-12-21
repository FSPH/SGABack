/**
 * Fakes em memória das portas do webhook de respostas (application/convocacaoConversaPorts.ts), usados pelo teste do caso de uso e
 * pelo teste da rota. A "transação" desfaz as escritas se `fn` lançar.
 */
import type {
  AtualizacaoConversa,
  ConversaPersistida,
  NovaRespostaEnvio,
  RepositoriosResposta,
  TelefoneChaveHasher,
  UnidadeDeTrabalho,
} from "../modules/captacao/application/convocacaoConversaPorts.ts";
import type { ConversaConvocacao, MotivoBloqueio, ResultadoInbox } from "../modules/captacao/domain/convocacaoConversa.ts";

export const TEL_DOADOR = "557999998888";
export const EXPIRA_FUTURO = new Date("2026-12-22T12:00:00.000Z");

export type ConversaFake = ConversaPersistida & { telefoneChave: string; createdAt: Date };

/** Hasher determinístico: chave atual `k:<digitos>` e anterior `old:<digitos>`; menos de 12 dígitos => não normaliza. */
export const fakeHasher: TelefoneChaveHasher = {
  configurado: () => true,
  calcularChave: (d) => (d.length >= 12 ? { chave: `k:${d}`, versao: 1 } : null),
  chavesBusca: (d) => (d.length >= 12 ? [`k:${d}`, `old:${d}`] : []),
};

export function conversaFake(
  over: Partial<Omit<ConversaPersistida, "conversa">> & { conversa?: Partial<ConversaConvocacao>; telefoneChave?: string; createdAt?: Date } = {},
): ConversaFake {
  const { conversa: c, ...rest } = over;
  return {
    id: 10,
    empresaOperadoraId: 2,
    convocacaoId: 5,
    registro: "R1",
    agendaId: 7,
    respondidaEm: null,
    encerradaEm: null,
    telefoneChave: `k:${TEL_DOADOR}`,
    createdAt: new Date("2026-12-20T12:00:00.000Z"),
    ...rest,
    conversa: { estado: "AGUARDANDO_RESPOSTA", permanencia: null, reformulacoes: 0, expiraEm: EXPIRA_FUTURO, ...c } as ConversaConvocacao,
  };
}

const aberta = (c: ConversaConvocacao) => c.estado === "AGUARDANDO_RESPOSTA" || (c.estado === "RECUSADA" && c.permanencia === "PENDENTE");

export function criarCenarioResposta() {
  const s = {
    conversas: [] as ConversaFake[],
    inbox: new Map<string, { id: bigint; resultado: ResultadoInbox; recebidaEm: Date }>(),
    envios: [] as NovaRespostaEnvio[],
    bloqueios: new Map<string, { versao: number; motivo: MotivoBloqueio }>(),
    cancelados: [] as string[],
    /** Chaves cujos links de agendamento foram revogados (bloqueio do contato). */
    linksRevogados: [] as string[],
    salvos: [] as Array<{ id: number } & AtualizacaoConversa>,
    /** Links gravados na conversa (só hash + validade). */
    linksGravados: [] as Array<{ id: number; empresaOperadoraId: number; tokenHash: string; expiraEm: Date }>,
    buscas: [] as string[][],
    desdeRecente: null as Date | null,
    /** Simula outra entrega da mesma mensagem registrando primeiro (registrar devolve null). */
    corridaInbox: false,
    transacoes: 0,
  };
  let seqInbox = 0n;

  const repos: RepositoriosResposta = {
    conversas: {
      async buscarAberta(chaves) {
        s.buscas.push([...chaves]);
        return s.conversas.find((c) => chaves.includes(c.telefoneChave) && aberta(c.conversa)) ?? null;
      },
      async buscarRecente(chaves, desde) {
        s.desdeRecente = desde;
        return [...s.conversas].filter((c) => chaves.includes(c.telefoneChave) && c.createdAt >= desde).sort((a, b) => +b.createdAt - +a.createdAt)[0] ?? null;
      },
      async salvar(id, a) {
        s.salvos.push({ id, ...a });
        const c = s.conversas.find((x) => x.id === id)!;
        c.conversa = a.conversa;
        c.respondidaEm = a.respondidaEm;
        c.encerradaEm = a.encerradaEm;
      },
      async gravarLink({ id, empresaOperadoraId }, { tokenHash, expiraEm }) {
        s.linksGravados.push({ id, empresaOperadoraId, tokenHash, expiraEm });
      },
    },
    inbox: {
      async jaProcessada(hash) {
        return s.inbox.has(hash);
      },
      async registrar(hash, resultado, recebidaEm) {
        if (s.corridaInbox || s.inbox.has(hash)) return null;
        seqInbox++;
        s.inbox.set(hash, { id: seqInbox, resultado, recebidaEm });
        return seqInbox;
      },
    },
    envios: {
      async enfileirar(e) {
        s.envios.push(e);
      },
    },
    bloqueios: {
      async bloquear(chave, versao, motivo) {
        if (s.bloqueios.has(chave)) return false;
        s.bloqueios.set(chave, { versao, motivo });
        return true;
      },
      async cancelarPendentes(chave) {
        s.cancelados.push(chave);
      },
      async revogarLinks(chave) {
        s.linksRevogados.push(chave);
      },
    },
  };

  const uow: UnidadeDeTrabalho = {
    async transacao(fn) {
      s.transacoes++;
      const snap = { envios: s.envios.length, inbox: new Map(s.inbox), bloqueios: new Map(s.bloqueios), cancelados: s.cancelados.length, linksRevogados: s.linksRevogados.length, salvos: s.salvos.length, linksGravados: s.linksGravados.length };
      try {
        return await fn(repos);
      } catch (e) {
        s.envios.length = snap.envios;
        s.inbox = snap.inbox;
        s.bloqueios = snap.bloqueios;
        s.cancelados.length = snap.cancelados;
        s.linksRevogados.length = snap.linksRevogados;
        s.salvos.length = snap.salvos;
        s.linksGravados.length = snap.linksGravados;
        throw e;
      }
    },
  };

  return { s, uow, repos };
}
