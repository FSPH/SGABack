/**
 * Fakes em memória da cobrança (portas de application/ports.ts) para os testes de serviço e de rota. Só testes importam.
 * Reproduzem as garantias do banco que a aplicação usa: code único (conflito), uma versão de preço corrente por módulo.
 */
import { buildCobranca } from "../modules/cobranca/compose.ts";
import type {
  AssinaturaRecord, AuditEntry, CatalogoRepository, CobrancaFatosRepository, ContaComEmpresa, ContaRecord, ContaRepository, FaturaAbertaRecord, FiltroContas, HistoricoEstadoEntry,
  ModuloComPreco, ModuloPatch, ModuloRecord, MudancaDeEstado, NovoModulo, NovoPreco, PermissionRegistryPort, PrecoRecord, ReguaRepository, Repos, UnitOfWork,
} from "../modules/cobranca/application/ports.ts";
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
  private seq = 0;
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
    const m: ModuloRecord = { id: this.s.nextId(), ...data, createdAt: NOW, updatedAt: NOW };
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
      motivo: data.motivo, createdBy: data.createdBy, createdAt: NOW,
    };
    this.s.precos.push(p);
    return p;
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
      nextReviewAt: null, factsVerifiedAt: null, entitlementsVersion: 0, createdAt: NOW,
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
}

class FakeFatos implements CobrancaFatosRepository {
  constructor(private readonly s: FakeStore) {}
  async faturasAbertas(contaId: number) {
    return this.s.faturas.filter((f) => f.contaId === contaId);
  }
  async assinaturaAtual(contaId: number) {
    return this.s.assinaturas.get(contaId) ?? null;
  }
}

export class FakeUnitOfWork implements UnitOfWork {
  constructor(readonly store: FakeStore) {}

  get repos(): Repos {
    return {
      catalogo: new FakeCatalogo(this.store), regua: new FakeRegua(this.store), auditoria: { record: async (e) => void this.store.audit.push(e) },
      contas: new FakeContas(this.store), fatos: new FakeFatos(this.store), historico: { record: async (e) => void this.store.historico.push(e) },
    };
  }

  /** Transação de mentira com rollback: se `fn` lança, o estado volta ao de antes (como o banco faria). */
  async run<T>(fn: (repos: Repos) => Promise<T>): Promise<T> {
    const snapshot = {
      modulos: [...this.store.modulos], precos: [...this.store.precos], regua: this.store.regua, audit: [...this.store.audit],
      contas: [...this.store.contas], historico: [...this.store.historico], overrides: new Map(this.store.overrides),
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

export function createCobrancaHarness() {
  const store = new FakeStore();
  const uow = new FakeUnitOfWork(store);
  const clock = new TestClock();
  return { store, uow, clock, cobranca: buildCobranca({ uow, registro: testRegistro, clock, timeZone: "America/Sao_Paulo" }) };
}

export type CobrancaHarness = ReturnType<typeof createCobrancaHarness>;
