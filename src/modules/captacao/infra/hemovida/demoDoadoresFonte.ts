/** Fonte de doadores FICTÍCIOS (HEMOVIDA_DEMO=1): mesmo formato do legado, seed determinístico = 42. */
import type { DoadoresFonte } from "../../application/hemovidaDoadoresPorts.ts";
import { paraDoadorOrigem, type HemovidaDoacaoRow } from "./hemovidaDoacaoRow.ts";

const NOMES = ["ANA", "BRUNO", "CARLA", "DIEGO", "ELAINE", "FABIO", "GABRIELA", "HUGO", "IARA", "JOSE", "KARINA", "LUCAS",
  "MARIA", "NATALIA", "OTAVIO", "PAULA", "RAFAEL", "SILVIA", "TIAGO", "VANESSA", "WILSON", "YASMIN"];
const SOBRENOMES = ["SANTOS", "OLIVEIRA", "SOUZA", "LIMA", "ALMEIDA", "COSTA", "MENEZES", "BARRETO", "FONTES", "PRADO", "ARAUJO", "MOTA"];
const TELEFONES = [
  "79999887766", "(79) 99988-1122", "79 9 9812-3344", "99876-5432", "98765432", "7998765432", "079 99911-2233",
  "+55 79 99123-4567", "0 41 79 99654-3210", "3214-5566", "7932145566", "99112233 / 3211-0000",
  "79 98888-7777 ou 79 3222-1111", "9999", "00000000000", "7999999999999",
  "(75) 9 8123-4567", "8199123456", "79.99876.1234",
];

/** Linhas fictícias relativas a `hoje` (as datas andam com o relógio, como no legado). */
export function gerarDemo(hoje: Date = new Date()): HemovidaDoacaoRow[] {
  let s = 42;
  const r = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
  const linhas: HemovidaDoacaoRow[] = [];
  for (let i = 1; i <= 140; i++) {
    const sexo = r() < 0.45 ? "F" : "M";
    const ultima = new Date(hoje); ultima.setDate(hoje.getDate() - Math.floor(20 + r() * 300));
    const prox = new Date(ultima); prox.setDate(ultima.getDate() + (sexo === "F" ? 91 : 61));
    const nasc = new Date(1965 + Math.floor(r() * 40), Math.floor(r() * 12), 1 + Math.floor(r() * 27));
    const nome = `${NOMES[Math.floor(r() * NOMES.length)]} ${SOBRENOMES[Math.floor(r() * SOBRENOMES.length)]} ${SOBRENOMES[Math.floor(r() * SOBRENOMES.length)]}`;
    // O antigo gerador sorteava um documento aqui: o sorteio fica para não mudar a sequência dos demais campos.
    r();
    linhas.push({
      registro: 100000 + i,
      doador: nome,
      Proxima_Doacao: prox,
      dtnasc: nasc,
      celular: TELEFONES[Math.floor(r() * TELEFONES.length)] ?? "",
      Ndoacao: 1 + Math.floor(r() * 25),
      doacao365: Math.floor(r() * 4) || null,
      grupoabo: (["O", "A", "B", "AB"] as const)[Math.floor(r() * 4)] ?? "O",
      fatorrh: r() < 0.85 ? "POS" : "NEG",
      dtatend: ultima,
      Ultima_Doacao: ultima,
    });
  }
  return linhas;
}

export const demoDoadoresFonte: DoadoresFonte = {
  async buscar() {
    return gerarDemo().map((r) => paraDoadorOrigem(r, null));
  },
};
