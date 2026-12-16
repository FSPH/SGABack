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

function empresaId(c: Context): number {
  const auth = c.get("auth") as AuthContext;
  if (auth.empresaId == null) throw new Error("empresaId ausente no contexto de auth");
  return auth.empresaId;
}

function applyFilters(all: HemovidaDoadorDto[], c: Context): HemovidaDoadorDto[] {
  const situacao = c.req.query("situacao") ?? '';
  const telStatus = c.req.query("telStatus") ?? '';
  const tipo = c.req.query("tipo") ?? '';
  const search = (c.req.query("search") ?? '').toLowerCase().trim();
  const hideContacted = c.req.query("hideContacted") === '1';

  return all.filter((d) => {
    if (situacao && d.situacao !== (situacao as HemovidaSituacao)) return false;
    if (telStatus && d.telefoneStatus !== (telStatus as TelefoneStatus)) return false;
    if (tipo && d.tipoSanguineo !== tipo) return false;
    if (hideContacted && d.contatado) return false;
    if (search && !d.nome.toLowerCase().includes(search) && !d.registro.includes(search)
        && !d.telefoneFormatado.includes(search) && !d.telefoneOriginal.includes(search)) return false;
    return true;
  });
}

function buildCounts(all: HemovidaDoadorDto[]) {
  const c = { CUMPRIDO: 0, PROXIMO: 0, AGUARDANDO: 0, total: 0, prontos: 0, ajuste: 0, invalidos: 0 };
  for (const d of all) {
    c.total++;
    if (d.situacao === 'INTERVALO CUMPRIDO') c.CUMPRIDO++;
    else if (d.situacao === 'PROXIMO DO RETORNO') c.PROXIMO++;
    else c.AGUARDANDO++;
    if (d.whatsapp) c.prontos++;
    else if (d.telefoneStatus === 'invalido') c.invalidos++;
    else c.ajuste++;
  }
  return c;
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
