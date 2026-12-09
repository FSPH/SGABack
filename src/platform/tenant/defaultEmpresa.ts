/**
 * Empresa operadora 'Padrão' (id 1, slug 'padrao'): recebe todo o legado no backfill da migration 20261214000002 e é o tenant
 * único enquanto o runtime não escopa por empresa (fatias 2-5 do multi-tenant).
 *
 * TRANSITÓRIO: usado só nas chaves únicas COMPOSTAS (empresa + campo) que o schema passou a exigir. Quando o escopo por tenant
 * (AsyncLocalStorage) entrar em cada módulo, os chamadores passam a ler o tenant do contexto e este arquivo some junto com os
 * DEFAULT 1 de empresa_operadora_id.
 */
export const DEFAULT_EMPRESA_ID = 1;
