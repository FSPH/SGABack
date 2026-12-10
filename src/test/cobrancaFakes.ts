/**
 * Fakes em memória da cobrança (portas de application/ports.ts) para os testes de serviço e de rota. Só testes importam.
 * Reproduzem as garantias do banco que a aplicação usa: code único (conflito), uma versão de preço corrente por módulo.
 */
import { buildCobranca } from "../modules/cobranca/compose.ts";
import type {
  AssinaturaDetalhe, AssinaturaRecord, AssinaturaRepository, AuditEntry, CatalogoRepository, CobrancaFatosRepository, ContaComEmpresa, ContaRecord, ContaRepository, EventoFalho,
  EventoRegistrado, FaturaAbertaRecord, FaturaRecord, FaturaRepository, FiltroContas, HistoricoEstadoEntry, ItemContratado, ItemResolvido, ModuloComPreco, ModuloPatch, ModuloRecord,
  MudancaDeEstado, NovoModulo, NovoPreco, PaymentGateway, PermissionRegistryPort, PrecoDoStripe, PrecoRecord, ReguaRepository, Repos, StatusEvento, StripeEventoRepository, UnitOfWork,
} from "../modules/cobranca/application/ports.ts";
import { statusVigente } from "../modules/cobranca/domain/assinatura.ts";
import { eventoParaJson, type AssinaturaStripe, type EventoStripe, type FaturaStripe } from "../modules/cobranca/domain/stripeModelos.ts";
import type { EstadoAcesso } from "../modules/cobranca/domain/estadoAcesso.ts";
import { cobrancaError } from "../modules/cobranca/domain/errors.ts";
import type { PermissaoRegistrada } from "../modules/cobranca/domain/modulo.ts";
import { REGUA_PADRAO, type Regua, type ReguaParcial } from "../modules/cobranca/domain/regua.ts";

export const NOW = new Date("2026-12-09T12:00:00.000Z");

export const TEST_REGISTRO: readonly PermissaoRegistrada[] = [
  { key: "app.acessar", module: "chamada" },
  { key: "chamada.operar", module: "chamada" },
  { key: "analytics.ler", module: "chamada" },
  { key: "analytics.exportar", module: "chamada" },
  { key: "captacao.atendimento", module: "captacao" },
  { key: "usuarios.ler", module: "identidade" },
  { key: "assinatura.ler", module: "cobranca" },
  { key: "plataforma.empresas.gerir", module: "identidade", platformOnly: true },
  { key: "plataforma.cobranca.gerir", module: "cobranca", platformOnly: true },
];

export interface FakeSub {
  id: number;
  contaId: number;
  stripeSubscriptionId: string;
  status: string;
  collectionMethod: string | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  trialEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: Date | null;
  stripeUpdatedAt: Date | null;
  itens: Array<ItemResolvido & { pendingRemovalAt: Date | null }>;
}

export interface FakeInvoice {
  contaId: number;
  assinaturaId: number | null;
  stripeUpdatedAt: Date | null;
  record: FaturaRecord;
}

export class FakeStore {
  modulos: ModuloRecord[] = [];
  precos: PrecoRecord[] = [];
  regua: Regua | null = { ...REGUA_PADRAO };
  reguaUpdatedBy: number | null = null;
  audit: AuditEntry[] = [];
  overrides = new Map<number, ReguaParcial>();
  contas: ContaRecord[] = [];
  empresas = new Map<number, { nome: string; slug: string; isActive: boolean }>();
  faturas: Array<FaturaAbertaRecord & { contaId: number }> = [];
  assinaturas = new Map<number, AssinaturaRecord>();
  historico: HistoricoEstadoEntry[] = [];
  /** Assinaturas/faturas gravadas pela sincronização com o Stripe (as de teste antigas usam `assinaturas`/`faturas` acima). */
  subs: FakeSub[] = [];
  invoices: FakeInvoice[] = [];
  eventos = new Map<string, { evento: EventoStripe; payload: unknown; status: StatusEvento; attempts: number; lastError: string | null }>();
  /** Ordem das chamadas de lock por empresa (a transação real serializa por advisory lock). */
  locks: number[] = [];
  private seq = 0;
  /** Os registros de conta são imutáveis (readonly): o teste troca o registro da empresa por uma cópia com o patch. */
  patchConta(empresaId: number, patch: Partial<ContaRecord>): void {
    const i = this.contas.findIndex((c) => c.empresaId === empresaId);
    this.contas[i] = { ...this.contas[i], ...patch };
  }
  nextId(): number {
    return ++this.seq;
  }
}

class FakeCatalogo implements CatalogoRepository {
  constructor(private readonly s: FakeStore) {}

  private comPreco(m: ModuloRecord): ModuloComPreco {
    return { ...m, precoAtual: this.s.precos.find((p) => p.moduloId === m.id && p.isCurrent) ?? null };
  }

  async list() {
    return [...this.s.modulos].sort((a, b) => a.ordem - b.ordem || a.id - b.id).map((m) => this.comPreco(m));
  }

  async findById(id: number) {
    const m = this.s.modulos.find((x) => x.id === id);
    return m ? this.comPreco(m) : null;
  }

  async create(data: NovoModulo) {
    if (this.s.modulos.some((m) => m.code === data.code)) throw cobrancaError.conflict("MODULO_CODE_IN_USE", "Já existe um módulo com este código");
    const m: ModuloRecord = { id: this.s.nextId(), ...data, stripeProductId: null, stripeSyncError: null, createdAt: NOW, updatedAt: NOW };
    this.s.modulos.push(m);
    return m;
  }

  async update(id: number, patch: ModuloPatch) {
    const i = this.s.modulos.findIndex((x) => x.id === id);
    if (i < 0) return null;
    this.s.modulos[i] = { ...this.s.modulos[i], ...patch };
    return this.s.modulos[i];
  }

  async listPrecos(moduloId: number) {
    return this.s.precos.filter((p) => p.moduloId === moduloId).sort((a, b) => b.id - a.id);
  }

  async aposentarPrecoAtual(moduloId: number) {
    this.s.precos = this.s.precos.map((p) => (p.moduloId === moduloId && p.isCurrent ? { ...p, isCurrent: false } : p));
  }

  async criarPreco(data: NovoPreco) {
    if (this.s.precos.some((p) => p.moduloId === data.moduloId && p.isCurrent)) throw cobrancaError.conflict("PRECO_CONCORRENTE", "O preço foi alterado por outra operação; tente novamente");
    const p: PrecoRecord = {
      id: this.s.nextId(), moduloId: data.moduloId, amountCents: data.amountCents, currency: "brl", interval: "month", isCurrent: true,
      motivo: data.motivo, createdBy: data.createdBy, stripePriceId: null, stripeSyncError: null, createdAt: NOW,
    };
    this.s.precos.push(p);
    return p;
  }

  async definirStripeProduct(moduloId: number, r: { productId: string } | { erro: string }) {
    const i = this.s.modulos.findIndex((m) => m.id === moduloId);
    this.s.modulos[i] = { ...this.s.modulos[i], ...("productId" in r ? { stripeProductId: r.productId, stripeSyncError: null } : { stripeSyncError: r.erro }) };
  }

  async definirStripePrice(precoId: number, r: { priceId: string } | { erro: string }) {
    this.s.precos = this.s.precos.map((p) => (p.id === precoId ? { ...p, ...("priceId" in r ? { stripePriceId: r.priceId, stripeSyncError: null } : { stripeSyncError: r.erro }) } : p));
  }

  async findPrecosPorStripeIds(ids: readonly string[]): Promise<PrecoDoStripe[]> {
    return this.s.precos.filter((p) => p.stripePriceId && ids.includes(p.stripePriceId)).map((p) => ({ precoId: p.id, moduloId: p.moduloId, stripePriceId: p.stripePriceId as string }));
  }
}

class FakeRegua implements ReguaRepository {
  constructor(private readonly s: FakeStore) {}
  async getGlobal() {
    return this.s.regua;
  }
  async saveGlobal(regua: Regua, updatedBy: number | null) {
    this.s.regua = { ...regua };
    this.s.reguaUpdatedBy = updatedBy;
  }
  async getOverride(empresaId: number) {
    return this.s.overrides.get(empresaId) ?? null;
  }
  async saveOverride(empresaId: number, override: ReguaParcial) {
    this.s.overrides.set(empresaId, Object.fromEntries(Object.entries(override).filter(([, v]) => v !== null && v !== undefined)) as ReguaParcial);
  }
  async deleteOverride(empresaId: number) {
    return this.s.overrides.delete(empresaId);
  }
}

class FakeContas implements ContaRepository {
  constructor(private readonly s: FakeStore) {}
  private replace(id: number, patch: Partial<ContaRecord>): ContaRecord {
    const i = this.s.contas.findIndex((c) => c.id === id);
    this.s.contas[i] = { ...this.s.contas[i], ...patch };
    return this.s.contas[i];
  }
  private comEmpresa(c: ContaRecord): ContaComEmpresa {
    const e = this.s.empresas.get(c.empresaId) ?? { nome: `Empresa ${c.empresaId}`, slug: `e${c.empresaId}`, isActive: true };
    return { ...c, empresaNome: e.nome, empresaSlug: e.slug, empresaAtiva: e.isActive };
  }
  async findByEmpresaId(empresaId: number) {
    return this.s.contas.find((c) => c.empresaId === empresaId) ?? null;
  }
  async listar(f: FiltroContas) {
    return this.s.contas
      .map((c) => this.comEmpresa(c))
      .filter((c) => (!f.estado || c.accessState === f.estado) && (f.isenta === undefined || c.exempt === f.isenta) && (!f.busca || `${c.empresaNome} ${c.empresaSlug}`.toLowerCase().includes(f.busca.toLowerCase())));
  }
  async obter(empresaId: number) {
    const c = await this.findByEmpresaId(empresaId);
    return c ? this.comEmpresa(c) : null;
  }
  async criarSeNaoExiste(d: { empresaId: number; trialEndsAt: Date | null; accessState: EstadoAcesso; since: Date }) {
    const existente = await this.findByEmpresaId(d.empresaId);
    if (existente) return existente;
    const c: ContaRecord = {
      id: this.s.nextId(), empresaId: d.empresaId, exempt: false, exemptReason: null, trialEndsAt: d.trialEndsAt, accessState: d.accessState, accessStateSince: d.since,
      nextReviewAt: null, factsVerifiedAt: null, entitlementsVersion: 0, stripeCustomerId: null, livemode: false, createdAt: NOW,
    };
    this.s.contas.push(c);
    return c;
  }
  async definirIsencao(id: number, d: { exempt: boolean; motivo: string | null }) {
    const c = this.s.contas.find((x) => x.id === id)!;
    return this.replace(id, { exempt: d.exempt, exemptReason: d.exempt ? d.motivo : null, accessState: d.exempt ? "ISENTA" : "TRIAL", nextReviewAt: null, entitlementsVersion: c.entitlementsVersion + 1 });
  }
  async definirTrial(id: number, trialEndsAt: Date | null) {
    const c = this.s.contas.find((x) => x.id === id)!;
    return this.replace(id, { trialEndsAt, nextReviewAt: null, entitlementsVersion: c.entitlementsVersion + 1 });
  }
  async aplicarEstado(id: number, m: MudancaDeEstado) {
    const c = this.s.contas.find((x) => x.id === id)!;
    if (c.accessState !== m.de) return false;
    this.replace(id, { accessState: m.para, accessStateSince: m.since, nextReviewAt: m.nextReviewAt, entitlementsVersion: c.entitlementsVersion + 1 });
    return true;
  }
  async reagendar(id: number, nextReviewAt: Date) {
    this.replace(id, { nextReviewAt });
  }
  async findByStripeCustomerId(customerId: string) {
    return this.s.contas.find((c) => c.stripeCustomerId === customerId) ?? null;
  }
  async definirStripeCustomer(id: number, customerId: string, livemode: boolean) {
    if (this.s.contas.find((x) => x.id === id)?.stripeCustomerId) return false;
    this.replace(id, { stripeCustomerId: customerId, livemode });
    return true;
  }
  async marcarFatosVerificados(id: number, at: Date) {
    this.replace(id, { factsVerifiedAt: at });
  }
  async travarEmpresa(empresaId: number) {
    this.s.locks.push(empresaId);
  }
}

class FakeFatos implements CobrancaFatosRepository {
  constructor(private readonly s: FakeStore) {}
  async faturasAbertas(contaId: number) {
    const sincronizadas = this.s.invoices.filter((f) => f.contaId === contaId && f.record.status === "open").map((f) => ({ dueDate: f.record.dueDate }));
    return [...this.s.faturas.filter((f) => f.contaId === contaId), ...sincronizadas];
  }
  async assinaturaAtual(contaId: number): Promise<AssinaturaRecord | null> {
    const legada = this.s.assinaturas.get(contaId);
    if (legada) return legada;
    const subs = this.s.subs.filter((x) => x.contaId === contaId).sort((a, b) => b.id - a.id);
    const r = subs.find((x) => statusVigente(x.status)) ?? subs[0];
    if (!r) return null;
    const chaves = r.itens.flatMap((i) => this.s.modulos.find((m) => m.id === i.moduloId)?.permissionModules ?? []);
    return { status: r.status, currentPeriodEnd: r.currentPeriodEnd, canceledAt: r.canceledAt, chavesContratadas: [...new Set(chaves)] };
  }
}

class FakeAssinaturas implements AssinaturaRepository {
  constructor(private readonly s: FakeStore) {}

  private detalhe(r: FakeSub): AssinaturaDetalhe {
    const itens: ItemContratado[] = r.itens.map((i) => {
      const modulo = this.s.modulos.find((m) => m.id === i.moduloId)!;
      return {
        moduloId: i.moduloId, moduloCode: modulo.code, moduloNome: modulo.nome, precoId: i.precoId, amountCents: this.s.precos.find((p) => p.id === i.precoId)!.amountCents,
        stripeItemId: i.stripeItemId, stripePriceId: i.stripePriceId, quantity: i.quantity, pendingRemovalAt: i.pendingRemovalAt,
      };
    });
    return {
      id: r.id, stripeSubscriptionId: r.stripeSubscriptionId, status: r.status, collectionMethod: r.collectionMethod, currentPeriodStart: r.currentPeriodStart,
      currentPeriodEnd: r.currentPeriodEnd, trialEnd: r.trialEnd, cancelAtPeriodEnd: r.cancelAtPeriodEnd, canceledAt: r.canceledAt, stripeUpdatedAt: r.stripeUpdatedAt, itens,
    };
  }

  async atual(contaId: number) {
    const subs = this.s.subs.filter((x) => x.contaId === contaId).sort((a, b) => b.id - a.id);
    const r = subs.find((x) => statusVigente(x.status)) ?? subs[0];
    return r ? this.detalhe(r) : null;
  }

  async aplicar(contaId: number, snap: AssinaturaStripe, itens: readonly ItemResolvido[], at: Date) {
    const existente = this.s.subs.find((x) => x.stripeSubscriptionId === snap.id);
    if (existente && existente.contaId !== contaId) throw new Error("assinatura pertence a outra conta");
    if (existente?.stripeUpdatedAt && at.getTime() < existente.stripeUpdatedAt.getTime()) return false;
    const base = {
      status: snap.status, collectionMethod: snap.collectionMethod, currentPeriodStart: snap.currentPeriodStart, currentPeriodEnd: snap.currentPeriodEnd, trialEnd: snap.trialEnd,
      cancelAtPeriodEnd: snap.cancelAtPeriodEnd, canceledAt: snap.canceledAt, stripeUpdatedAt: at,
    };
    const pendencias = new Map((existente?.itens ?? []).map((i) => [i.moduloId, i.pendingRemovalAt]));
    const novosItens = itens.map((i) => ({ ...i, pendingRemovalAt: pendencias.get(i.moduloId) ?? null }));
    if (existente) Object.assign(existente, base, { itens: novosItens });
    else this.s.subs.push({ id: this.s.nextId(), contaId, stripeSubscriptionId: snap.id, ...base, itens: novosItens });
    return true;
  }

  async definirRemocoesPendentes(assinaturaId: number, moduloIds: readonly number[], at: Date | null) {
    const r = this.s.subs.find((x) => x.id === assinaturaId)!;
    r.itens = r.itens.map((i) => ({ ...i, pendingRemovalAt: at && moduloIds.includes(i.moduloId) ? at : null }));
  }

  async idPorStripeId(id: string) {
    return this.s.subs.find((x) => x.stripeSubscriptionId === id)?.id ?? null;
  }

  async porStripeId(id: string) {
    const r = this.s.subs.find((x) => x.stripeSubscriptionId === id);
    return r ? this.detalhe(r) : null;
  }
}

class FakeFaturas implements FaturaRepository {
  constructor(private readonly s: FakeStore) {}

  async aplicar(contaId: number, assinaturaId: number | null, snap: FaturaStripe, at: Date) {
    const existente = this.s.invoices.find((x) => x.record.stripeInvoiceId === snap.id);
    if (existente && existente.contaId !== contaId) throw new Error("fatura pertence a outra conta");
    if (existente?.stripeUpdatedAt && at.getTime() < existente.stripeUpdatedAt.getTime()) return false;
    if (snap.currency !== "brl") throw new Error("moeda inválida (CHECK billing_invoices_currency_check)");
    const record: FaturaRecord = {
      stripeInvoiceId: snap.id, status: snap.status, amountDueCents: snap.amountDueCents, amountPaidCents: snap.amountPaidCents, currency: snap.currency, dueDate: snap.dueDate,
      paidAt: snap.paidAt, periodStart: snap.periodStart, periodEnd: snap.periodEnd, hostedInvoiceUrl: snap.hostedInvoiceUrl,
    };
    if (existente) Object.assign(existente, { assinaturaId, stripeUpdatedAt: at, record });
    else this.s.invoices.push({ contaId, assinaturaId, stripeUpdatedAt: at, record });
    return true;
  }

  async listar(contaId: number, limite: number) {
    return this.s.invoices.filter((f) => f.contaId === contaId && f.record.status !== "draft").map((f) => f.record).reverse().slice(0, limite);
  }

  async abertas(contaId: number) {
    return this.s.invoices.filter((f) => f.contaId === contaId && f.record.status === "open").map((f) => f.record);
  }

  async porStripeId(id: string) {
    return this.s.invoices.find((f) => f.record.stripeInvoiceId === id)?.record ?? null;
  }
}

class FakeEventos implements StripeEventoRepository {
  constructor(private readonly s: FakeStore) {}

  async registrar(evento: EventoStripe, status: "RECEIVED" | "IGNORED", motivo?: string): Promise<EventoRegistrado> {
    const existente = this.s.eventos.get(evento.id);
    if (existente) return { criado: false, status: existente.status };
    this.s.eventos.set(evento.id, { evento, payload: eventoParaJson(evento), status, attempts: 0, lastError: motivo ?? null });
    return { criado: true, status };
  }

  async iniciarTentativa(id: string) {
    this.s.eventos.get(id)!.attempts++;
  }

  async marcar(id: string, status: "PROCESSED" | "FAILED" | "IGNORED", erro: string | null) {
    Object.assign(this.s.eventos.get(id)!, { status, lastError: erro });
  }

  async listarFalhos(limite: number): Promise<EventoFalho[]> {
    return [...this.s.eventos.entries()].filter(([, e]) => e.status === "FAILED").slice(0, limite).map(([stripeEventId, e]) => ({ stripeEventId, payload: e.payload }));
  }
}

export class FakeUnitOfWork implements UnitOfWork {
  constructor(readonly store: FakeStore) {}

  get repos(): Repos {
    return {
      catalogo: new FakeCatalogo(this.store), regua: new FakeRegua(this.store), auditoria: { record: async (e) => void this.store.audit.push(e) },
      contas: new FakeContas(this.store), fatos: new FakeFatos(this.store), historico: { record: async (e) => void this.store.historico.push(e) },
      assinaturas: new FakeAssinaturas(this.store), faturas: new FakeFaturas(this.store), eventos: new FakeEventos(this.store),
    };
  }

  /** Transação de mentira com rollback: se `fn` lança, o estado volta ao de antes (como o banco faria). */
  async run<T>(fn: (repos: Repos) => Promise<T>): Promise<T> {
    const snapshot = {
      modulos: [...this.store.modulos], precos: [...this.store.precos], regua: this.store.regua, audit: [...this.store.audit],
      contas: [...this.store.contas], historico: [...this.store.historico], overrides: new Map(this.store.overrides),
      subs: this.store.subs.map((x) => ({ ...x, itens: [...x.itens] })), invoices: this.store.invoices.map((x) => ({ ...x })),
    };
    try {
      return await fn(this.repos);
    } catch (e) {
      Object.assign(this.store, snapshot);
      throw e;
    }
  }
}

export const testRegistro: PermissionRegistryPort = { list: () => TEST_REGISTRO };

/** Relógio de teste mutável. */
export class TestClock {
  constructor(public current: Date = NOW) {}
  now() {
    return this.current;
  }
}

export function createCobrancaHarness(opts: { gateway?: PaymentGateway | null; publicBaseUrl?: string | null } = {}) {
  const store = new FakeStore();
  const uow = new FakeUnitOfWork(store);
  const clock = new TestClock();
  return {
    store, uow, clock,
    cobranca: buildCobranca({ uow, registro: testRegistro, clock, timeZone: "America/Sao_Paulo", gateway: opts.gateway ?? null, publicBaseUrl: opts.publicBaseUrl ?? null }),
  };
}

export type CobrancaHarness = ReturnType<typeof createCobrancaHarness>;
