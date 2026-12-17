import type { Context } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { getDonors } from "../../application/hemovidaDonors.ts";
import type { HemovidaDoadorDto, HemovidaSituacao, TelefoneStatus } from "../../domain/hemovida.ts";
import {
  upsertAjusteTelefone,
  deleteAjusteTelefone,
  upsertContato,
  deleteContato,
} from "../../infra/hemovida/hemovidaAjustes.ts";
import { invalidateCache } from "../../infra/hemovida/hemovidaQuery.ts";
import { withCaptacaoErrors, readJson } from "../../application/captacaoErrors.ts";
import { queryEstoque } from "../../infra/mysql/estoqueQuery.ts";
import type { EstoqueSanguineoDto } from "../../domain/estoque.ts";

function empresaId(c: Context): number {
  const auth = c.get("auth") as AuthContext;
  if (auth.empresaId == null) throw new Error("empresaId ausente no contexto de auth");
  return auth.empresaId;
}

function applyFilters(all: HemovidaDoadorDto[], c: Context): HemovidaDoadorDto[] {
  const situacao = c.req.query("situacao") ?? '';
  const telStatus = c.req.query("telStatus") ?? '';
  const telGroup = c.req.query("telGroup") ?? '';
  const tipo = c.req.query("tipo") ?? '';
  const search = (c.req.query("search") ?? '').toLowerCase().trim();
  const hideContacted = c.req.query("hideContacted") === '1';
  const onlyContacted = c.req.query("onlyContacted") === '1';
  const rhNeg = c.req.query("rhNeg") === '1';
  const ddd = (c.req.query("ddd") ?? '').replace(/\D/g, '').slice(0, 2);

  return all.filter((d) => {
    if (situacao && d.situacao !== (situacao as HemovidaSituacao)) return false;
    if (telGroup === 'prontos' && !d.whatsapp) return false;
    if (telGroup === 'ajuste' && d.whatsapp) return false;
    if (!telGroup && telStatus && d.telefoneStatus !== (telStatus as TelefoneStatus)) return false;
    if (tipo && d.tipoSanguineo !== tipo) return false;
    if (rhNeg && !d.tipoSanguineo.includes('-')) return false;
    if (hideContacted && d.contatado) return false;
    if (onlyContacted && !d.contatado) return false;
    if (ddd && !d.telefoneNumero.startsWith(ddd)) return false;
    if (search && !d.nome.toLowerCase().includes(search) && !d.registro.includes(search)
        && !d.telefoneFormatado.includes(search) && !d.telefoneOriginal.includes(search)) return false;
    return true;
  });
}

function buildCounts(all: HemovidaDoadorDto[]) {
  const c = {
    CUMPRIDO: 0, PROXIMO: 0, AGUARDANDO: 0, total: 0,
    prontos: 0, ajuste: 0, invalidos: 0,
    contatados: 0, prontosNoCumprido: 0,
    somadiasAguardando: 0, countAguardando: 0,
  };
  for (const d of all) {
    c.total++;
    if (d.situacao === 'INTERVALO CUMPRIDO') {
      c.CUMPRIDO++;
      if (d.whatsapp) c.prontosNoCumprido++;
    } else if (d.situacao === 'PROXIMO DO RETORNO') {
      c.PROXIMO++;
    } else {
      c.AGUARDANDO++;
      if (d.diasParaRetorno != null && d.diasParaRetorno > 0) {
        c.somadiasAguardando += d.diasParaRetorno;
        c.countAguardando++;
      }
    }
    if (d.whatsapp) c.prontos++;
    else if (d.telefoneStatus === 'invalido' || d.telefoneStatus === 'fixo') c.invalidos++;
    else c.ajuste++;
    if (d.contatado) c.contatados++;
  }
  const mediaDiasAguardando = c.countAguardando > 0 ? Math.round(c.somadiasAguardando / c.countAguardando) : 0;
  return {
    CUMPRIDO: c.CUMPRIDO, PROXIMO: c.PROXIMO, AGUARDANDO: c.AGUARDANDO, total: c.total,
    prontos: c.prontos, ajuste: c.ajuste, invalidos: c.invalidos,
    contatados: c.contatados, prontosNoCumprido: c.prontosNoCumprido, mediaDiasAguardando,
  };
}

export const HemovidaController = {
  listDonors: withCaptacaoErrors(async (c) => {
    const force = c.req.query("atualizar") === "1";
    const page = Math.max(0, parseInt(c.req.query("page") ?? '0', 10));
    const pageSize = Math.min(200, Math.max(1, parseInt(c.req.query("pageSize") ?? '50', 10)));

    const all = await getDonors(empresaId(c), force);
    const counts = buildCounts(all);
    const filtered = applyFilters(all, c);
    const total = filtered.length;
    const totalPages = Math.ceil(total / pageSize) || 1;
    const data = filtered.slice(page * pageSize, (page + 1) * pageSize);

    return c.json({ data, total, page, pageSize, totalPages, counts });
  }),

  updatePhone: withCaptacaoErrors(async (c) => {
    const registro = c.req.param("id");
    const body = await readJson(c) as { numero?: unknown };
    const numero = String(body.numero ?? '').trim();
    if (!numero) return c.json({ error: "numero obrigatório" }, 400);
    await upsertAjusteTelefone(registro, empresaId(c), numero);
    invalidateCache();
    return c.json({ ok: true });
  }),

  deletePhone: withCaptacaoErrors(async (c) => {
    const registro = c.req.param("id");
    await deleteAjusteTelefone(registro, empresaId(c));
    invalidateCache();
    return c.json({ ok: true });
  }),

  markContacted: withCaptacaoErrors(async (c) => {
    const registro = c.req.param("id");
    await upsertContato(registro, empresaId(c));
    return c.json({ ok: true });
  }),

  unmarkContacted: withCaptacaoErrors(async (c) => {
    const registro = c.req.param("id");
    await deleteContato(registro, empresaId(c));
    return c.json({ ok: true });
  }),

  getEstoque: withCaptacaoErrors(async (c) => {
    const force = c.req.query("atualizar") === "1";
    const rows = await queryEstoque(force);
    const normalizeRh = (raw: string): string => {
      const v = raw.trim().toLowerCase()
      if (v === 'p' || v === '+' || v.startsWith('pos')) return '+'
      if (v === 'n' || v === '-' || v.startsWith('neg')) return '-'
      return raw.trim()
    }

    const SITUACAO_PRI: Record<string, number> = {
      emergencia: 1, emerg: 1,
      critico: 2, criti: 2,
      alerta: 3, alert: 3, baixo: 3,
      ideal: 4, adequ: 4, ok: 4, norm: 4,
    }
    const situacaoPri = (s: string | null): number => {
      if (!s) return 9
      const v = s.toLowerCase()
      for (const [k, p] of Object.entries(SITUACAO_PRI)) if (v.includes(k)) return p
      return 9
    }

    // Agrega por tipo sanguíneo (a view tem uma linha por hemocomponente)
    const map = new Map<string, EstoqueSanguineoDto>()
    for (const r of rows) {
      const rh = normalizeRh(r.fatorrh)
      const key = `${r.grupoabo.trim()}${rh}`
      const existing = map.get(key)
      if (existing) {
        existing.quantidade += Number(r.estoque)
        // mantém a situação mais crítica
        if (situacaoPri(r.situacao ?? null) < situacaoPri(existing.situacao)) {
          existing.situacao = r.situacao ?? null
        }
      } else {
        map.set(key, {
          tipoSanguineo: key,
          grupoabo: r.grupoabo.trim(),
          fatorrh: rh,
          quantidade: Number(r.estoque),
          minimo: r.minimo != null ? Number(r.minimo) : null,
          ideal: r.ideal != null ? Number(r.ideal) : null,
          situacao: r.situacao ?? null,
        })
      }
    }
    const itens: EstoqueSanguineoDto[] = Array.from(map.values())
    const total = itens.reduce((s, i) => s + i.quantidade, 0);
    return c.json({ itens, total, atualizadoEm: new Date().toISOString() });
  }),

  exportCsv: withCaptacaoErrors(async (c) => {
    const donors = await getDonors(empresaId(c));
    const header = "registro;nome;tipo;doacoes;ultimaDoacao;proximaDoacao;dias;situacao;telefone;status;contatado\r\n";
    const rows = donors.map((d) =>
      [
        d.registro, `"${d.nome}"`, d.tipoSanguineo, d.doacoes,
        d.ultimaDoacao ?? '', d.proximaDoacao ?? '', d.diasParaRetorno ?? '',
        d.situacao, d.telefoneFormatado, d.telefoneStatus, d.contatado ? 'sim' : 'nao',
      ].join(";")
    ).join("\r\n");
    const bom = "﻿";
    return new Response(bom + header + rows, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="doadores.csv"`,
      },
    });
  }),
};
