/**
 * Consulta da lista de doadores (regras puras sobre os DTOs já montados): filtro exato, contadores do topo, ordenação e paginação.
 * O filtro aqui é a fonte da verdade; o pré-filtro do banco (FiltroEspelho) é só um superconjunto para ler menos linhas.
 */
import type { HemovidaContagens, HemovidaDoadorDto, HemovidaSituacao, TelefoneStatus } from "../domain/hemovida.ts";

export type FiltrosDoadores = {
  situacao?: HemovidaSituacao;
  telStatus?: TelefoneStatus;
  /** prontos = com WhatsApp; ajuste = sem WhatsApp. Tem precedência sobre telStatus. */
  telGroup?: "prontos" | "ajuste";
  tipos?: readonly string[];
  /** Minúsculo, sem espaços nas pontas. */
  search?: string;
  hideContacted?: boolean;
  onlyContacted?: boolean;
  rhNeg?: boolean;
  /** 2 dígitos. */
  ddd?: string;
  /** Só estes registros (convocação de selecionados). */
  registros?: readonly string[];
};

export function filtrarDoadores(all: readonly HemovidaDoadorDto[], f: FiltrosDoadores): HemovidaDoadorDto[] {
  const registros = f.registros ? new Set(f.registros) : null;
  const tipos = f.tipos && f.tipos.length > 0 ? f.tipos : null;
  return all.filter((d) => {
    if (registros && !registros.has(d.registro)) return false;
    if (f.situacao && d.situacao !== f.situacao) return false;
    if (f.telGroup === "prontos" && !d.whatsapp) return false;
    if (f.telGroup === "ajuste" && d.whatsapp) return false;
    if (!f.telGroup && f.telStatus && d.telefoneStatus !== f.telStatus) return false;
    if (tipos && !tipos.includes(d.tipoSanguineo)) return false;
    if (f.rhNeg && !d.tipoSanguineo.includes("-")) return false;
    if (f.hideContacted && d.contatado) return false;
    if (f.onlyContacted && !d.contatado) return false;
    if (f.ddd && !d.telefoneNumero.startsWith(f.ddd)) return false;
    if (f.search && !d.nome.toLowerCase().includes(f.search) && !d.registro.includes(f.search)
        && !d.telefoneFormatado.includes(f.search) && !d.telefoneOriginal.includes(f.search)) return false;
    return true;
  });
}

export function contarDoadores(all: readonly HemovidaDoadorDto[]): HemovidaContagens {
  const c: HemovidaContagens = {
    CUMPRIDO: 0, PROXIMO: 0, AGUARDANDO: 0, total: 0,
    prontos: 0, ajuste: 0, invalidos: 0,
    contatados: 0, prontosNoCumprido: 0, mediaDiasAguardando: 0,
  };
  let somaDiasAguardando = 0;
  let countAguardando = 0;
  for (const d of all) {
    c.total++;
    if (d.situacao === "INTERVALO CUMPRIDO") {
      c.CUMPRIDO++;
      if (d.whatsapp) c.prontosNoCumprido++;
    } else if (d.situacao === "PROXIMO DO RETORNO") {
      c.PROXIMO++;
    } else {
      c.AGUARDANDO++;
      if (d.diasParaRetorno != null && d.diasParaRetorno > 0) {
        somaDiasAguardando += d.diasParaRetorno;
        countAguardando++;
      }
    }
    if (d.whatsapp) c.prontos++;
    else if (d.telefoneStatus === "invalido" || d.telefoneStatus === "fixo") c.invalidos++;
    else c.ajuste++;
    if (d.contatado) c.contatados++;
  }
  c.mediaDiasAguardando = countAguardando > 0 ? Math.round(somaDiasAguardando / countAguardando) : 0;
  return c;
}

export function ordenarPorNome(list: readonly HemovidaDoadorDto[]): HemovidaDoadorDto[] {
  return [...list].sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
}

export type PaginaDoadores = { data: HemovidaDoadorDto[]; total: number; page: number; pageSize: number; totalPages: number };

/** Ordena por nome e recorta a página (page a partir de 0). */
export function paginar(list: readonly HemovidaDoadorDto[], page: number, pageSize: number): PaginaDoadores {
  const total = list.length;
  const data = ordenarPorNome(list).slice(page * pageSize, (page + 1) * pageSize);
  return { data, total, page, pageSize, totalPages: Math.ceil(total / pageSize) || 1 };
}
