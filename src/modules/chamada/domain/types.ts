// Shared Zod schemas for validation across frontend and backend
import { z } from "zod";

/** Code do tipo de prioridade "Agendado" (senha gerada no check-in da Captação). Tipo do sistema: não pode ser excluído, desativado nem ter o code alterado. */
export const SCHEDULED_PRIORITY_CODE = "scheduled";

export const UnitSchema = z.object({
  id: z.number(),
  name: z.string(),
  cnpj: z.string().nullable().optional(),
  address: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  logo_url: z.string().nullable().optional(),
  is_active: z.number().optional(),
});

export type Unit = z.infer<typeof UnitSchema>;

export const ServiceSchema = z.object({
  id: z.number(),
  name: z.string(),
  prefix: z.string(),
  color: z.string().nullable(),
  sla_minutes: z.number().nullable(),
  priority_criteria: z.string().nullable(),
  unit_id: z.number().nullable(),
  allow_normal: z.boolean().default(true),
  is_active: z.number().optional(),
});

export type Service = z.infer<typeof ServiceSchema>;

export const RoomSchema = z.object({
  id: z.number(),
  unit_id: z.number(),
  name: z.string(),
  room_type: z.string(),
  max_capacity: z.number(),
  max_operators: z.number().optional(),
  operator_id: z.number().nullable().optional(),
  is_occupied: z.number().optional(),
  is_active: z.number().optional(),
  can_finalize: z.number().optional(),
  occupants: z.array(z.object({
    operator_id: z.number(),
    operator_name: z.string().nullable().optional(),
    online: z.boolean().optional(),
  })).optional(),
  occupants_online: z.number().optional(),
});

export type Room = z.infer<typeof RoomSchema>;

export const PriorityTypeSchema = z.object({
  id: z.number().optional(),
  name: z.string(),
  description: z.string(),
  emoji: z.string(),
  code: z.string(),
  is_active: z.number().optional(),
  display_order: z.number().optional(),
  priority_level: z.number().optional(),
  icon: z.string().nullable().optional(),
});

export type PriorityType = z.infer<typeof PriorityTypeSchema>;

export const TicketSchema = z.object({
  id: z.number(),
  ticket_number: z.string(),
  service_id: z.number(),
  unit_id: z.number(),
  is_priority: z.number(),
  priority_type: z.string().nullable(),
  /** Nome legível do tipo de prioridade (catálogo; null em senha normal). Painéis Display/Operador. */
  priority_name: z.string().nullable().optional(),
  priority_emoji: z.string().nullable().optional(),
  priority_icon: z.string().nullable().optional(),
  status: z.string(),
  called_at: z.string().nullable(),
  started_at: z.string().nullable(),
  paused_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  room_id: z.number().nullable(),
  operator_id: z.number().nullable(),
  notes: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  service_name: z.string().optional(),
  color: z.string().nullable().optional(),
  prefix: z.string().optional(),
  room_name: z.string().nullable().optional(),
  room_type: z.string().nullable().optional(),
  priority_criteria: z.string().nullable().optional(),
});

export type Ticket = z.infer<typeof TicketSchema>;

export const StatsSchema = z.object({
  total_tickets: z.number(),
  waiting: z.number(),
  in_service: z.number(),
  finished_today: z.number(),
  lost_today: z.number(),
  avg_wait_time: z.number(),
  avg_service_time: z.number(),
});

export type Stats = z.infer<typeof StatsSchema>;

export const PerformanceDataSchema = z.object({
  label: z.string(),
  total: z.number(),
  finished: z.number(),
  lost: z.number(),
});

export type PerformanceData = z.infer<typeof PerformanceDataSchema>;

export const WorkflowStepSchema = z.object({
  id: z.number().optional(),
  name: z.string(),
  step_order: z.number(),
  is_optional: z.number(),
  room_ids: z.array(z.number()).optional(),
  rooms: z.array(z.any()).optional(),
});

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowSchema = z.object({
  id: z.number(),
  name: z.string(),
  description: z.string(),
  is_active: z.number(),
  service_id: z.number().nullable(),
  service_name: z.string().optional(),
  service_color: z.string().optional(),
  steps: z.array(WorkflowStepSchema).optional(),
});

export type Workflow = z.infer<typeof WorkflowSchema>;

// ---------------------------------------------------------------------------
// Histórico de senhas: rastreabilidade (GET /admin/tickets summary e /admin/tickets/:id/timeline)
// ---------------------------------------------------------------------------
export const OperatorRefSchema = z.object({ id: z.number(), name: z.string() });
export type OperatorRef = z.infer<typeof OperatorRefSchema>;

export const TimelineEventDTOSchema = z.object({
  id: z.number(),
  event_type: z.string(),
  occurred_at: z.string(),
  step: z.number().nullable(),
  step_name: z.string().nullable(),
  room_id: z.number().nullable(),
  room_name: z.string().nullable(),
  operator: OperatorRefSchema.nullable(),
  from_status: z.string().nullable(),
  to_status: z.string().nullable(),
  reason: z.string().nullable(),
  elapsed_since_prev_min: z.number().nullable(),
});
export type TimelineEventDTO = z.infer<typeof TimelineEventDTOSchema>;

export const StepSegmentDTOSchema = z.object({
  step: z.number(),
  step_name: z.string(),
  entered_at: z.string().nullable(),
  called_at: z.string().nullable(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  start_operator: OperatorRefSchema.nullable(),
  end_operator: OperatorRefSchema.nullable(),
  room_name: z.string().nullable(),
  wait_min: z.number().nullable(),
  response_min: z.number().nullable(),
  paused_min: z.number().nullable(),
  gross_service_min: z.number().nullable(),
  net_service_min: z.number().nullable(),
  recalls: z.number(),
  anomalous: z.boolean(),
});
export type StepSegmentDTO = z.infer<typeof StepSegmentDTOSchema>;

export const TicketSummaryDTOSchema = z.object({
  source: z.enum(["events", "legacy"]),
  started_by: OperatorRefSchema.nullable(),
  finished_by: OperatorRefSchema.nullable(),
  total_wait_min: z.number().nullable(),
  total_service_min: z.number().nullable(),
  total_paused_min: z.number().nullable(),
  total_elapsed_min: z.number().nullable(),
  recalls: z.number(),
  transfers: z.number(),
  /** Quantidade de etapas percorridas (0 em senhas legadas). */
  steps: z.number(),
  incomplete: z.boolean(),
});
export type TicketSummaryDTO = z.infer<typeof TicketSummaryDTOSchema>;

export const TicketTimelineDTOSchema = z.object({
  ticket_id: z.number(),
  summary: TicketSummaryDTOSchema,
  steps: z.array(StepSegmentDTOSchema),
  events: z.array(TimelineEventDTOSchema),
});
export type TicketTimelineDTO = z.infer<typeof TicketTimelineDTOSchema>;

// ---------------------------------------------------------------------------
// Movimentação de etapa pelo admin (GET /admin/tickets/active e POST /admin/tickets/:id/move)
// ---------------------------------------------------------------------------
export const MOVE_REASON_MIN = 5;
export const MOVE_REASON_MAX = 120;

export const StepRefSchema = z.object({ step: z.number(), name: z.string() });
export type StepRef = z.infer<typeof StepRefSchema>;

/** Senha ativa do dia (sem customer_name/notes: dados pessoais ficam fora desta tela). */
export const ActiveTicketDTOSchema = z.object({
  id: z.number(),
  ticket_number: z.string(),
  status: z.string(),
  service_id: z.number(),
  service_name: z.string(),
  color: z.string().nullable(),
  unit_id: z.number(),
  room_id: z.number().nullable(),
  room_name: z.string().nullable(),
  operator_id: z.number().nullable(),
  operator_name: z.string().nullable(),
  workflow_id: z.number().nullable(),
  workflow_name: z.string().nullable(),
  current_step: z.number().nullable(),
  current_step_name: z.string().nullable(),
  prev_step: StepRefSchema.nullable(),
  next_step: StepRefSchema.nullable(),
  is_priority: z.number(),
  priority_type: z.string().nullable(),
  created_at: z.string().nullable(),
  called_at: z.string().nullable(),
  started_at: z.string().nullable(),
  paused_at: z.string().nullable(),
});
export type ActiveTicketDTO = z.infer<typeof ActiveTicketDTOSchema>;

export const MoveTicketRequestSchema = z.object({
  direction: z.enum(["forward", "back"]),
  from_step: z.number().int(),
  /** Motivo livre curto; NUNCA dados pessoais. */
  reason: z.string().trim().min(MOVE_REASON_MIN).max(MOVE_REASON_MAX),
});
export type MoveTicketRequest = z.infer<typeof MoveTicketRequestSchema>;

export const MoveTicketResponseSchema = z.object({
  success: z.literal(true),
  ticket_id: z.number(),
  from_step: z.number(),
  to_step: z.number(),
  to_step_name: z.string(),
  from_status: z.string(),
  to_status: z.literal("waiting"),
});
export type MoveTicketResponse = z.infer<typeof MoveTicketResponseSchema>;
