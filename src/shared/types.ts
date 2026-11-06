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
});

export type PriorityType = z.infer<typeof PriorityTypeSchema>;

export const TicketSchema = z.object({
  id: z.number(),
  ticket_number: z.string(),
  service_id: z.number(),
  unit_id: z.number(),
  is_priority: z.number(),
  priority_type: z.string().nullable(),
  status: z.string(),
  called_at: z.string().nullable(),
  started_at: z.string().nullable(),
  paused_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  room_id: z.number().nullable(),
  operator_id: z.number().nullable(),
  notes: z.string().nullable(),
  rating: z.number().nullable(),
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
