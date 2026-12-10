/**
 * Seed de DESENVOLVIMENTO da Captação: duas agendas ativas + agendamentos de HOJE (para testar "Agendados do dia"):
 * a principal (e-mail obrigatório + confirmação por e-mail) e uma SEM e-mail (OFF + CPF obrigatório, agenda direta).
 * Também cria CAMPANHAS de exemplo (ativa com as duas agendas vinculadas, rascunho, pausada, encerrada pela data e cancelada),
 * com datas relativas a hoje, para exercitar a aba Campanhas (filtros, status efetivo, indicadores, gerar agenda).
 * Idempotente e NÃO destrutivo: só mexe nas agendas de slug SEED_SLUG / SEED_OFF_SLUG (recria os agendamentos delas a cada execução)
 * e nas campanhas de slug "seed-campanha-*" (upsert por slug; nunca apaga nada). Dois parceiros de exemplo (upsert por nameKey)
 * são vinculados às campanhas com local PARCEIRO / público FECHADO_PARCEIRO.
 * Uso: npm run seed:captacao   (exige ao menos 1 unidade/serviço; recusa NODE_ENV=production)
 * Dados 100% fictícios (nomes, CPFs e e-mails de exemplo).
 */
import dotenv from "dotenv";
import type { Prisma } from "@prisma/client";
import { db } from "../src/platform/db/prisma.ts";
import { updateConsentConfig, freshGlobalConsent } from "../src/modules/captacao/application/captacaoConsentGlobal.ts";
import { createCaptacaoHasher, generateToken, hashToken } from "../src/modules/captacao/infra/captacaoToken.ts";
import { toLocal, zonedTimeToUtc } from "../src/modules/captacao/application/captacaoSlots.ts";
import { normalizePartnerName } from "../src/modules/captacao/domain/captacaoParceiro.ts";
import type { CampaignActionType } from "../src/modules/captacao/domain/captacaoCampanha.ts";
import { actionTypeKeyForLegacyCode } from "../src/modules/captacao/domain/captacaoTipoAcao.ts";

dotenv.config();

const SEED_SLUG = "seed-doacao-hoje";
const SEED_OFF_SLUG = "seed-doacao-sem-email";
const TZ = "America/Sao_Paulo";
const DEV_PEPPER = "dev-only-pepper-captacao-seed-0123456789abcdef";

const PRIVACY =
  "TEXTO DE EXEMPLO (DESENVOLVIMENTO) — Aviso de privacidade. Seus dados pessoais (nome, e-mail, telefone e CPF) são usados " +
  "apenas para agendar e confirmar sua doação de sangue, conforme a LGPD (Lei 13.709/2018). Eles são mantidos pelo prazo " +
  "necessário ao atendimento e depois anonimizados. Você pode cancelar o agendamento e solicitar a exclusão dos seus dados " +
  "a qualquer momento. Este texto é apenas um exemplo e deve ser substituído pelo texto aprovado pelo jurídico.";
const HEALTH = "TEXTO DE EXEMPLO (DESENVOLVIMENTO) — Autorizo o tratamento das minhas respostas sobre saúde para avaliar a elegibilidade à doação.";
const GUARDIAN = "TEXTO DE EXEMPLO (DESENVOLVIMENTO) — Sou o responsável legal e autorizo a doação do menor sob minha responsabilidade.";

const CAMPAIGN_SLUGS = {
  active: "seed-campanha-junho-vermelho",
  draft: "seed-campanha-coleta-movel",
  paused: "seed-campanha-estoque-critico",
  ended: "seed-campanha-semana-doador",
  cancelled: "seed-campanha-mutirao-cancelado",
} as const;

/** Parceiros de exemplo (o coordenador é dado do parceiro). Chave de upsert: nameKey (normalizePartnerName). */
const PARTNER_SEEDS: Array<Prisma.CaptacaoParceiroUncheckedCreateInput> = [
  {
    name: "Instituto Exemplo", nameKey: normalizePartnerName("Instituto Exemplo"), logoUrl: "https://exemplo.test/logo.png",
    coordinatorName: "Mariana Teixeira (exemplo)", coordinatorEmail: "coordenacao@exemplo.test", coordinatorPhone: "11987650100",
    addressLine: "Av. Paulista", addressNumber: "1500", district: "Bela Vista", city: "São Paulo", state: "SP", zip: "01310200",
  },
  {
    name: "Empresa Exemplo Ltda", nameKey: normalizePartnerName("Empresa Exemplo Ltda"),
    coordinatorName: "Rafael Prado (exemplo)", coordinatorEmail: "rh@exemplo.test",
    addressLine: "Rua das Flores", addressNumber: "250", district: "Centro", city: "Campinas", state: "SP", zip: "13010000",
  },
];

/** Soma `days` a uma data local "AAAA-MM-DD" (aritmética em UTC, sem fuso). */
function addDaysKey(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
const asDate = (key: string) => new Date(`${key}T00:00:00.000Z`);

/**
 * Campanhas de exemplo (datas relativas a hoje). Cobrem os estados/tipos da tela: a ATIVA cobre hoje e recebe as duas agendas
 * do seed (1:N); a ENCERRADA está gravada como ACTIVE com fim no passado (o status efetivo derivado é ENDED).
 */
function campaignSeeds(today: string, unitId: number, serviceId: number, partnerIds: { instituto: number; empresa: number }): Array<Omit<Prisma.CaptacaoCampanhaUncheckedCreateInput, "actionTypeId"> & { actionType: CampaignActionType }> {
  const common = {
    timezone: TZ, unitId, serviceId, acceptsMinors: false, audienceKind: "ABERTO", priorityBloodTypes: [] as string[], materialUrls: [] as string[],
  };
  return [
    {
      ...common, slug: CAMPAIGN_SLUGS.active, campaignCode: "SEED-JUNHO26", name: "Junho Vermelho — Seed", status: "ACTIVE",
      actionType: "DATA_COMEMORATIVA", locationType: "UNIDADE_FIXA",
      description: "Campanha anual de incentivo à doação (exemplo de desenvolvimento).",
      publicText: "Junho Vermelho: doe sangue e salve vidas. Agende seu horário e traga um documento com foto.",
      startsOn: asDate(addDaysKey(today, -5)), endsOn: asDate(addDaysKey(today, 25)),
      addressLine: "Av. Paulista", addressNumber: "1000", addressComplement: "Térreo", district: "Bela Vista", city: "São Paulo", state: "SP", zip: "01310100",
      locationNotes: "Entrada pela recepção principal.",
      goalDonors: 200, goalBags: 180, goalAppointments: 300, goalFirstTimePct: 30,
      goalByBloodType: { "O-": 30, "A-": 20, "B-": 15 },
      minAge: 16, maxAge: 69, acceptsMinors: true, minWeightKg: 50, priorityBloodTypes: ["O-", "A-", "B-"],
      preDonationGuidance: "Estar alimentado e hidratado, dormir bem na noite anterior e levar documento oficial com foto.",
      utmSource: "cartaz", utmMedium: "qrcode", utmCampaign: "junho-vermelho",
      materialUrls: ["https://exemplo.test/cartaz.pdf"], internalNotes: "Dados fictícios de desenvolvimento.",
      budgetPlanned: 5000, budgetActual: 1200,
    },
    {
      ...common, slug: CAMPAIGN_SLUGS.draft, campaignCode: "SEED-MOVEL", name: "Coleta Externa — Empresa Exemplo (Seed)", status: "DRAFT",
      actionType: "COLETA_EXTERNA_MOVEL", locationType: "UNIDADE_MOVEL", audienceKind: "FECHADO_PARCEIRO",
      description: "Coleta com unidade móvel em empresa parceira (rascunho).",
      startsOn: asDate(addDaysKey(today, 30)), endsOn: asDate(addDaysKey(today, 32)),
      bookingOpensAt: new Date(`${addDaysKey(today, 20)}T11:00:00.000Z`), bookingClosesAt: new Date(`${addDaysKey(today, 31)}T20:00:00.000Z`),
      addressLine: "Rua das Flores", addressNumber: "250", district: "Centro", city: "Campinas", state: "SP", zip: "13010000",
      locationNotes: "Estacionamento coberto; ponto de energia disponível.",
      goalDonors: 60, goalBags: 50, minAge: 18, maxAge: 69, minWeightKg: 50,
      partnerId: partnerIds.empresa,
      internalNotes: "Aguardando confirmação da unidade móvel.", budgetPlanned: 1500,
    },
    {
      ...common, slug: CAMPAIGN_SLUGS.paused, campaignCode: "SEED-ESTOQUE", name: "Estoque Crítico O- — Seed", status: "PAUSED",
      actionType: "ESTOQUE_CRITICO", locationType: "UNIDADE_FIXA",
      publicText: "Estoque de O negativo em nível crítico. Sua doação é urgente.",
      startsOn: asDate(addDaysKey(today, -2)), endsOn: asDate(addDaysKey(today, 10)),
      goalDonors: 80, goalAppointments: 120, priorityBloodTypes: ["O-"], minAge: 18, maxAge: 69,
    },
    {
      ...common, slug: CAMPAIGN_SLUGS.ended, campaignCode: "SEED-SEMANA", name: "Semana do Doador — Seed", status: "ACTIVE",
      actionType: "MUTIRAO", locationType: "PARCEIRO",
      description: "Campanha já encerrada pela data (status gravado ACTIVE; o efetivo é ENDED).",
      startsOn: asDate(addDaysKey(today, -40)), endsOn: asDate(addDaysKey(today, -30)),
      goalDonors: 100, goalBags: 90, partnerId: partnerIds.instituto, budgetPlanned: 800, budgetActual: 760,
    },
    {
      ...common, slug: CAMPAIGN_SLUGS.cancelled, campaignCode: "SEED-CANCEL", name: "Mutirão Cancelado — Seed", status: "CANCELLED",
      actionType: "CAMPANHA_ONLINE", locationType: "UNIDADE_FIXA",
      startsOn: asDate(addDaysKey(today, 5)), endsOn: asDate(addDaysKey(today, 12)),
      goalDonors: 40, internalNotes: "Cancelada por indisponibilidade do local.",
    },
  ];
}

type Seeded = { time: string; name: string; cpf: string; status: string; email: string | null; phone: string };

// Horários em "HH:MM" no fuso da agenda; variam por situação para exercitar a tela (check-in, faltou, pendente...).
const PEOPLE: Seeded[] = [
  { time: "08:00", name: "Ana Beatriz Souza", cpf: "52998224725", status: "AGENDADO", email: "ana.souza@exemplo.test", phone: "11987650001" },
  { time: "08:00", name: "Bruno Henrique Lima", cpf: "11144477735", status: "COMPARECEU", email: "bruno.lima@exemplo.test", phone: "11987650002" },
  { time: "08:30", name: "Carla Mendes Rocha", cpf: "39053344705", status: "AGENDADO", email: "carla.rocha@exemplo.test", phone: "11987650003" },
  { time: "08:30", name: "Diego Alves Pereira", cpf: "86288366757", status: "FALTOU", email: "diego.pereira@exemplo.test", phone: "11987650004" },
  { time: "09:00", name: "Eduarda Martins", cpf: "71428793860", status: "AGENDADO", email: "eduarda.martins@exemplo.test", phone: "11987650005" },
  { time: "09:30", name: "Felipe Costa Ribeiro", cpf: "01234567890", status: "CANCELADO", email: "felipe.ribeiro@exemplo.test", phone: "11987650006" },
  { time: "10:00", name: "Gabriela Nunes", cpf: "45317828791", status: "AGENDADO", email: "gabriela.nunes@exemplo.test", phone: "11987650007" },
  { time: "10:30", name: "Heitor Barbosa", cpf: "14573986209", status: "PENDENTE_CONFIRMACAO", email: "heitor.barbosa@exemplo.test", phone: "11987650008" },
  { time: "11:00", name: "Isabela Ferreira", cpf: "98765432100", status: "AGENDADO", email: "isabela.ferreira@exemplo.test", phone: "11987650009" },
  { time: "11:30", name: "João Pedro Araújo", cpf: "32165498700", status: "AGENDADO", email: "joao.araujo@exemplo.test", phone: "11987650010" },
];

// Agenda sem e-mail (OFF): o doador só tem o token da tela; CPF obrigatório como identidade. Sem pendentes.
const PEOPLE_OFF: Seeded[] = [
  { time: "08:00", name: "Kauã Oliveira Santos", cpf: "52998224725", status: "AGENDADO", email: null, phone: "11987650011" },
  { time: "08:30", name: "Larissa Prado", cpf: "11144477735", status: "COMPARECEU", email: null, phone: "11987650012" },
  { time: "09:00", name: "Mateus Figueiredo", cpf: "39053344705", status: "AGENDADO", email: null, phone: "11987650013" },
  { time: "09:30", name: "Natália Campos", cpf: "86288366757", status: "FALTOU", email: null, phone: "11987650014" },
  { time: "10:00", name: "Otávio Rezende", cpf: "71428793860", status: "CANCELADO", email: null, phone: "11987650015" },
];

type SeedContext = {
  today: string;
  hasher: ReturnType<typeof createCaptacaoHasher>;
  global: Awaited<ReturnType<typeof freshGlobalConsent>>;
  privacy: NonNullable<Awaited<ReturnType<typeof freshGlobalConsent>>["proofs"]["PRIVACY"]>;
};

/** Cria/atualiza a agenda `slug` (janela diária 08:00-12:00, blocos de 30 min) e recria só os agendamentos dela. */
async function seedAgenda(slug: string, data: Omit<Prisma.CaptacaoAgendaUncheckedCreateInput, "slug">, people: Seeded[], ctx: SeedContext) {
  const prisma = db();
  const agenda = await prisma.captacaoAgenda.upsert({ where: { slug }, update: data, create: { slug, ...data } });
  await prisma.captacaoAgendaRegra.deleteMany({ where: { agendaId: agenda.id } });
  await prisma.captacaoAgendaRegra.createMany({
    data: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      agendaId: agenda.id, kind: "WEEKLY", weekday, startTime: "08:00", endTime: "12:00", slotIntervalMinutes: 30,
    })),
  });

  await prisma.captacaoAgendamento.deleteMany({ where: { agendaId: agenda.id } });
  const now = new Date();
  const [y, m, d] = ctx.today.split("-").map(Number);
  const slotDate = new Date(Date.UTC(y, m - 1, d));

  for (const p of people) {
    const slotStart = zonedTimeToUtc(ctx.today, p.time, TZ);
    if (!slotStart) throw new Error(`Horário inválido: ${p.time}`);
    const pending = p.status === "PENDENTE_CONFIRMACAO";
    await prisma.captacaoAgendamento.create({
      data: {
        agendaId: agenda.id,
        slotStart,
        slotDate,
        status: p.status,
        tokenHash: hashToken(generateToken()),
        personKey: ctx.hasher.personKey({ cpf: p.cpf, email: p.email }),
        donorName: p.name,
        donorEmail: p.email,
        donorPhone: p.phone,
        donorCpf: p.cpf,
        consentVersion: ctx.global.version!,
        consentSource: "GLOBAL",
        consentGlobalVersionId: ctx.privacy.id,
        consentNoticeSha256: ctx.privacy.sha256,
        consentAt: now,
        confirmedAt: pending ? null : now,
        confirmExpiresAt: pending ? new Date(now.getTime() + 30 * 60_000) : null,
        cancelledAt: p.status === "CANCELADO" ? now : null,
      },
    });
  }
  return agenda;
}

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("seed:captacao é só para desenvolvimento (NODE_ENV=production).");
  const prisma = db();

  const service = await prisma.service.findFirst({ orderBy: { id: "asc" } });
  if (!service) throw new Error("Nenhum serviço cadastrado. Rode `npm run seed` (ou cadastre unidade/serviço) antes.");

  // 1) Consentimento global (só se estiver vazio; nunca sobrescreve texto real).
  const consent = await freshGlobalConsent();
  if (!consent.version) {
    await updateConsentConfig(
      { privacyNotice: PRIVACY, healthConsentText: HEALTH, guardianConsentText: GUARDIAN, ifVersion: null, approvalRef: "seed-captacao (dev)" },
      { userId: null, now: new Date() },
    );
    console.log("✔ Consentimento global de EXEMPLO gravado.");
  } else {
    console.log(`ℹ Consentimento global já existe (${consent.version}); mantido.`);
  }
  const global = await freshGlobalConsent();
  const privacy = global.proofs.PRIVACY;
  if (!privacy) throw new Error("Consentimento global sem aviso de privacidade.");

  const hasher = createCaptacaoHasher(process.env.CAPTACAO_PEPPER && process.env.CAPTACAO_PEPPER.length >= 32 ? process.env.CAPTACAO_PEPPER : DEV_PEPPER);
  const today = toLocal(new Date(), TZ).date;
  // 2) Campanhas de exemplo (upsert por slug). A ativa cobre hoje e recebe as duas agendas do seed.
  const partnerRows = new Map<string, number>();
  for (const { nameKey, ...rest } of PARTNER_SEEDS) {
    const row = await prisma.captacaoParceiro.upsert({ where: { nameKey }, update: rest, create: { nameKey, ...rest } });
    partnerRows.set(nameKey, row.id);
  }
  const partnerIds = {
    instituto: partnerRows.get(normalizePartnerName("Instituto Exemplo"))!,
    empresa: partnerRows.get(normalizePartnerName("Empresa Exemplo Ltda"))!,
  };
  const campaigns = campaignSeeds(today, service.unitId, service.id, partnerIds);
  const campaignIds = new Map<string, number>();
  for (const c of campaigns) {
    const { slug, ...rest } = c;
    // O tipo vem da migration 20261206000001 (7 semeados): o código legado do exemplo aponta para o tipo equivalente.
    const tipo = await prisma.captacaoTipoAcao.findUniqueOrThrow({ where: { nomeKey: actionTypeKeyForLegacyCode(c.actionType) } });
    const data = { ...rest, actionTypeId: tipo.id };
    const row = await prisma.captacaoCampanha.upsert({ where: { slug }, update: data, create: { slug, ...data } });
    campaignIds.set(slug, row.id);
  }
  const activeCampaignId = campaignIds.get(CAMPAIGN_SLUGS.active)!;

  const base = {
    description: "Agenda de exemplo para desenvolvimento",
    unitId: service.unitId,
    serviceId: service.id,
    campanhaId: activeCampaignId,
    status: "ACTIVE",
    timezone: TZ,
    slotCapacity: 3,
    dailyCapacity: null,
    minAdvanceMinutes: 0,
    maxAdvanceDays: 30,
  };
  const mainAgenda = await seedAgenda(
    SEED_SLUG,
    { ...base, name: "Doação de Sangue — Seed (hoje)", requiredFields: { phone: "REQUIRED", cpf: "REQUIRED" }, donorEmailMode: "REQUIRED", confirmationMode: "EMAIL_CONFIRM" },
    PEOPLE,
    { today, hasher, global, privacy },
  );
  const off = await seedAgenda(
    SEED_OFF_SLUG,
    { ...base, name: "Doação de Sangue — Seed (sem e-mail)", requiredFields: { phone: "REQUIRED", cpf: "REQUIRED" }, donorEmailMode: "OFF", confirmationMode: "NOTIFY_ONLY" },
    PEOPLE_OFF,
    { today, hasher, global, privacy },
  );

  console.log(`✔ Agenda "${SEED_SLUG}" (id ${mainAgenda.id}) ativa; ${PEOPLE.length} agendamentos criados para hoje (${today}).`);
  console.log(`✔ Agenda "${SEED_OFF_SLUG}" (id ${off.id}) ativa, SEM e-mail (OFF, CPF obrigatório); ${PEOPLE_OFF.length} agendamentos de hoje sem e-mail.`);
  console.log(`✔ ${campaigns.length} campanhas de exemplo (slugs "seed-campanha-*"); a ativa ("${CAMPAIGN_SLUGS.active}") tem as 2 agendas acima vinculadas.`);
  console.log("  Abra Captação > Campanhas para vê-las (ativa, rascunho, pausada, encerrada pela data e cancelada).");
  console.log("  Abra Captação > Agendados do dia. Busca por CPF de exemplo: 529.982.247-25");
}

let code = 0;
try {
  await main();
} catch (err) {
  code = 1;
  console.error("Falha no seed da Captação:", err instanceof Error ? `${err.name}: ${err.message}` : err);
}
await db().$disconnect().catch(() => undefined);
process.exit(code);
