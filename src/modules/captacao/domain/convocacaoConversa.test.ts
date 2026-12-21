import { describe, expect, it } from "vitest";
import type { Classificacao } from "./respostaDoador.ts";
import {
  CONVERSA_SUBSTITUIDA,
  ESTADOS_CONVERSA,
  FILAS_ENVIO,
  PRAZO_RESPOSTA_HORAS,
  TIPOS_ENVIO,
  TIPOS_RESPOSTA,
  abrirConversa,
  conversaAberta,
  filaDoEnvio,
  respeitaBloqueio,
  transicionar,
  type ConversaConvocacao,
  type Efeito,
  type EstadoConversa,
  type Permanencia,
} from "./convocacaoConversa.ts";

const EXPIRA = new Date("2026-12-21T12:00:00.000Z");
const DENTRO = new Date("2026-12-21T11:59:59.999Z");
const NO_LIMITE = EXPIRA; // agora == expiraEm ainda está no prazo (expira só quando agora > expiraEm)
const FORA = new Date("2026-12-21T12:00:00.001Z");

const conversa = (estado: EstadoConversa, permanencia: Permanencia | null = null, reformulacoes = 0): ConversaConvocacao => ({
  estado,
  permanencia,
  reformulacoes,
  expiraEm: EXPIRA,
});

const BLOQUEIO_PARAR: Efeito[] = [
  { tipo: "BLOQUEAR_CONTATO", motivo: "PARAR" },
  { tipo: "CANCELAR_PENDENTES" },
  { tipo: "ENVIAR_RESPOSTA", resposta: "CONFIRMA_BLOQUEIO" },
];
const BLOQUEIO_RECUSA: Efeito[] = [
  { tipo: "BLOQUEAR_CONTATO", motivo: "RECUSA" },
  { tipo: "CANCELAR_PENDENTES" },
  { tipo: "ENVIAR_RESPOSTA", resposta: "CONFIRMA_BLOQUEIO" },
];
const resp = (resposta: (typeof TIPOS_RESPOSTA)[number]): Efeito => ({ tipo: "ENVIAR_RESPOSTA", resposta });

type Caso = {
  nome: string;
  de: ConversaConvocacao;
  classificacao: Classificacao;
  agora?: Date;
  agenda?: boolean;
  para: Partial<ConversaConvocacao>;
  efeitos: Efeito[];
};

const CASOS: Caso[] = [
  // ---- AGUARDANDO_RESPOSTA (no prazo)
  { nome: "aguardando + SIM com agenda => CONFIRMADA, link + resposta", de: conversa("AGUARDANDO_RESPOSTA"), classificacao: "SIM", agenda: true,
    para: { estado: "CONFIRMADA", permanencia: null }, efeitos: [{ tipo: "EMITIR_LINK" }, resp("RESPOSTA_SIM")] },
  { nome: "aguardando + SIM sem agenda => CONFIRMADA, sem link", de: conversa("AGUARDANDO_RESPOSTA"), classificacao: "SIM", agenda: false,
    para: { estado: "CONFIRMADA", permanencia: null }, efeitos: [resp("RESPOSTA_SIM_SEM_AGENDA")] },
  { nome: "aguardando + NAO => RECUSADA/PENDENTE", de: conversa("AGUARDANDO_RESPOSTA"), classificacao: "NAO",
    para: { estado: "RECUSADA", permanencia: "PENDENTE" }, efeitos: [resp("RESPOSTA_NAO")] },
  { nome: "aguardando + PARAR => BLOQUEADA", de: conversa("AGUARDANDO_RESPOSTA"), classificacao: "PARAR",
    para: { estado: "BLOQUEADA", permanencia: null }, efeitos: BLOQUEIO_PARAR },
  { nome: "aguardando + INDEFINIDO (0 reformulações) => pede reformular", de: conversa("AGUARDANDO_RESPOSTA"), classificacao: "INDEFINIDO",
    para: { estado: "AGUARDANDO_RESPOSTA", reformulacoes: 1 }, efeitos: [resp("REFORMULE")] },
  { nome: "aguardando + INDEFINIDO (já reformulou) => nada", de: conversa("AGUARDANDO_RESPOSTA", null, 1), classificacao: "INDEFINIDO",
    para: { estado: "AGUARDANDO_RESPOSTA", reformulacoes: 1 }, efeitos: [] },
  { nome: "aguardando + SIM exatamente no limite do prazo => ainda processa", de: conversa("AGUARDANDO_RESPOSTA"), classificacao: "SIM", agora: NO_LIMITE, agenda: true,
    para: { estado: "CONFIRMADA" }, efeitos: [{ tipo: "EMITIR_LINK" }, resp("RESPOSTA_SIM")] },
  { nome: "aguardando + SIM depois de reformular => CONFIRMADA (contador mantido)", de: conversa("AGUARDANDO_RESPOSTA", null, 1), classificacao: "SIM", agenda: true,
    para: { estado: "CONFIRMADA", reformulacoes: 1 }, efeitos: [{ tipo: "EMITIR_LINK" }, resp("RESPOSTA_SIM")] },

  // ---- RECUSADA + PENDENTE (no prazo)
  { nome: "recusada/pendente + SIM => MANTIDO (continua RECUSADA)", de: conversa("RECUSADA", "PENDENTE"), classificacao: "SIM",
    para: { estado: "RECUSADA", permanencia: "MANTIDO" }, efeitos: [resp("PERMANENCIA_MANTIDA")] },
  { nome: "recusada/pendente + SIM ignora agenda (sem link)", de: conversa("RECUSADA", "PENDENTE"), classificacao: "SIM", agenda: true,
    para: { estado: "RECUSADA", permanencia: "MANTIDO" }, efeitos: [resp("PERMANENCIA_MANTIDA")] },
  { nome: "recusada/pendente + NAO => BLOQUEADA por RECUSA", de: conversa("RECUSADA", "PENDENTE"), classificacao: "NAO",
    para: { estado: "BLOQUEADA", permanencia: null }, efeitos: BLOQUEIO_RECUSA },
  { nome: "recusada/pendente + PARAR => BLOQUEADA por PARAR", de: conversa("RECUSADA", "PENDENTE"), classificacao: "PARAR",
    para: { estado: "BLOQUEADA", permanencia: null }, efeitos: BLOQUEIO_PARAR },
  { nome: "recusada/pendente + INDEFINIDO (0) => pede reformular", de: conversa("RECUSADA", "PENDENTE"), classificacao: "INDEFINIDO",
    para: { estado: "RECUSADA", permanencia: "PENDENTE", reformulacoes: 1 }, efeitos: [resp("REFORMULE")] },
  { nome: "recusada/pendente + INDEFINIDO (já reformulou) => nada", de: conversa("RECUSADA", "PENDENTE", 1), classificacao: "INDEFINIDO",
    para: { estado: "RECUSADA", permanencia: "PENDENTE", reformulacoes: 1 }, efeitos: [] },

  // ---- Expiração (agora > expiraEm): aplica e não processa o turno; PARAR ainda bloqueia
  ...(["SIM", "NAO", "INDEFINIDO"] as const).flatMap((c): Caso[] => [
    { nome: `aguardando expirada + ${c} => EXPIRADA, sem efeitos`, de: conversa("AGUARDANDO_RESPOSTA"), classificacao: c, agora: FORA, agenda: true,
      para: { estado: "EXPIRADA", permanencia: null, reformulacoes: 0 }, efeitos: [] },
    { nome: `recusada/pendente expirada + ${c} => permanência EXPIRADO, sem efeitos`, de: conversa("RECUSADA", "PENDENTE"), classificacao: c, agora: FORA,
      para: { estado: "RECUSADA", permanencia: "EXPIRADO", reformulacoes: 0 }, efeitos: [] },
  ]),
  { nome: "aguardando expirada + PARAR => BLOQUEADA", de: conversa("AGUARDANDO_RESPOSTA"), classificacao: "PARAR", agora: FORA,
    para: { estado: "BLOQUEADA", permanencia: null }, efeitos: BLOQUEIO_PARAR },
  { nome: "recusada/pendente expirada + PARAR => BLOQUEADA", de: conversa("RECUSADA", "PENDENTE"), classificacao: "PARAR", agora: FORA,
    para: { estado: "BLOQUEADA", permanencia: null }, efeitos: BLOQUEIO_PARAR },

  // ---- Conversa encerrada: só PARAR tem efeito (bloqueia); o resto é ignorado
  ...([
    ["CONFIRMADA", null],
    ["RECUSADA", "MANTIDO"],
    ["RECUSADA", "EXPIRADO"],
    ["BLOQUEADA", null],
    ["EXPIRADA", null],
    ["SUBSTITUIDA", null],
  ] as const).flatMap(([estado, perm]): Caso[] => [
    ...(["SIM", "NAO", "INDEFINIDO"] as const).map((c): Caso => ({
      nome: `encerrada ${estado}/${perm} + ${c} => sem mudança`, de: conversa(estado, perm), classificacao: c, agenda: true,
      para: { estado, permanencia: perm, reformulacoes: 0 }, efeitos: [],
    })),
    { nome: `encerrada ${estado}/${perm} + PARAR => BLOQUEADA`, de: conversa(estado, perm), classificacao: "PARAR",
      para: { estado: "BLOQUEADA", permanencia: null }, efeitos: BLOQUEIO_PARAR },
    { nome: `encerrada ${estado}/${perm} + SIM fora do prazo => sem mudança (não expira de novo)`, de: conversa(estado, perm), classificacao: "SIM", agora: FORA,
      para: { estado, permanencia: perm }, efeitos: [] },
  ]),
];

describe("transicionar (tabela completa)", () => {
  it.each(CASOS.map((c) => [c.nome, c] as const))("%s", (_nome, c) => {
    const antes = structuredClone(c.de);
    const { conversa: depois, efeitos } = transicionar(c.de, {
      classificacao: c.classificacao,
      agora: c.agora ?? DENTRO,
      agendaDisponivel: c.agenda ?? true,
    });
    expect(depois).toEqual({ ...c.de, ...c.para });
    expect(efeitos).toEqual(c.efeitos);
    // pura: não muta a entrada e devolve objeto novo
    expect(c.de).toEqual(antes);
    expect(depois).not.toBe(c.de);
    // invariante: permanência só quando RECUSADA
    expect(depois.permanencia === null).toBe(depois.estado !== "RECUSADA");
  });

  it("cobre todos os estados como origem", () => {
    expect(new Set(CASOS.map((c) => c.de.estado))).toEqual(new Set(ESTADOS_CONVERSA));
  });

  it("expiraEm é preservado em toda transição", () => {
    for (const c of CASOS) {
      const { conversa: depois } = transicionar(c.de, { classificacao: c.classificacao, agora: c.agora ?? DENTRO, agendaDisponivel: true });
      expect(depois.expiraEm.getTime()).toBe(EXPIRA.getTime());
    }
  });
});

describe("conversaAberta", () => {
  it("só AGUARDANDO_RESPOSTA e RECUSADA/PENDENTE", () => {
    expect(conversaAberta({ estado: "AGUARDANDO_RESPOSTA", permanencia: null })).toBe(true);
    expect(conversaAberta({ estado: "RECUSADA", permanencia: "PENDENTE" })).toBe(true);
    expect(conversaAberta({ estado: "RECUSADA", permanencia: "MANTIDO" })).toBe(false);
    expect(conversaAberta({ estado: "RECUSADA", permanencia: "EXPIRADO" })).toBe(false);
    for (const e of ["CONFIRMADA", "BLOQUEADA", "EXPIRADA", "SUBSTITUIDA"] as const) expect(conversaAberta({ estado: e, permanencia: null })).toBe(false);
  });
});

describe("TIPOS_ENVIO", () => {
  it("CONVOCACAO + os 6 tipos de resposta (7 valores)", () => {
    expect(TIPOS_ENVIO).toEqual(["CONVOCACAO", ...TIPOS_RESPOSTA]);
    expect(TIPOS_ENVIO).toHaveLength(7);
  });
});

describe("abertura/substituição da conversa no SENT da convocação", () => {
  const AGORA = new Date("2026-12-21T10:00:00.000Z");

  it("abrirConversa: AGUARDANDO_RESPOSTA, sem permanência nem reformulação, expira em 72h", () => {
    expect(PRAZO_RESPOSTA_HORAS).toBe(72);
    expect(abrirConversa(AGORA)).toEqual({
      estado: "AGUARDANDO_RESPOSTA",
      permanencia: null,
      reformulacoes: 0,
      expiraEm: new Date("2026-12-24T10:00:00.000Z"),
    });
    expect(conversaAberta(abrirConversa(AGORA))).toBe(true);
  });

  it("CONVERSA_SUBSTITUIDA encerra (não é aberta) e respeita a invariante da permanência", () => {
    expect(CONVERSA_SUBSTITUIDA).toEqual({ estado: "SUBSTITUIDA", permanencia: null });
    expect(ESTADOS_CONVERSA).toContain(CONVERSA_SUBSTITUIDA.estado);
    expect(conversaAberta(CONVERSA_SUBSTITUIDA)).toBe(false);
  });
});

describe("filas do outbox e bloqueio", () => {
  it("ordem das filas = prioridade: respostas antes da convocação", () => {
    expect(FILAS_ENVIO).toEqual(["RESPOSTA", "CONVOCACAO"]);
  });

  it("filaDoEnvio: CONVOCACAO na fila da convocação; todo tipo de resposta na fila de respostas", () => {
    expect(filaDoEnvio("CONVOCACAO")).toBe("CONVOCACAO");
    for (const t of TIPOS_RESPOSTA) expect(filaDoEnvio(t)).toBe("RESPOSTA");
  });

  it("respeitaBloqueio: todos menos CONFIRMA_BLOQUEIO", () => {
    expect(TIPOS_ENVIO.filter((t) => !respeitaBloqueio(t))).toEqual(["CONFIRMA_BLOQUEIO"]);
  });
});
