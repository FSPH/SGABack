import type { HemovidaDoacaoRow, HemovidaDoadorDto, HemovidaSituacao } from "../domain/hemovida.ts";
import { normalizarTelefone } from "../domain/telefone.ts";
import { normalizarRh } from "../domain/estoque.ts";
import { queryDoadores } from "../infra/hemovida/hemovidaQuery.ts";
import { getAjustesTelefone, getContatos } from "../infra/hemovida/hemovidaAjustes.ts";

const DDD_PADRAO = process.env.HEMOVIDA_DDD_PADRAO ?? "79";

function toIso(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

/**
 * `normalizarRh` (mesma usada no estoque de bolsas) aceita as variantes reais do legado
 * ("P"/"N", "POS"/"NEG", "+"/"-"); o antigo `r === 'NEG' ? '-' : '+'` só reconhecia "NEG" exato e
 * classificava qualquer outra grafia de Rh negativo como positivo, escondendo esses doadores do
 * filtro por tipo (ex.: convocação nunca encontrava ninguém para A-/B-/AB-/O-).
 */
function tipoSanguineo(abo: string | null, rh: string | null): string {
  const a = (abo ?? '').trim().toUpperCase();
  if (!a) return '';
  const sinal = normalizarRh(rh ?? '') === '-' ? '-' : '+';
  return `${a}${sinal}`;
}

/** Deduplica por `registro` mantendo a linha com dtatend mais recente (igual ao server.js original). */
function deduplicar(rows: HemovidaDoacaoRow[]): HemovidaDoacaoRow[] {
  const map = new Map<string, HemovidaDoacaoRow>();
  for (const r of rows) {
    const key = String(r.registro);
    const existing = map.get(key);
    if (!existing || (r.dtatend && (!existing.dtatend || r.dtatend > existing.dtatend))) {
      map.set(key, r);
    }
  }
  return Array.from(map.values());
}

/** Dados fictícios (HEMOVIDA_DEMO=1). Seed determinístico = 42. */
function gerarDemo(): HemovidaDoacaoRow[] {
  const NOMES = ['ANA', 'BRUNO', 'CARLA', 'DIEGO', 'ELAINE', 'FABIO', 'GABRIELA', 'HUGO', 'IARA', 'JOSE', 'KARINA', 'LUCAS',
    'MARIA', 'NATALIA', 'OTAVIO', 'PAULA', 'RAFAEL', 'SILVIA', 'TIAGO', 'VANESSA', 'WILSON', 'YASMIN'];
  const SOBRENOMES = ['SANTOS', 'OLIVEIRA', 'SOUZA', 'LIMA', 'ALMEIDA', 'COSTA', 'MENEZES', 'BARRETO', 'FONTES', 'PRADO', 'ARAUJO', 'MOTA'];
  const TELEFONES = [
    '79999887766', '(79) 99988-1122', '79 9 9812-3344', '99876-5432', '98765432', '7998765432', '079 99911-2233',
    '+55 79 99123-4567', '0 41 79 99654-3210', '3214-5566', '7932145566', '99112233 / 3211-0000',
    '79 98888-7777 ou 79 3222-1111', '9999', '00000000000', '7999999999999',
    '(75) 9 8123-4567', '8199123456', '79.99876.1234',
  ];
  let s = 42;
  const r = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
  const hoje = new Date();
  const linhas: HemovidaDoacaoRow[] = [];
  for (let i = 1; i <= 140; i++) {
    const sexo = r() < 0.45 ? 'F' : 'M';
    const ultima = new Date(hoje); ultima.setDate(hoje.getDate() - Math.floor(20 + r() * 300));
    const prox = new Date(ultima); prox.setDate(ultima.getDate() + (sexo === 'F' ? 91 : 61));
    const nasc = new Date(1965 + Math.floor(r() * 40), Math.floor(r() * 12), 1 + Math.floor(r() * 27));
    const nome = `${NOMES[Math.floor(r() * NOMES.length)]} ${SOBRENOMES[Math.floor(r() * SOBRENOMES.length)]} ${SOBRENOMES[Math.floor(r() * SOBRENOMES.length)]}`;
    const dias = Math.round((prox.getTime() - hoje.getTime()) / 86400000);
    const situacao = dias <= 0 ? 'INTERVALO CUMPRIDO' : dias <= 7 ? 'PROXIMO DO RETORNO' : 'AGUARDANDO INTERVALO';
    linhas.push({
      registro: 100000 + i,
      doador: nome,
      Proxima_Doacao: prox,
      documento: String(10000000 + Math.floor(r() * 89999999)),
      dtnasc: nasc,
      celular: TELEFONES[Math.floor(r() * TELEFONES.length)] ?? '',
      Ndoacao: 1 + Math.floor(r() * 25),
      doacao365: Math.floor(r() * 4) || null,
      grupoabo: (['O', 'A', 'B', 'AB'] as const)[Math.floor(r() * 4)] ?? 'O',
      fatorrh: r() < 0.85 ? 'POS' : 'NEG',
      dtatend: ultima,
      Ultima_Doacao: ultima,
      Dias_Para_Retorno: dias,
      Situacao_Retorno: situacao,
    });
  }
  return linhas;
}

function calcularIdade(dtnasc: Date | null | undefined): number | null {
  if (!dtnasc) return null;
  const hoje = new Date();
  let idade = hoje.getFullYear() - dtnasc.getFullYear();
  const m = hoje.getMonth() - dtnasc.getMonth();
  if (m < 0 || (m === 0 && hoje.getDate() < dtnasc.getDate())) idade--;
  return idade >= 0 ? idade : null;
}

export async function getDonors(empresaOperadoraId: number, force = false): Promise<HemovidaDoadorDto[]> {
  const isDemo = process.env.HEMOVIDA_DEMO === '1';
  const rawRows = isDemo ? gerarDemo() : await queryDoadores(force);
  const rows = deduplicar(rawRows);

  const [ajustes, contatos] = await Promise.all([
    getAjustesTelefone(empresaOperadoraId),
    getContatos(empresaOperadoraId),
  ]);

  return rows.map((row) => {
    const reg = String(row.registro);
    const ajuste = ajustes.get(reg);
    const contato = contatos.get(reg);
    const celularBruto = ajuste ?? row.celular ?? '';
    const tel = normalizarTelefone(celularBruto, DDD_PADRAO);
    const telStatus = ajuste ? 'manual' : tel.status;

    return {
      registro: reg,
      nome: row.doador ?? '',
      documento: row.documento ?? '',
      idade: calcularIdade(row.dtnasc),
      tipoSanguineo: tipoSanguineo(row.grupoabo, row.fatorrh),
      doacoes: row.Ndoacao ?? 0,
      doacoes365: row.doacao365 ?? 0,
      ultimaDoacao: toIso(row.Ultima_Doacao),
      proximaDoacao: toIso(row.Proxima_Doacao),
      diasParaRetorno: row.Dias_Para_Retorno ?? null,
      situacao: (row.Situacao_Retorno as HemovidaSituacao) ?? 'AGUARDANDO INTERVALO',
      telefoneOriginal: row.celular ?? '',
      telefoneNumero: tel.numero,
      telefoneFormatado: tel.formatado,
      telefoneStatus: telStatus as HemovidaDoadorDto['telefoneStatus'],
      telefoneMotivo: ajuste ? 'número corrigido manualmente' : tel.motivo,
      whatsapp: tel.whatsapp,
      contatado: !!contato,
      contatadoEm: contato ? contato.contatadoEm.toISOString() : null,
    };
  });
}
