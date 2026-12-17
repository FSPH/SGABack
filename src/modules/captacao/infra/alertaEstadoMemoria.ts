/** Estado do alerta de estoque em memória do processo (reinício = pode reenviar um alerta já enviado). */
import type { AlertaEstado, AlertaEstadoStore } from "../application/estoqueAlertaPorts.ts";

export function createAlertaEstadoMemoria(): AlertaEstadoStore {
  const map = new Map<string, AlertaEstado>();
  return {
    get: (tipo) => map.get(tipo),
    set: (tipo, estado) => void map.set(tipo, estado),
    delete: (tipo) => void map.delete(tipo),
  };
}
