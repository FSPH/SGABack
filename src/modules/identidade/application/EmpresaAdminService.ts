import { AUTH_AUDIT } from "../domain/auditEvents.ts";
import { identidadeError } from "../domain/errors.ts";
import { passwordProblem } from "../domain/passwordPolicy.ts";
import { assertValidCeiling } from "../domain/privilegeCeiling.ts";
import { parseCnpj, parseEmail, parseSlug } from "../domain/valueObjects.ts";
import { empresaDto, usuarioDto, type EmpresaDto, type UsuarioDto } from "./dto.ts";
import { diff } from "./adminSupport.ts";
import type { AuthCacheInvalidator, Clock, PasswordHasher, PermissionCatalogPort, UnitOfWork } from "./ports.ts";

export interface CriarEmpresaInput {
  nome: string;
  slug: string;
  cnpj?: string | null;
  permissoesTeto: string[];
  admin: { nome: string; email: string; senhaInicial: string };
}

export interface AtualizarEmpresaInput {
  nome?: string;
  cnpj?: string | null;
  isActive?: boolean;
}

function validarNome(nome: unknown): string {
  const limpo = typeof nome === "string" ? nome.trim() : "";
  if (limpo.length < 2 || limpo.length > 120) throw identidadeError.validation("Nome da empresa inválido");
  return limpo;
}

/** Gestão de empresas operadoras: SÓ o super-admin (a rota exige plataforma.empresas.gerir). Cria empresa + primeiro admin + teto. */
export class EmpresaAdminService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly hasher: PasswordHasher,
    private readonly catalog: PermissionCatalogPort,
    private readonly cache: AuthCacheInvalidator,
    private readonly clock: Clock,
    /** Avisa que a empresa foi criada (depois do commit; nunca lança). A composição liga ao hook da platform; os testes não precisam. */
    private readonly onEmpresaCriada: (empresaId: number) => Promise<void> = async () => {},
  ) {}

  async listar(): Promise<EmpresaDto[]> {
    return (await this.uow.repos.empresas.list()).map(empresaDto);
  }

  async obter(id: number): Promise<EmpresaDto> {
    const empresa = await this.uow.repos.empresas.findById(id);
    if (!empresa) throw identidadeError.notFound("Empresa não encontrada");
    return empresaDto(empresa);
  }

  async criar(actorUserId: number | null, input: CriarEmpresaInput): Promise<{ empresa: EmpresaDto; admin: UsuarioDto }> {
    const nome = validarNome(input.nome);
    const slug = parseSlug(input.slug);
    const cnpj = parseCnpj(input.cnpj);
    const adminNome = validarNome(input.admin.nome);
    const adminEmail = parseEmail(input.admin.email);
    const fraca = passwordProblem(input.admin.senhaInicial);
    if (fraca) throw identidadeError.invalid("WEAK_PASSWORD", fraca);
    const teto = assertValidCeiling(input.permissoesTeto, this.catalog.list());
    const passwordHash = await this.hasher.hash(input.admin.senhaInicial);

    const criada = await this.uow.run(async (repos) => {
      const empresa = await repos.empresas.create({ nome, slug, cnpj, permissoesTeto: teto });
      const admin = await repos.usuarios.create({
        empresaId: empresa.id, nome: adminNome, email: adminEmail, passwordHash, isEmpresaAdmin: true, mustChangePassword: true,
      });
      await repos.auditoria.record({
        empresaId: empresa.id, event: AUTH_AUDIT.EMPRESA_CREATED, actorUserId, targetUserId: admin.id, details: { slug, teto },
      });
      return { empresa: empresaDto(empresa), admin: usuarioDto(admin, this.clock.now()) };
    });
    await this.onEmpresaCriada(criada.empresa.id);
    return criada;
  }

  async atualizar(actorUserId: number | null, id: number, input: AtualizarEmpresaInput): Promise<EmpresaDto> {
    const nome = input.nome === undefined ? undefined : validarNome(input.nome);
    const cnpj = input.cnpj === undefined ? undefined : parseCnpj(input.cnpj);
    const empresa = await this.uow.run(async (repos) => {
      const atual = await repos.empresas.findById(id);
      if (!atual) throw identidadeError.notFound("Empresa não encontrada");
      const atualizada = await repos.empresas.update(id, { nome, cnpj, isActive: input.isActive });
      if (!atualizada) throw identidadeError.notFound("Empresa não encontrada");
      if (input.isActive === false && atual.isActive) {
        await repos.sessoes.revokeAllForEmpresa(id, this.clock.now());
        await repos.usuarios.bumpVersionByEmpresa(id);
      }
      await repos.auditoria.record({
        empresaId: id, event: AUTH_AUDIT.EMPRESA_UPDATED, actorUserId, details: { nome: nome !== undefined, cnpj: input.cnpj !== undefined, isActive: input.isActive },
      });
      return atualizada;
    });
    this.cache.invalidateAll();
    return empresaDto(empresa);
  }

  /** Define o teto de permissões da empresa; os tokens em circulação perdem a validade (ver) e passam a refletir o novo teto. */
  async definirTeto(actorUserId: number | null, id: number, permissoes: string[]): Promise<EmpresaDto> {
    const teto = assertValidCeiling(permissoes, this.catalog.list());
    const empresa = await this.uow.run(async (repos) => {
      const atual = await repos.empresas.findById(id);
      if (!atual) throw identidadeError.notFound("Empresa não encontrada");
      const atualizada = await repos.empresas.update(id, { permissoesTeto: teto });
      if (!atualizada) throw identidadeError.notFound("Empresa não encontrada");
      await repos.usuarios.bumpVersionByEmpresa(id);
      await repos.auditoria.record({ empresaId: id, event: AUTH_AUDIT.EMPRESA_CEILING_CHANGED, actorUserId, details: diff(teto, atual.permissoesTeto) });
      return atualizada;
    });
    this.cache.invalidateAll();
    return empresaDto(empresa);
  }
}
