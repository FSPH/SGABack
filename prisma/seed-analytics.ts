/**
 * Seed de DEMONSTRAÇÃO para o módulo de Analytics.
 *
 * - Só ADICIONA tickets (e seus ticket_events) usando unidades/serviços/salas já existentes.
 *   Não apaga nem altera nenhum outro dado.
 * - Todos os tickets criados levam o marcador em `notes` para remoção segura (--clean).
 * - Dados determinísticos (mesma semente => mesmo resultado).
 *
 * Uso:
 *   npx tsx prisma/seed-analytics.ts                 # 30 dias, ~90 senhas/dia útil
 *   npx tsx prisma/seed-analytics.ts --days=14 --per-day=60
 *   npx tsx prisma/seed-analytics.ts --clean         # remove só o que este script criou
 *
 * Os 10 dias mais antigos ficam SEM ticket_events (simula histórico anterior à
 * instrumentação) para demonstrar o aviso de "fonte mista". Use --events-all para gerar
 * eventos em todo o período.
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import dotenv from "dotenv";

dotenv.config();

const MARKER = "[SEED-ANALYTICS]";
const TZ_OFFSET_H = 3; // America/Sao_Paulo = UTC-3 (sem horário de verão)
const OPEN_HOUR = 7; // 07:00 BRT
const CLOSE_HOUR = 18; // 18:00 BRT (exclusivo)

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const num = (name: string, def: number) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  const v = a ? Number(a.split("=")[1]) : def;
  return Number.isFinite(v) && v > 0 ? v : def;
};
const DAYS = Math.min(num("days", 30), 120);
const PER_DAY = Math.min(num("per-day", 90), 400);
const EVENTS_ALL = flag("events-all");
const NO_EVENT_DAYS = EVENTS_ALL ? 0 : Math.min(10, Math.floor(DAYS / 3));

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

// PRNG determinístico (mulberry32)
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261019);
const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
function gauss() {
  const u = Math.max(rnd(), 1e-9);
  const v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const logNormal = (median: number, sigma: number) => median * Math.exp(sigma * gauss());
const minutes = (m: number) => m * 60_000;

// Chegadas por hora local (07..17) e por dia da semana (0=dom)
const HOUR_WEIGHT = [0.5, 1.2, 1.6, 1.3, 1.0, 0.8, 1.1, 1.4, 1.1, 0.8, 0.4];
const DOW_FACTOR = [0, 1.25, 1.1, 1.0, 1.0, 0.9, 0.35];

function pickHour(): number {
  const total = HOUR_WEIGHT.reduce((s, w) => s + w, 0);
  let r = rnd() * total;
  for (let i = 0; i < HOUR_WEIGHT.length; i++) {
    r -= HOUR_WEIGHT[i];
    if (r <= 0) return OPEN_HOUR + i;
  }
  return OPEN_HOUR;
}

type Plan = {
  createdAt: Date;
  status: string;
  calledAt: Date | null;
  firstCalledAt: Date | null;
  recalledAt: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  unfit: boolean;
};

function planTicket(createdAt: Date, hourWeight: number, isPriority: boolean, svcMedian: number, now: Date, isToday: boolean): Plan {
  // Espera até a 1ª chamada (min): mediana cresce nos horários de pico; prioridade espera menos; 2% de outliers.
  let waitMin = logNormal((6 + 6 * hourWeight) * (isPriority ? 0.5 : 1), 0.6);
  if (rnd() < 0.02) waitMin += 60 + rnd() * 60;
  waitMin = Math.min(waitMin, 180);

  const r = rnd();
  const stalePast = !isToday;
  let outcome: "finished" | "absent" | "cancelled" | "unfit" | "perdida";
  if (r < 0.8) outcome = "finished";
  else if (r < 0.86) outcome = "absent";
  else if (r < 0.91) outcome = "cancelled";
  else if (r < 0.93) outcome = "unfit";
  else if (r < 0.945 && stalePast) outcome = "perdida";
  else outcome = "finished";

  const base: Plan = {
    createdAt, status: "waiting", calledAt: null, firstCalledAt: null, recalledAt: null,
    startedAt: null, finishedAt: null, unfit: false,
  };

  if (outcome === "perdida") return { ...base, status: "perdida" };

  const firstCall = new Date(createdAt.getTime() + minutes(waitMin));
  // cancelamento antes de ser chamado (30% dos cancelamentos)
  if (outcome === "cancelled" && rnd() < 0.3) {
    const fin = new Date(createdAt.getTime() + minutes(Math.min(waitMin, 5 + rnd() * 20)));
    return fin > now ? base : { ...base, status: "cancelled", finishedAt: fin };
  }
  if (firstCall > now) return base; // ainda aguardando

  const recalled = rnd() < 0.12;
  const recalledAt = recalled ? new Date(firstCall.getTime() + minutes(1 + rnd() * 2)) : null;
  const lastCall = recalledAt && recalledAt <= now ? recalledAt : firstCall;
  const called: Plan = { ...base, status: "called", firstCalledAt: firstCall, calledAt: lastCall, recalledAt: recalledAt && recalledAt <= now ? recalledAt : null };

  if (outcome === "absent") {
    const fin = new Date(lastCall.getTime() + minutes(2 + rnd() * 2));
    return fin > now ? called : { ...called, status: "absent", finishedAt: fin };
  }
  if (outcome === "cancelled") {
    const fin = new Date(lastCall.getTime() + minutes(1 + rnd() * 3));
    return fin > now ? called : { ...called, status: "cancelled", finishedAt: fin };
  }

  const startedAt = new Date(lastCall.getTime() + minutes(0.5 + rnd() * 2.5));
  if (startedAt > now) return called;
  const svcMin = Math.max(1.5, logNormal(svcMedian, 0.5));
  const finishedAt = new Date(startedAt.getTime() + minutes(svcMin));
  if (finishedAt > now) return { ...called, status: "in_service", startedAt };
  return { ...called, status: outcome === "unfit" ? "unfit" : "finished", startedAt, finishedAt, unfit: outcome === "unfit" };
}

async function clean() {
  const r = await prisma.ticket.deleteMany({ where: { notes: MARKER } });
  console.log(`🧹 Removidos ${r.count} tickets do seed de analytics (eventos removidos em cascata).`);
}

async function main() {
  if (flag("clean")) return clean();

  const units = await prisma.unit.findMany({ where: { isActive: true }, orderBy: { id: "asc" } });
  const services = await prisma.service.findMany({ where: { isActive: true }, orderBy: { id: "asc" } });
  const rooms = await prisma.room.findMany({ where: { isActive: true } });
  if (!units.length || !services.length) {
    console.error("❌ Não há unidades/serviços ativos. Cadastre-os (ou rode o seed base em um banco vazio) e tente de novo.");
    process.exit(1);
  }
  const already = await prisma.ticket.count({ where: { notes: MARKER } });
  if (already > 0) {
    console.error(`❌ Já existem ${already} tickets deste seed. Rode com --clean antes de gerar de novo.`);
    process.exit(1);
  }
  const priorityTypes = await prisma.priorityType.findMany({ where: { isActive: true } });

  const now = new Date();
  const serviceMedians = new Map(services.map((s, i) => [s.id, 6 + i * 2.5]));
  const counters = new Map<string, number>();
  let created = 0, withEvents = 0, eventRows = 0;
  const statusCount: Record<string, number> = {};

  const jobs: Array<() => Promise<unknown>> = [];

  for (let d = DAYS - 1; d >= 0; d--) {
    // dia local de referência (BRT): meia-noite local = 03:00 UTC
    const ref = new Date(now.getTime() - d * 86_400_000 - TZ_OFFSET_H * 3_600_000);
    const y = ref.getUTCFullYear(), m = ref.getUTCMonth(), day = ref.getUTCDate();
    const dow = new Date(Date.UTC(y, m, day)).getUTCDay();
    const factor = DOW_FACTOR[dow];
    if (factor === 0) continue;
    const isToday = d === 0;
    const hasEvents = d < DAYS - NO_EVENT_DAYS;
    const n = Math.round(PER_DAY * factor * (0.85 + rnd() * 0.3));

    for (let i = 0; i < n; i++) {
      const service = pick(services);
      const unitId = service.unitId ?? units[0].id;
      const hour = pickHour();
      const createdAt = new Date(Date.UTC(y, m, day, hour + TZ_OFFSET_H, Math.floor(rnd() * 60), Math.floor(rnd() * 60)));
      if (createdAt > now) continue;

      const isPriority = rnd() < 0.2;
      const priorityType = isPriority && priorityTypes.length ? pick(priorityTypes).code : null;
      const plan = planTicket(createdAt, HOUR_WEIGHT[hour - OPEN_HOUR], isPriority, serviceMedians.get(service.id)!, now, isToday);

      const key = `${y}-${m}-${day}-${service.id}`;
      const seq = (counters.get(key) ?? 0) + 1;
      counters.set(key, seq);
      const ticketNumber = `${service.prefix}${String(seq).padStart(3, "0")}${isPriority ? "P" : ""}`;

      const unitRooms = rooms.filter((r) => r.unitId === unitId);
      const room = unitRooms.length ? pick(unitRooms) : null;
      const operatorId = plan.calledAt ? 1 + Math.floor(rnd() * 4) : null;

      const ev = (eventType: string, at: Date, from: string | null, to: string | null, extra: { reason?: string } = {}) => ({
        eventType, occurredAt: at, roomId: plan.calledAt ? room?.id ?? null : null, operatorId,
        fromStatus: from, toStatus: to, step: 1, ...extra,
      });
      const events = [];
      if (hasEvents) {
        events.push({ ...ev("created", createdAt, null, "waiting"), roomId: null, operatorId: null });
        if (plan.firstCalledAt) events.push(ev("called", plan.firstCalledAt, "waiting", "called"));
        if (plan.recalledAt) events.push(ev("recalled", plan.recalledAt, "called", "called"));
        if (plan.startedAt) events.push(ev("started", plan.startedAt, "called", "in_service"));
        if (plan.finishedAt) {
          if (plan.status === "absent") events.push(ev("absent", plan.finishedAt, "called", "absent"));
          else if (plan.status === "cancelled") events.push(ev("cancelled", plan.finishedAt, plan.firstCalledAt ? "called" : "waiting", "cancelled"));
          else events.push(ev("finished", plan.finishedAt, "in_service", plan.status, plan.unfit ? { reason: "unfit" } : {}));
        }
      }

      statusCount[plan.status] = (statusCount[plan.status] ?? 0) + 1;
      created++;
      if (events.length) { withEvents++; eventRows += events.length; }

      jobs.push(() =>
        prisma.ticket.create({
          data: {
            ticketNumber, serviceId: service.id, unitId, isPriority, priorityType,
            status: plan.status, calledAt: plan.calledAt, startedAt: plan.startedAt, finishedAt: plan.finishedAt,
            roomId: plan.calledAt ? room?.id ?? null : null, operatorId,
            notes: MARKER, calledRooms: plan.calledAt && room ? String(room.id) : "",
            currentStep: 1, workflowCompleted: plan.status === "finished",
            createdAt, updatedAt: plan.finishedAt ?? plan.calledAt ?? createdAt,
            ...(events.length ? { events: { create: events } } : {}),
          },
        })
      );
    }
  }

  console.log(`⏳ Gravando ${created} tickets (${DAYS} dias, ${units.length} unidade(s), ${services.length} serviço(s))...`);
  const CHUNK = 25;
  for (let i = 0; i < jobs.length; i += CHUNK) {
    await Promise.all(jobs.slice(i, i + CHUNK).map((j) => j()));
    if ((i / CHUNK) % 20 === 0) process.stdout.write(`\r   ${Math.min(i + CHUNK, jobs.length)}/${jobs.length}`);
  }
  console.log(`\r   ${jobs.length}/${jobs.length}`);

  console.log("\n✅ Seed de analytics concluído");
  console.log(`   Tickets: ${created} (com eventos: ${withEvents}, sem eventos: ${created - withEvents}) | Eventos: ${eventRows}`);
  console.log("   Por status:", statusCount);
  console.log(`   Os ${NO_EVENT_DAYS} dias mais antigos ficaram sem ticket_events (fonte "mista" no painel).`);
  console.log("   Para remover: npx tsx prisma/seed-analytics.ts --clean");
}

main()
  .catch((e) => { console.error("❌ Falha no seed:", e); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); await pool.end(); });
