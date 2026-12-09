/**
 * Fakes em memória da cobrança (portas de application/ports.ts) para os testes de serviço e de rota. Só testes importam.
 * Reproduzem as garantias do banco que a aplicação usa: code único (conflito), uma versão de preço corrente por módulo.
 */
import { buildCobranca } from "../modules/cobranca/compose.ts";
import type {
  AuditEntry, CatalogoRepository, ModuloComPreco, ModuloPatch, ModuloRecord, NovoModulo, NovoPreco, PermissionRegistryPort, PrecoRecord, ReguaRepository, Repos, UnitOfWork,
} from "../modules/cobranca/application/ports.ts";
import { cobrancaError } from "../modules/cobranca/domain/errors.ts";
import type { PermissaoRegistrada } from "../modules/cobranca/domain/modulo.ts";
import { REGUA_PADRAO, type Regua } from "../modules/cobranca/domain/regua.ts";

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
}

export class FakeUnitOfWork implements UnitOfWork {
  constructor(readonly store: FakeStore) {}

  get repos(): Repos {
    return { catalogo: new FakeCatalogo(this.store), regua: new FakeRegua(this.store), auditoria: { record: async (e) => void this.store.audit.push(e) } };
  }

  /** Transação de mentira com rollback: se `fn` lança, o estado volta ao de antes (como o banco faria). */
  async run<T>(fn: (repos: Repos) => Promise<T>): Promise<T> {
    const snapshot = { modulos: [...this.store.modulos], precos: [...this.store.precos], regua: this.store.regua, audit: [...this.store.audit] };
    try {
      return await fn(this.repos);
    } catch (e) {
      Object.assign(this.store, snapshot);
      throw e;
    }
  }
}

export const testRegistro: PermissionRegistryPort = { list: () => TEST_REGISTRO };

export function createCobrancaHarness() {
  const store = new FakeStore();
  const uow = new FakeUnitOfWork(store);
  return { store, uow, cobranca: buildCobranca({ uow, registro: testRegistro }) };
}

export type CobrancaHarness = ReturnType<typeof createCobrancaHarness>;
