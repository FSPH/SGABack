/**
 * Domínios fechados de colunas texto da chamada (fonte única; espelham as CHECKs de
 * prisma/migrations/20261205000001_normalizacao_dominios — o teste de migrations compara os dois lados).
 */
export const TICKET_STATUSES = [
  "waiting",
  "called",
  "in_service",
  "paused",
  "finished",
  "cancelled",
  "absent",
  "perdida",
  "unfit",
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Tipos de sala aceitos (o seed antigo usava desk/office/med; a migration os converte para estes). */
export const ROOM_TYPES = ["guiche", "sala", "consultorio"] as const;
export type RoomType = (typeof ROOM_TYPES)[number];

/** Mídia do painel de display. */
export const MEDIA_TYPES = ["youtube", "video", "mixed"] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];
