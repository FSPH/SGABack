/** Portas do alerta de estoque sanguíneo crítico (adapters em infra/, composição em index.ts). */
import type { EstoqueSanguineoRow } from "../domain/estoque.ts";
import type { EstoqueCriticoEvent } from "../domain/estoqueAlerta.ts";

export interface EstoqueReader {
  ler(): Promise<EstoqueSanguineoRow[]>;
}

export interface AlertaEstado {
  situacao: string;
  notificadoEm: Date;
}

/** Último alerta enviado por tipo sanguíneo (dedupe entre rodadas). */
export interface AlertaEstadoStore {
  get(tipo: string): AlertaEstado | undefined;
  set(tipo: string, estado: AlertaEstado): void;
  delete(tipo: string): void;
}

/** Destino dos alertas (webhook hoje; doadores no futuro). */
export interface EstoqueAlertaNotifier {
  notificar(eventos: EstoqueCriticoEvent[]): Promise<void>;
}

export interface Clock {
  now(): Date;
}
