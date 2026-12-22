import { describe, expect, it } from "vitest";
import { BLOOD_TYPES } from "./captacaoCampanha.ts";
import {
  MAX_DESTINATARIOS,
  dddDoWhatsapp,
  TEMPLATE_CONVOCACAO,
  montarMensagem,
  podeConvocar,
  primeiroNome,
  selecionarDestinatarios,
  tiposCompativeis,
  type DoadorConvocavel,
} from "./hemovidaConvocacao.ts";

const doador = (registro: string, over: Partial<DoadorConvocavel> = {}): DoadorConvocavel => ({
  registro,
  nome: `DOADOR ${registro}`,
  tipoSanguineo: "A+",
  situacao: "INTERVALO CUMPRIDO",
  whatsapp: `5579999${registro.padStart(6, "0")}`,
  doacoes: 0,
  doacoes365: 0,
  ...over,
});

const NENHUM = new Set<string>();

describe("tiposCompativeis", () => {
  it.each([
    ["A+", ["A+", "A-", "O+", "O-"]],
    ["A-", ["A-", "O-"]],
    ["B+", ["B+", "B-", "O+", "O-"]],
    ["B-", ["B-", "O-"]],
    ["AB+", [...BLOOD_TYPES]],
    ["AB-", ["A-", "B-", "AB-", "O-"]],
    ["O+", ["O+", "O-"]],
    ["O-", ["O-"]],
  ])("%s aceita %j", (tipo, esperado) => {
    expect(tiposCompativeis(tipo).sort()).toEqual([...esperado].sort());
  });

  it("O- (doador universal) é compatível com todos os tipos", () => {
    for (const t of BLOOD_TYPES) expect(tiposCompativeis(t)).toContain("O-");
  });

  it("tipo desconhecido => nenhum compatível", () => {
    expect(tiposCompativeis("X+")).toEqual([]);
    expect(tiposCompativeis("")).toEqual([]);
  });

  it("devolve cópia (o mapa não é mutável por fora)", () => {
    tiposCompativeis("O-").push("A+");
    expect(tiposCompativeis("O-")).toEqual(["O-"]);
  });
});

describe("podeConvocar", () => {
  it("qualquer situação de estoque permite convocar", () => {
    expect(podeConvocar("CRITICO")).toBe(true);
    expect(podeConvocar("EMERGENCIA")).toBe(true);
    expect(podeConvocar("ALERTA")).toBe(true);
    expect(podeConvocar("IDEAL")).toBe(true);
    expect(podeConvocar("DESCONHECIDA")).toBe(true);
  });
});

describe("selecionarDestinatarios: SELECIONADOS", () => {
  const base = [
    doador("1"),
    doador("2", { tipoSanguineo: "O-" }),
    doador("3", { tipoSanguineo: "B+" }),
    doador("4", { situacao: "AGUARDANDO INTERVALO" }),
    doador("5", { whatsapp: "" }),
    doador("6"),
  ];

  it("aceita compatíveis aptos com WhatsApp e conta cada recusa pelo motivo", () => {
    const r = selecionarDestinatarios(base, {
      tipo: "A+",
      todos: false,
      registros: ["1", "2", "3", "4", "5", "6", "999", "1"],
      convocadosRecente: new Set(["6"]), bloqueados: NENHUM,
    });
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["1", "2"]);
    expect(r.ignorados).toEqual({ TIPO_INCOMPATIVEL: 1, NAO_APTO: 1, SEM_WHATSAPP: 1, COOLDOWN: 1, NAO_ENCONTRADO: 1, DUPLICADO: 1 });
    expect(r.totalIgnorados).toBe(6);
  });

  it("sem registros => vazio", () => {
    const r = selecionarDestinatarios(base, { tipo: "A+", todos: false, convocadosRecente: NENHUM, bloqueados: NENHUM });
    expect(r.destinatarios).toEqual([]);
    expect(r.totalIgnorados).toBe(0);
  });

  it("respeita o teto (excedentes contam como LIMITE)", () => {
    const r = selecionarDestinatarios(base, { tipo: "A+", todos: false, registros: ["1", "2", "6"], convocadosRecente: NENHUM, bloqueados: NENHUM, max: 2 });
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["1", "2"]);
    expect(r.ignorados).toEqual({ LIMITE: 1 });
  });
});

describe("selecionarDestinatarios: TODOS", () => {
  it("universo = compatíveis aptos (incompatíveis/inaptos não contam); mesmo tipo primeiro", () => {
    const doadores = [
      doador("1", { tipoSanguineo: "O-" }),
      doador("2", { tipoSanguineo: "A-" }),
      doador("3", { tipoSanguineo: "B+" }),
      doador("4", { tipoSanguineo: "A-", situacao: "PROXIMO DO RETORNO" }),
      doador("5", { tipoSanguineo: "A-", whatsapp: "" }),
      doador("6", { tipoSanguineo: "O-" }),
    ];
    const r = selecionarDestinatarios(doadores, { tipo: "A-", todos: true, convocadosRecente: new Set(["6"]), bloqueados: NENHUM, registros: ["3"] });
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["2", "1"]);
    expect(r.ignorados).toEqual({ SEM_WHATSAPP: 1, COOLDOWN: 1 });
  });

  it("teto padrão = MAX_DESTINATARIOS", () => {
    const doadores = Array.from({ length: MAX_DESTINATARIOS + 3 }, (_, i) => doador(String(i + 1)));
    const r = selecionarDestinatarios(doadores, { tipo: "A+", todos: true, convocadosRecente: NENHUM, bloqueados: NENHUM });
    expect(r.destinatarios).toHaveLength(MAX_DESTINATARIOS);
    expect(r.ignorados).toEqual({ LIMITE: 3 });
  });

  it("tipo desconhecido => ninguém", () => {
    expect(selecionarDestinatarios([doador("1")], { tipo: "Z", todos: true, convocadosRecente: NENHUM, bloqueados: NENHUM }).destinatarios).toEqual([]);
  });

  // Um doador apto de cada tipo: o lote do modo TODOS é exatamente o mapa de compatibilidade.
  const umDeCada = BLOOD_TYPES.map((t, i) => doador(String(i + 1), { tipoSanguineo: t }));
  const tiposDoLote = (tipo: string) =>
    selecionarDestinatarios(umDeCada, { tipo, todos: true, convocadosRecente: NENHUM, bloqueados: NENHUM }).destinatarios.map((d) => d.tipoSanguineo);

  it("AB+ (receptor universal): convoca doadores de TODOS os tipos, o próprio AB+ primeiro", () => {
    const tipos = tiposDoLote("AB+");
    expect([...tipos].sort()).toEqual([...BLOOD_TYPES].sort());
    expect(tipos[0]).toBe("AB+");
  });

  it("O- (doador universal): entra no lote de qualquer tipo em falta; para O- só ele", () => {
    for (const t of BLOOD_TYPES) expect(tiposDoLote(t)).toContain("O-");
    expect(tiposDoLote("O-")).toEqual(["O-"]);
  });

  it("negativos: Rh+ nunca é convocado para receptor Rh-; A não vai para B", () => {
    for (const t of ["A-", "B-", "AB-", "O-"]) expect(tiposDoLote(t).some((x) => x.endsWith("+"))).toBe(false);
    expect(tiposDoLote("B+")).not.toContain("A+");
    expect(tiposDoLote("A+")).not.toContain("B+");
  });

  it("deduplicação: registro repetido na fonte entra uma única vez (DUPLICADO)", () => {
    const r = selecionarDestinatarios([doador("1"), doador("1"), doador("2")], { tipo: "A+", todos: true, convocadosRecente: NENHUM, bloqueados: NENHUM });
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["1", "2"]);
    expect(r.ignorados).toEqual({ DUPLICADO: 1 });
  });

  it("deduplicação vale mesmo quando a 1ª ocorrência foi recusada (cooldown não vira 2 recusas de COOLDOWN)", () => {
    const r = selecionarDestinatarios([doador("1"), doador("1")], { tipo: "A+", todos: true, convocadosRecente: new Set(["1"]), bloqueados: NENHUM });
    expect(r.destinatarios).toEqual([]);
    expect(r.ignorados).toEqual({ COOLDOWN: 1, DUPLICADO: 1 });
  });

  it("lista vazia de doadores => nada, sem ignorados", () => {
    expect(selecionarDestinatarios([], { tipo: "A+", todos: true, convocadosRecente: NENHUM, bloqueados: NENHUM })).toEqual({
      destinatarios: [],
      ignorados: {},
      totalIgnorados: 0,
    });
  });
});

describe("selecionarDestinatarios: BLOQUEADO (contato no bloqueio global)", () => {
  it("candidato bloqueado é ignorado com motivo BLOQUEADO e nunca entra (SELECIONADOS e TODOS)", () => {
    const docs = [doador("1"), doador("2"), doador("3")];
    const sel = selecionarDestinatarios(docs, { tipo: "A+", todos: false, registros: ["1", "2", "3"], convocadosRecente: NENHUM, bloqueados: new Set(["2"]) });
    expect(sel.destinatarios.map((d) => d.registro)).toEqual(["1", "3"]);
    expect(sel.ignorados).toEqual({ BLOQUEADO: 1 });
    expect(sel.totalIgnorados).toBe(1);

    const todos = selecionarDestinatarios(docs, { tipo: "A+", todos: true, convocadosRecente: NENHUM, bloqueados: new Set(["1", "3"]) });
    expect(todos.destinatarios.map((d) => d.registro)).toEqual(["2"]);
    expect(todos.ignorados).toEqual({ BLOQUEADO: 2 });
  });

  it("precedência: SEM_WHATSAPP antes de BLOQUEADO, BLOQUEADO antes de COOLDOWN; bloqueado não consome vaga do teto", () => {
    const docs = [doador("1", { whatsapp: "" }), doador("2"), doador("3"), doador("4")];
    const r = selecionarDestinatarios(docs, {
      tipo: "A+",
      todos: true,
      convocadosRecente: new Set(["2", "3"]),
      bloqueados: new Set(["1", "2"]),
      max: 1,
    });
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["4"]);
    expect(r.ignorados).toEqual({ SEM_WHATSAPP: 1, BLOQUEADO: 1, COOLDOWN: 1 });
  });
});

describe("selecionarDestinatarios: convite individual", () => {
  const base = [
    doador("1", { situacao: "PROXIMO DO RETORNO" }),
    doador("2", { situacao: "AGUARDANDO INTERVALO" }),
    doador("3"),
  ];
  const opts = (registros: string[], over: Record<string, unknown> = {}) => ({
    tipo: "A+", todos: false, registros, convocadosRecente: NENHUM, bloqueados: NENHUM, individual: true, ...over,
  });

  it.each(["1", "2"])("aceita doador fora do intervalo (registro %s) quando é exatamente 1 registro", (registro) => {
    const r = selecionarDestinatarios(base, opts([registro]));
    expect(r.destinatarios.map((d) => d.registro)).toEqual([registro]);
    expect(r.ignorados).toEqual({});
  });

  it("sem a flag, o mesmo registro fora do intervalo continua NAO_APTO", () => {
    const r = selecionarDestinatarios(base, opts(["1"], { individual: undefined }));
    expect(r.destinatarios).toEqual([]);
    expect(r.ignorados).toEqual({ NAO_APTO: 1 });
  });

  it("com 2 registros a flag não vale: inaptos continuam NAO_APTO", () => {
    const r = selecionarDestinatarios(base, opts(["1", "3"]));
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["3"]);
    expect(r.ignorados).toEqual({ NAO_APTO: 1 });
  });

  it("modo TODOS ignora a flag: só aptos entram", () => {
    const r = selecionarDestinatarios(base, opts(["1"], { todos: true }));
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["3"]);
  });

  it("tipo incompatível, bloqueio e cooldown continuam valendo no convite individual", () => {
    expect(selecionarDestinatarios(base, opts(["1"], { tipo: "B+" })).ignorados).toEqual({ TIPO_INCOMPATIVEL: 1 });
    expect(selecionarDestinatarios(base, opts(["1"], { bloqueados: new Set(["1"]) })).ignorados).toEqual({ BLOQUEADO: 1 });
    expect(selecionarDestinatarios(base, opts(["1"], { convocadosRecente: new Set(["1"]) })).ignorados).toEqual({ COOLDOWN: 1 });
  });
});

describe("selecionarDestinatarios: SELECIONADOS (isolamento)", () => {
  it("registro que não está na lista da empresa (ex.: de outra empresa) => NAO_ENCONTRADO, nunca entra", () => {
    const daEmpresa = [doador("1")];
    const r = selecionarDestinatarios(daEmpresa, { tipo: "A+", todos: false, registros: ["1", "OUTRA-7"], convocadosRecente: NENHUM, bloqueados: NENHUM });
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["1"]);
    expect(r.ignorados).toEqual({ NAO_ENCONTRADO: 1 });
  });
});

describe("montarMensagem", () => {
  it("usa só o primeiro nome, o tipo e o hemocentro (texto fixo)", () => {
    const msg = montarMensagem("MARIA DA SILVA SANTOS", "O-", "Hemose");
    expect(msg).toContain("Olá, Maria!");
    expect(msg).toContain("sangue O-");
    expect(msg).toContain("do Hemose");
    expect(msg).not.toMatch(/SILVA|Silva|SANTOS/);
    expect(msg).not.toMatch(/\{(nome|tipo|hemocentro)\}/);
  });

  it("valores nunca são interpretados como padrão de substituição", () => {
    expect(montarMensagem("$& $1", "A+", "$'")).toContain("Olá, $&!");
    expect(montarMensagem("x", "A+", "$'")).toContain("do $'");
  });

  it("hemocentro vazio e nome vazio têm fallback", () => {
    const msg = montarMensagem("   ", "B+", " ");
    expect(msg).toContain("Olá, doador(a)!");
    expect(msg).toContain("do hemocentro");
  });

  it("o template tem os três placeholders", () => {
    for (const p of ["{nome}", "{tipo}", "{hemocentro}"]) expect(TEMPLATE_CONVOCACAO).toContain(p);
  });

  it("o texto padrão diz como responder (SIM, NÃO e PARAR)", () => {
    const msg = montarMensagem("Maria", "O-", "Hemose", null);
    for (const palavra of ["SIM", "NÃO", "PARAR"]) expect(msg).toContain(palavra);
  });

  it("template customizado substitui o padrão; vazio/ausente usa TEMPLATE_CONVOCACAO", () => {
    const msg = montarMensagem("Maria", "O-", "Hemose", "Fala {nome}, falta {tipo} no {hemocentro}!");
    expect(msg).toBe("Fala Maria, falta O- no Hemose!");
    const padrao =
      "Olá, Maria! A equipe do Hemose convida você para doar sangue O-. Sua doação pode salvar vidas. Contamos com você!\n" +
      "Responda SIM para agendar, NÃO se não puder agora ou PARAR para não receber mais mensagens.";
    expect(montarMensagem("Maria", "O-", "Hemose", null)).toBe(padrao);
    expect(montarMensagem("Maria", "O-", "Hemose", undefined)).toBe(padrao);
  });

  it("o texto padrão é neutro: não afirma estoque crítico nem que o doador já pode doar (vale para o convite antecipado)", () => {
    expect(TEMPLATE_CONVOCACAO).not.toMatch(/cr[ií]tico|urg|j[aá] pode doar/i);
  });

  it("primeiroNome capitaliza", () => {
    expect(primeiroNome("joÃO pedro")).toBe("João");
    expect(primeiroNome("")).toBe("doador(a)");
    expect(primeiroNome("ÉRICA")).toBe("Érica");
  });
});

describe("dddDoWhatsapp", () => {
  it.each([["5579991234567", "79"], ["557932145566", "79"], ["5511987654321", "11"], ["", ""], ["79991234567", ""], ["55799", ""], ["5579abc1234567", ""]])("%s -> %s", (w, ddd) => {
    expect(dddDoWhatsapp(w)).toBe(ddd);
  });
});

describe("ordem da fila (TODOS): mesmo tipo > DDD prioritário > doações 12 meses > doações totais > registro", () => {
  const ordem = (docs: DoadorConvocavel[], ddd = "79") =>
    selecionarDestinatarios(docs, { tipo: "A+", todos: true, convocadosRecente: NENHUM, bloqueados: NENHUM, dddPrioritario: ddd }).destinatarios.map((d) => d.registro);

  it("mesmo tipo primeiro, mesmo que o compatível seja do DDD prioritário e mais recorrente", () => {
    const docs = [
      doador("1", { tipoSanguineo: "O-", whatsapp: "5579991111111", doacoes365: 9, doacoes: 30 }),
      doador("2", { tipoSanguineo: "A+", whatsapp: "5511991111111", doacoes365: 0, doacoes: 1 }),
    ];
    expect(ordem(docs)).toEqual(["2", "1"]);
  });

  it("dentro do tipo: DDD 79 antes dos outros, mesmo com menos doações", () => {
    const docs = [
      doador("1", { whatsapp: "5511991111111", doacoes365: 8, doacoes: 20 }),
      doador("2", { whatsapp: "5579991111111", doacoes365: 1, doacoes: 2 }),
    ];
    expect(ordem(docs)).toEqual(["2", "1"]);
  });

  it("mesmo DDD: mais doações em 12 meses; empate: mais doações totais; empate: registro", () => {
    const w = "5579991111111";
    const docs = [
      doador("5", { whatsapp: w, doacoes365: 1, doacoes: 3 }),
      doador("4", { whatsapp: w, doacoes365: 3, doacoes: 3 }),
      doador("3", { whatsapp: w, doacoes365: 1, doacoes: 9 }),
      doador("2", { whatsapp: w, doacoes365: 1, doacoes: 9 }),
    ];
    expect(ordem(docs)).toEqual(["4", "2", "3", "5"]);
  });

  it("sem DDD prioritário (vazio) a prioridade de DDD não existe", () => {
    const docs = [
      doador("1", { whatsapp: "5511991111111", doacoes365: 5 }),
      doador("2", { whatsapp: "5579991111111", doacoes365: 1 }),
    ];
    expect(ordem(docs, "")).toEqual(["1", "2"]);
  });

  it("não altera o array de entrada", () => {
    const docs = [doador("2"), doador("1")];
    ordem(docs);
    expect(docs.map((d) => d.registro)).toEqual(["2", "1"]);
  });
});
describe("convocação automática: tipo exato + fila (DDD > frequência 12m > doação mais recente)", () => {
  const sel = (docs: DoadorConvocavel[], over = {}) =>
    selecionarDestinatarios(docs, { tipo: "A+", todos: true, somenteTipoExato: true, convocadosRecente: NENHUM, bloqueados: NENHUM, dddPrioritario: "79", ...over }).destinatarios.map((d) => d.registro);

  it("só o MESMO tipo do estoque em falta; compatíveis de outro tipo ficam de fora", () => {
    const docs = [doador("1", { tipoSanguineo: "A+" }), doador("2", { tipoSanguineo: "O-" }), doador("3", { tipoSanguineo: "A-" }), doador("4", { tipoSanguineo: "O+" })];
    expect(sel(docs)).toEqual(["1"]);
    expect(sel(docs, { somenteTipoExato: false }).sort()).toEqual(["1", "2", "3", "4"]);
  });

  it("só aptos, mesmo no tipo exato", () => {
    expect(sel([doador("1"), doador("2", { situacao: "INAPTO TEMPORARIO" as never })])).toEqual(["1"]);
  });

  it("tipo desconhecido não seleciona ninguém", () => {
    expect(sel([doador("1")], { tipo: "X" })).toEqual([]);
  });

  it("critérios da fila configuráveis: sem frequência e/ou sem recência, cai para o total de doações e o registro", () => {
    const docs = [
      doador("1", { doacoes365: 9, ultimaDoacao: "2026-01-01", doacoes: 1 }),
      doador("2", { doacoes365: 1, ultimaDoacao: "2026-11-01", doacoes: 2 }),
      doador("3", { doacoes365: 1, ultimaDoacao: "2026-06-01", doacoes: 30 }),
    ];
    expect(sel(docs)).toEqual(["1", "2", "3"]);
    expect(sel(docs, { ordem: { frequencia: false, recencia: true } })).toEqual(["2", "3", "1"]);
    expect(sel(docs, { ordem: { frequencia: true, recencia: false } })).toEqual(["1", "3", "2"]);
    expect(sel(docs, { ordem: { frequencia: false, recencia: false } })).toEqual(["3", "2", "1"]);
  });

  it("teto (max) corta a fila já ordenada e conta o excedente como LIMITE", () => {
    const docs = [doador("1", { doacoes365: 1 }), doador("2", { doacoes365: 5 }), doador("3", { doacoes365: 3 })];
    const r = selecionarDestinatarios(docs, { tipo: "A+", todos: true, somenteTipoExato: true, convocadosRecente: NENHUM, bloqueados: NENHUM, max: 2 });
    expect(r.destinatarios.map((d) => d.registro)).toEqual(["2", "3"]);
    expect(r.ignorados.LIMITE).toBe(1);
  });

  it("DDD 79 antes; depois mais doações em 12 meses; empate: doou há menos tempo; depois total", () => {
    const docs = [
      doador("1", { whatsapp: "5511991111111", doacoes365: 9 }),
      doador("2", { doacoes365: 2, ultimaDoacao: "2026-01-10" }),
      doador("3", { doacoes365: 2, ultimaDoacao: "2026-10-05" }),
      doador("4", { doacoes365: 4, ultimaDoacao: "2025-12-30" }),
      doador("5", { doacoes365: 2, ultimaDoacao: null }),
    ];
    expect(sel(docs)).toEqual(["4", "3", "2", "5", "1"]);
  });
});
