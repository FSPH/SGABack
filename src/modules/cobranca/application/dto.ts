/** Formato JSON das respostas (datas ISO, sem campos internos). Os nomes são o contrato com o front. */
import type { ModuloComPreco, ModuloRecord, PrecoRecord } from "./ports.ts";

export interface PrecoDto {
  id: number;
  moduloId: number;
  amountCents: number;
  currency: "brl";
  interval: "month";
  isCurrent: boolean;
  motivo: string | null;
  createdBy: number | null;
  createdAt: string;
}

export interface ModuloDto {
  id: number;
  code: string;
  nome: string;
  descricao: string | null;
  permissionModules: string[];
  ativo: boolean;
  ordem: number;
  createdAt: string;
  updatedAt: string;
  precoAtual: PrecoDto | null;
}

export const precoDto = (p: PrecoRecord): PrecoDto => ({
  id: p.id, moduloId: p.moduloId, amountCents: p.amountCents, currency: p.currency, interval: p.interval,
  isCurrent: p.isCurrent, motivo: p.motivo, createdBy: p.createdBy, createdAt: p.createdAt.toISOString(),
});

export const moduloDto = (m: ModuloRecord | ModuloComPreco): ModuloDto => ({
  id: m.id, code: m.code, nome: m.nome, descricao: m.descricao, permissionModules: [...m.permissionModules], ativo: m.ativo, ordem: m.ordem,
  createdAt: m.createdAt.toISOString(), updatedAt: m.updatedAt.toISOString(),
  precoAtual: "precoAtual" in m && m.precoAtual ? precoDto(m.precoAtual) : null,
});
