import type { Context } from "hono";
import type { AuthContext } from "../../../../platform/auth/authPort.ts";
import { getDonors } from "../../application/hemovidaDonors.ts";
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

export const HemovidaController = {
  listDonors: withCaptacaoErrors(async (c) => {
    const force = c.req.query("atualizar") === "1";
    return c.json(await getDonors(empresaId(c), force));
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
