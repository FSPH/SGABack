import type { Context } from "hono";
import { z } from "zod";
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
import { withCaptacaoErrors, readJson, parseOrThrow, notFound, CaptacaoError } from "../../application/captacaoErrors.ts";
import { queryEstoque, invalidateEstoqueCache } from "../../infra/mysql/estoqueQuery.ts";
import { queryParams, getParamById, updateParam } from "../../infra/mysql/estoqueParamsQuery.ts";
import { agregarPorTipo, parseSituacao } from "../../domain/estoque.ts";
import { editableOf, validateParamOrder } from "../../domain/estoqueParams.ts";
import { parseId } from "../../../../platform/http/params.ts";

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

/** decimal(12,8): até 4 dígitos inteiros. */
const decimalParam = z.number().finite().min(0).max(9999.99999999);

/**
 * PATCH parcial de tb_interface_params: só campos editáveis (id/grupo/fator são imutáveis => `strict` rejeita),
 * ao menos um campo. O resultado mesclado precisa respeitar a ordem das faixas (validateParamOrder).
 */
const paramPatchSchema = z
  .object({
    estoque_min: z.number().int().min(0).max(32767),
    estoque_emergencia: decimalParam,
    estoque_critico_min: decimalParam,
    estoque_critico_max: decimalParam,
    estoque_alerta_min: decimalParam,
    estoque_alerta_max: decimalParam,
    estoque_ideal: decimalParam,
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: "Informe ao menos um campo" });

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
    const itens = agregarPorTipo(await queryEstoque(force));
    const total = itens.reduce((s, i) => s + i.quantidade, 0);
    const atualizadoEm = itens.reduce<string | null>((acc, i) => {
      if (!i.updatedAt) return acc;
      if (!acc) return i.updatedAt;
      return i.updatedAt > acc ? i.updatedAt : acc;
    }, null) ?? new Date().toISOString();
    return c.json({ itens, total, atualizadoEm });
  }),

  getEstoqueCriticos: withCaptacaoErrors(async (c) => {
    // Usa cache (sem force) — leve o suficiente para o badge do nav (polling a cada 5 min)
    const itens = agregarPorTipo(await queryEstoque());
    const criticos = itens.filter((i) => {
      const s = parseSituacao(i.situacao);
      return s === "EMERGENCIA" || s === "CRITICO";
    });
    return c.json({
      count: criticos.length,
      itens: criticos.map((i) => ({ tipoSanguineo: i.tipoSanguineo, situacao: i.situacao, quantidade: i.quantidade })),
    });
  }),

  getParams: withCaptacaoErrors(async (c) => {
    return c.json(await queryParams());
  }),

  patchParam: withCaptacaoErrors(async (c) => {
    // tb_interface_params é global (MySQL fsph_cms): restringe escrita à empresa configurada em ESTOQUE_PARAMS_EMPRESA_ID.
    const empresaParamsId = Number(process.env.ESTOQUE_PARAMS_EMPRESA_ID ?? "");
    if (!Number.isInteger(empresaParamsId) || empresaParamsId <= 0 || empresaId(c) !== empresaParamsId) {
      throw new CaptacaoError(403, "FORBIDDEN", "Apenas a empresa gestora do Hemovida pode alterar estes parâmetros");
    }
    const id = parseId(c.req.param("id"));
    if (id === null) throw notFound("Parâmetro não encontrado");
    const patch = parseOrThrow(paramPatchSchema, await readJson(c));
    const atual = await getParamById(id);
    if (!atual) throw notFound("Parâmetro não encontrado");
    const merged = { ...editableOf(atual), ...patch };
    const ordemInvalida = validateParamOrder(merged);
    if (ordemInvalida) throw new CaptacaoError(400, "INVALID_ORDER", ordemInvalida);
    if (!(await updateParam(id, merged))) throw notFound("Parâmetro não encontrado");
    invalidateEstoqueCache();
    return c.json({ ...atual, ...merged });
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
