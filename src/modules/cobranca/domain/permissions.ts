/**
 * Catálogo de permissões da cobrança (convenção `modulo.recurso.acao`; gerir implica ler). Registrado em index.ts.
 * `assinatura.*` é da EMPRESA (o administrador vê/gere a própria assinatura; `ceilingExempt`: alcançável mesmo com um teto definido antes da chave existir);
 * `plataforma.cobranca.gerir` é só do super-admin (platformOnly): catálogo de módulos/preços, régua e isenções.
 */
import type { PermissionDef } from "../../../platform/auth/permissionRegistry.ts";

export const COBRANCA_PERMISSION = {
  ASSINATURA_LER: "assinatura.ler",
  ASSINATURA_GERIR: "assinatura.gerir",
  PLATAFORMA_COBRANCA_GERIR: "plataforma.cobranca.gerir",
} as const;

export const COBRANCA_PERMISSION_DEFS: readonly PermissionDef[] = [
  { key: COBRANCA_PERMISSION.ASSINATURA_LER, descricao: "Ver a assinatura, os módulos contratados e as faturas da empresa", ceilingExempt: true },
  { key: COBRANCA_PERMISSION.ASSINATURA_GERIR, descricao: "Gerir a assinatura da empresa (módulos, forma de pagamento)", ceilingExempt: true },
  { key: COBRANCA_PERMISSION.PLATAFORMA_COBRANCA_GERIR, descricao: "Plataforma: gerir catálogo de módulos, preços, régua de inadimplência e isenções (somente super-admin)", platformOnly: true },
];
