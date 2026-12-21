/** Normalização de telefones brasileiros. Portado de lib/telefone.js do painel-doadores. */

const DDDS = new Set([
  11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 24, 27, 28, 31, 32, 33, 34, 35, 37, 38,
  41, 42, 43, 44, 45, 46, 47, 48, 49, 51, 53, 54, 55, 61, 62, 63, 64, 65, 66, 67, 68, 69,
  71, 73, 74, 75, 77, 79, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91, 92, 93, 94, 95, 96, 97, 98, 99,
].map(String));

export type TelefoneStatus = 'ok' | 'corrigido' | 'fixo' | 'invalido';

export interface TelefoneResultado {
  numero: string;
  formatado: string;
  status: TelefoneStatus;
  motivo: string;
  whatsapp: string;
  original?: string;
  alternativos?: string[];
}

export const soDigitos = (s: unknown): string => String(s == null ? '' : s).replace(/\D/g, '');

const repetido = (s: string) => /^(\d)\1+$/.test(s);

export function formatarTelefone(num: string): string {
  if (!num) return '';
  if (num.length === 11) return `(${num.slice(0, 2)}) ${num.slice(2, 7)}-${num.slice(7)}`;
  if (num.length === 10) return `(${num.slice(0, 2)}) ${num.slice(2, 6)}-${num.slice(6)}`;
  return num;
}

function res(numero: string, status: TelefoneStatus, motivo = ''): TelefoneResultado {
  return {
    numero: numero || '',
    formatado: formatarTelefone(numero),
    status,
    motivo,
    whatsapp: (status === 'ok' || status === 'corrigido') ? '55' + numero : '',
  };
}

export function normalizarUm(bruto: unknown, dddPadrao: string | number = '79'): TelefoneResultado {
  const original = soDigitos(bruto);
  let d = original;
  if (!d) return res('', 'invalido', 'vazio');

  let mexeu = false;
  if (d.startsWith('00')) { d = d.slice(2); mexeu = true; }
  if (d.startsWith('55') && (d.length === 12 || d.length === 13)) { d = d.slice(2); }
  if (d.startsWith('0')) {
    if (d.length === 13 || d.length === 14) { d = d.slice(3); mexeu = true; }
    else if (d.length === 11 || d.length === 12) { d = d.slice(1); mexeu = true; }
  }

  if (repetido(d)) return res('', 'invalido', 'dígitos repetidos');

  const ddd = String(dddPadrao || '79');

  if (d.length === 8) {
    if (/^[6-9]/.test(d)) return res(ddd + '9' + d, 'corrigido', `DDD ${ddd} e dígito 9 adicionados automaticamente`);
    if (/^[2-5]/.test(d)) return res(ddd + d, 'fixo', 'telefone fixo');
    return res('', 'invalido', 'número curto');
  }
  if (d.length === 9) {
    if (d[0] === '9') return res(ddd + d, 'corrigido', `DDD ${ddd} adicionado automaticamente`);
    return res('', 'invalido', '9 dígitos sem começar por 9');
  }
  if (d.length === 10) {
    const p = d.slice(0, 2), n = d.slice(2);
    if (!DDDS.has(p)) return res('', 'invalido', `DDD ${p} inexistente`);
    if (/^[6-9]/.test(n)) return res(p + '9' + n, 'corrigido', 'faltava o 9');
    if (/^[2-5]/.test(n)) return res(d, 'fixo', 'telefone fixo');
    return res('', 'invalido', 'número inválido');
  }
  if (d.length === 11) {
    const p = d.slice(0, 2), n = d.slice(2);
    if (!DDDS.has(p)) return res('', 'invalido', `DDD ${p} inexistente`);
    if (n[0] !== '9') return res('', 'invalido', 'celular deve começar com 9');
    if (repetido(n)) return res('', 'invalido', 'dígitos repetidos');
    const padrao = !mexeu && (original === d || original === '55' + d);
    return res(d, padrao ? 'ok' : 'corrigido', padrao ? '' : 'formato ajustado');
  }
  return res('', 'invalido', d.length < 8 ? 'número curto' : 'número longo ou mais de um número junto');
}

export function normalizarTelefone(bruto: unknown, dddPadrao: string | number = '79'): TelefoneResultado {
  const texto = String(bruto == null ? '' : bruto).trim();
  const partes = texto
    .split(/[/;,|\\]|\s+ou\s+|\s+e\s+/i)
    .map((s) => s.trim())
    .filter((s) => soDigitos(s).length > 0);

  if (partes.length === 0) return { ...res('', 'invalido', 'vazio'), original: texto, alternativos: [] };

  const todos = partes.map((p) => normalizarUm(p, dddPadrao));
  const escolhido =
    todos.find((r) => r.status === 'ok') ||
    todos.find((r) => r.status === 'corrigido') ||
    todos.find((r) => r.status === 'fixo') ||
    todos[0]!;

  const alternativos = todos.filter((r) => r !== escolhido && r.numero).map((r) => r.formatado);
  const out: TelefoneResultado = { ...escolhido, original: texto, alternativos };
  if (partes.length > 1 && out.status === 'ok') { out.status = 'corrigido'; out.motivo = 'múltiplos números no campo — melhor encontrado'; }
  return out;
}

/**
 * Versão do algoritmo de `chaveCanonicaWhatsapp` (gravada junto da chave: `chave_versao`). Se a regra mudar, sobe a versão e as
 * chaves antigas podem ser recalculadas sem ambiguidade.
 */
export const CHAVE_WHATSAPP_VERSAO = 1;

/**
 * Chave canônica de um celular brasileiro para casar o número do WhatsApp (que pode vir com ou sem o nono dígito, ex.: o JID da
 * Evolution "557999998888") com o número para o qual a convocação foi enviada ("5579999998888"): "55" + DDD + os ÚLTIMOS 8 dígitos
 * do número local (o nono dígito variável é descartado). Aceita qualquer formato (com DDI/máscara/sufixo "@s.whatsapp.net"): a
 * normalização é a de `normalizarUm`. Número que não normaliza (vazio, curto, DDD inexistente...) => "" (sem chave).
 */
export function chaveCanonicaWhatsapp(digitos: string): string {
  const { numero } = normalizarUm(soDigitos(digitos));
  if (numero.length < 10) return '';
  return '55' + numero.slice(0, 2) + numero.slice(-8);
}
