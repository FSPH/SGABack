import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import dotenv from "dotenv";
import { SCHEDULED_PRIORITY_CODE } from "../src/modules/chamada/domain/types.ts";

dotenv.config();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function main() {
  console.log("🚀 Iniciando Seed: Fluxo de Doação de Sangue...");

  // 1. Limpeza (Opcional, mas seguro para dev)
  try {
    await prisma.workflowStepRoom.deleteMany({});
    await prisma.workflowStep.deleteMany({});
    await prisma.workflow.deleteMany({});
    await prisma.ticket.deleteMany({});
    await prisma.serviceRoom.deleteMany({});
    await prisma.roomOccupancy.deleteMany({});
    await prisma.room.deleteMany({});
    await prisma.displaySettings.deleteMany({});
    await prisma.service.deleteMany({});
    await prisma.unit.deleteMany({});
    await prisma.priorityType.deleteMany({});
  } catch (e) {
    console.log("ℹ️ Limpeza inicial ignorada (banco possivelmente vazio)");
  }

  // 2. Unidade
  const unit = await prisma.unit.create({
    data: { name: "Hemocentro Regional" },
  });

  // 3. Serviço Principal
  const bloodService = await prisma.service.create({
    data: {
      unitId: unit.id,
      name: "Doação de Sangue",
      prefix: "D",
      color: "#ef4444", // Vermelho Sangue
      slaMinutes: 60,
    },
  });

  // 4. Salas (Locais físicos de atendimento)
  const recepcao = await prisma.room.create({
    data: { unitId: unit.id, name: "Recepção Central", roomType: "guiche" },
  });
  const preTriagem = await prisma.room.create({
    data: { unitId: unit.id, name: "Box de Pré-Triagem (Sinais Vitais)", roomType: "sala" },
  });
  const triagemClinica = await prisma.room.create({
    data: { unitId: unit.id, name: "Consultório de Triagem Clínica", roomType: "consultorio" },
  });
  const salaColeta = await prisma.room.create({
    data: { unitId: unit.id, name: "Salão de Coleta de Sangue", roomType: "consultorio" },
  });

  // 5. Workflow (O Cérebro do Fluxo)
  const flow = await prisma.workflow.create({
    data: {
      name: "Fluxo Padrão de Doação",
      description: "Sequência obrigatória para doadores de sangue total",
      serviceId: bloodService.id,
    },
  });

  // 6. Passos do Workflow (Recepção > Pré-triagem > Triagem > Coleta)
  const stepsData = [
    { order: 1, name: "Recepção", roomId: recepcao.id },
    { order: 2, name: "Pré-Triagem", roomId: preTriagem.id },
    { order: 3, name: "Triagem Clínica", roomId: triagemClinica.id },
    { order: 4, name: "Coleta de Sangue", roomId: salaColeta.id },
  ];

  for (const step of stepsData) {
    const ws = await prisma.workflowStep.create({
      data: {
        workflowId: flow.id,
        serviceId: bloodService.id,
        stepOrder: step.order,
        name: step.name,
      },
    });

    // Vincular o passo à sala física
    await prisma.workflowStepRoom.create({
      data: {
        workflowStepId: ws.id,
        roomId: step.roomId,
      },
    });

    // Vincular sala ao serviço via service_rooms (necessário para filtro do painel operador)
    await prisma.serviceRoom.create({
      data: {
        serviceId: bloodService.id,
        roomId: step.roomId,
      },
    });
  }

  // 7. Prioridades
  await prisma.priorityType.createMany({
    data: [
      { name: "Idosos", description: "60 anos ou mais", emoji: "👴", code: "elderly", displayOrder: 1 },
      { name: "Gestantes", description: "Prioridade legal", emoji: "🤰", code: "pregnant", displayOrder: 2 },
      { name: "PCD", description: "Pessoas com deficiência", emoji: "♿", code: "disabled", displayOrder: 3 },
      { name: "Doador Frequente", description: "Fidelidade Hemocentro", emoji: "🩸", code: "frequent", displayOrder: 4 },
      // Tipo do sistema: senha gerada no check-in da Captação (mesma linha da migration 20261106000001)
      { name: "Agendado", description: "Doador com agendamento (check-in da captação)", emoji: "📅", code: SCHEDULED_PRIORITY_CODE, displayOrder: 100 },
    ],
  });

  // 8. Configuração de Painel (Display)
  await prisma.displaySettings.create({
    data: {
      name: "Painel Principal - Hemocentro",
      serviceId: bloodService.id,
      mediaType: "youtube",
      mediaUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    },
  });

  console.log("✅ Seed do Hemocentro Finalizado com Sucesso!");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
