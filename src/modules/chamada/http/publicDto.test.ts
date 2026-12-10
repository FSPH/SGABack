import { describe, expect, it } from "vitest";
import { toPublicCreatedTicketDto, toPublicServiceDto } from "./publicDto.ts";

describe("DTOs públicos (contrato)", () => {
  it("serviço: só os campos que o totem/fluxos usam; nada interno (empresa, SLA, timestamps, camelCase cru)", () => {
    const row: any = {
      id: 1, empresaOperadoraId: 9, name: "Triagem", prefix: "T", color: "#fff", slaMinutes: 15, priorityCriteria: "idoso,gestante",
      unitId: 4, allowNormal: false, isActive: true, createdAt: new Date(), updatedAt: new Date(),
    };
    const dto = toPublicServiceDto(row);
    expect(dto).toEqual({
      id: 1, name: "Triagem", prefix: "T", color: "#fff", unit_id: 4, is_active: 1, allow_normal: false, priority_criteria: "idoso,gestante",
    });
    expect(JSON.stringify(dto)).not.toMatch(/empresa|sla|createdAt|updatedAt/i);
  });

  it("senha emitida: id, número, status e criação; nunca empresa/cliente/notas", () => {
    const row: any = { id: 5, empresaOperadoraId: 9, ticketNumber: "A001", status: "waiting", createdAt: null, customerName: "Maria", notes: "x", operatorId: 3 };
    const dto = toPublicCreatedTicketDto(row);
    expect(dto).toEqual({ id: 5, ticketNumber: "A001", ticket_number: "A001", status: "waiting", createdAt: null });
  });
});
