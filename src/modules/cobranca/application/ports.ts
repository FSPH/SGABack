/** Portas da cobrança (a infra Prisma e os fakes de teste as implementam). Datas em Date; centavos como número inteiro. */
import type { CobrancaAuditAction } from "../domain/auditActions.ts";
import type { PermissaoRegistrada } from "../domain/modulo.ts";
import type { EstadoAcesso } from "../domain/estadoAcesso.ts";
import type { Regua, ReguaParcial } from "../domain/regua.ts";
import type { AssinaturaStripe, EventoStripe, FaturaStripe, StatusFatura } from "../domain/stripeModelos.ts";

export interface ModuloRecord {
  readonly id: number;
  readonly code: string;
  readonly nome: string;
  readonly descricao: string | null;
  /** Chaves do catálogo de permissões que o módulo libera. */
  readonly permissionModules: readonly string[];
  readonly ativo: boolean;
  readonly ordem: number;
  /** Espelho no Stripe; null = ainda não sincronizado (pendente). */
  readonly stripeProductId: string | null;
  /** Código curto da última falha de sincronização (nunca a mensagem do Stripe). */
  readonly stripeSyncError: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PrecoRecord {
  readonly id: number;
  readonly moduloId: number;
  readonly amountCents: number;
  readonly currency: "brl";
  readonly interval: "month";
  readonly isCurrent: boolean;
  readonly motivo: string | null;
  readonly createdBy: number | null;
  readonly stripePriceId: string | null;
  readonly stripeSyncError: string | null;
  readonly createdAt: Date;
}

export interface ModuloComPreco extends ModuloRecord {
  readonly precoAtual: PrecoRecord | null;
}

export interface NovoModulo {
  readonly code: string;
  readonly nome: string;
  readonly descricao: string | null;
  readonly permissionModules: readonly string[];
  readonly ativo: boolean;
  readonly ordem: number;
}

/** `code` é imutável (identifica o módulo em assinaturas e no Stripe). */
export type ModuloPatch = Partial<Omit<NovoModulo, "code">>;

export interface NovoPreco {
  readonly moduloId: number;
  readonly amountCents: number;
  readonly motivo: string;
  readonly createdBy: number | null;
}

export interface CatalogoRepository {
  /** Módulos (ordem, depois id) com o preço corrente. */
  list(): Promise<ModuloComPreco[]>;
  findById(id: number): Promise<ModuloComPreco | null>;
  /** code repetido => CobrancaError conflict MODULO_CODE_IN_USE. */
  create(data: NovoModulo): Promise<ModuloRecord>;
  update(id: number, patch: ModuloPatch): Promise<ModuloRecord | null>;
  /** Histórico de preços, do mais novo ao mais antigo. */
  listPrecos(moduloId: number): Promise<PrecoRecord[]>;
  /** Aposenta o preço corrente (is_current = false); a linha não é alterada em mais nada (imutável). */
  aposentarPrecoAtual(moduloId: number): Promise<void>;
  /** Insere a nova versão corrente; corrida (outra versão corrente) => CobrancaError conflict PRECO_CONCORRENTE. */
  criarPreco(data: NovoPreco): Promise<PrecoRecord>;
  /** Resultado da sincronização do Product no Stripe: id (sucesso) ou código do erro (falha => segue pendente). */
  definirStripeProduct(moduloId: number, r: { productId: string } | { erro: string }): Promise<void>;
  definirStripePrice(precoId: number, r: { priceId: string } | { erro: string }): Promise<void>;
  /** Preços (qualquer versão) pelos ids do Stripe: resolve os itens de uma assinatura para módulo + versão de preço. */
  findPrecosPorStripeIds(stripePriceIds: readonly string[]): Promise<PrecoDoStripe[]>;
}

export interface PrecoDoStripe {
  readonly precoId: number;
  readonly moduloId: number;
  readonly stripePriceId: string;
}

export interface ReguaRepository {
  getGlobal(): Promise<Regua | null>;
  saveGlobal(regua: Regua, updatedBy: number | null): Promise<void>;
  /** Override da empresa (campos null herdam do global); null = sem override. */
  getOverride(empresaId: number): Promise<ReguaParcial | null>;
  saveOverride(empresaId: number, override: ReguaParcial, updatedBy: number | null): Promise<void>;
  /** true se havia override. */
  deleteOverride(empresaId: number): Promise<boolean>;
}

export interface ContaRecord {
  readonly id: number;
  readonly empresaId: number;
  readonly exempt: boolean;
  readonly exemptReason: string | null;
  readonly trialEndsAt: Date | null;
  readonly accessState: EstadoAcesso;
  readonly accessStateSince: Date;
  readonly nextReviewAt: Date | null;
  readonly factsVerifiedAt: Date | null;
  readonly entitlementsVersion: number;
  readonly stripeCustomerId: string | null;
  readonly livemode: boolean;
  readonly createdAt: Date;
}

export interface ContaComEmpresa extends ContaRecord {
  readonly empresaNome: string;
  readonly empresaSlug: string;
  readonly empresaAtiva: boolean;
}

export interface FiltroContas {
  readonly estado?: EstadoAcesso;
  readonly isenta?: boolean;
  /** Trecho do nome ou do slug. */
  readonly busca?: string;
}

export interface MudancaDeEstado {
  readonly de: EstadoAcesso;
  readonly para: EstadoAcesso;
  readonly since: Date;
  readonly nextReviewAt: Date;
}

export interface ContaRepository {
  findByEmpresaId(empresaId: number): Promise<ContaRecord | null>;
  listar(filtro: FiltroContas): Promise<ContaComEmpresa[]>;
  obter(empresaId: number): Promise<ContaComEmpresa | null>;
  /** Idempotente: se já existe conta, devolve a existente. */
  criarSeNaoExiste(data: { empresaId: number; trialEndsAt: Date | null; accessState: EstadoAcesso; since: Date }): Promise<ContaRecord>;
  /** exempt true => ISENTA; false => volta a TRIAL (a reavaliação recalcula). Incrementa entitlements_version. */
  definirIsencao(contaId: number, data: { exempt: boolean; motivo: string | null; by: number | null }): Promise<ContaRecord>;
  definirTrial(contaId: number, trialEndsAt: Date | null): Promise<ContaRecord>;
  /** Grava o resultado da avaliação SE o estado ainda é `de` (otimista): false = outro processo mudou antes. Muda o estado => incrementa entitlements_version. */
  aplicarEstado(contaId: number, m: MudancaDeEstado): Promise<boolean>;
  /** Só reagenda a próxima revisão (estado igual). */
  reagendar(contaId: number, nextReviewAt: Date): Promise<void>;
  findByStripeCustomerId(customerId: string): Promise<ContaRecord | null>;
  /** Grava o customer SÓ se a conta ainda não tem um (corrida: quem perdeu recebe false e relê). */
  definirStripeCustomer(contaId: number, customerId: string, livemode: boolean): Promise<boolean>;
  /** Fato do Stripe conferido agora (reinicia o relógio de `stale_hours`). */
  marcarFatosVerificados(contaId: number, at: Date): Promise<void>;
  /** Lock transacional (advisory) da empresa: serializa webhook, reconciliação e alterações da mesma conta. Só vale dentro de `UnitOfWork.run`. */
  travarEmpresa(empresaId: number): Promise<void>;
}

export interface FaturaAbertaRecord {
  readonly dueDate: Date | null;
}

export interface AssinaturaRecord {
  readonly status: string;
  readonly currentPeriodEnd: Date | null;
  readonly canceledAt: Date | null;
  /** Chaves de permissão dos módulos contratados (itens da assinatura). */
  readonly chavesContratadas: readonly string[];
}

/** Item contratado (módulo + versão de preço) com o que a tela e o Stripe precisam. */
export interface ItemContratado {
  readonly moduloId: number;
  readonly moduloCode: string;
  readonly moduloNome: string;
  readonly precoId: number;
  readonly amountCents: number;
  readonly stripeItemId: string | null;
  readonly stripePriceId: string | null;
  readonly quantity: number;
  /** Módulo que sai no fim do período (continua contratado até lá). */
  readonly pendingRemovalAt: Date | null;
}

export interface AssinaturaDetalhe {
  readonly id: number;
  readonly stripeSubscriptionId: string | null;
  readonly status: string;
  readonly collectionMethod: string | null;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly trialEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly canceledAt: Date | null;
  readonly stripeUpdatedAt: Date | null;
  readonly itens: readonly ItemContratado[];
}

/** Item do Stripe já resolvido para módulo + versão de preço do catálogo. */
export interface ItemResolvido {
  readonly moduloId: number;
  readonly precoId: number;
  readonly stripeItemId: string;
  readonly stripePriceId: string;
  readonly quantity: number;
}

export interface AssinaturaRepository {
  /** A vigente (active|trialing|past_due), senão a mais recente. */
  atual(contaId: number): Promise<AssinaturaDetalhe | null>;
  /**
   * Upsert pelo id do Stripe com GUARDA MONOTÔNICA: se `at` é anterior ao `stripe_updated_at` gravado, descarta (false). Substitui os itens
   * (preserva `pending_removal_at` dos que continuam).
   */
  aplicar(contaId: number, snap: AssinaturaStripe, itens: readonly ItemResolvido[], at: Date): Promise<boolean>;
  /** Marca (at) os módulos que saem no fim do período e limpa a marca dos demais itens da assinatura. */
  definirRemocoesPendentes(assinaturaId: number, moduloIds: readonly number[], at: Date | null): Promise<void>;
  idPorStripeId(stripeSubscriptionId: string): Promise<number | null>;
  porStripeId(stripeSubscriptionId: string): Promise<AssinaturaDetalhe | null>;
}

export interface FaturaRecord {
  readonly stripeInvoiceId: string;
  readonly status: StatusFatura;
  readonly amountDueCents: number;
  readonly amountPaidCents: number;
  readonly currency: string;
  readonly dueDate: Date | null;
  readonly paidAt: Date | null;
  readonly periodStart: Date | null;
  readonly periodEnd: Date | null;
  readonly hostedInvoiceUrl: string | null;
}

export interface FaturaRepository {
  /** Upsert pelo id do Stripe com a mesma guarda monotônica. */
  aplicar(contaId: number, assinaturaId: number | null, snap: FaturaStripe, at: Date): Promise<boolean>;
  /** Mais recentes primeiro (por data de vencimento/criação). */
  listar(contaId: number, limite: number): Promise<FaturaRecord[]>;
  /** Faturas locais ainda em aberto (a reconciliação confere cada uma no Stripe). */
  abertas(contaId: number): Promise<FaturaRecord[]>;
  porStripeId(stripeInvoiceId: string): Promise<FaturaRecord | null>;
}

export type StatusEvento = "RECEIVED" | "PROCESSED" | "FAILED" | "IGNORED";

export interface EventoRegistrado {
  /** false = já existia (reentrega). */
  readonly criado: boolean;
  readonly status: StatusEvento;
}

export interface EventoFalho {
  readonly stripeEventId: string;
  readonly payload: unknown;
}

export interface StripeEventoRepository {
  /** INSERT; stripe_event_id UNIQUE: se já existe devolve o registro existente (criado = false). */
  registrar(evento: EventoStripe, status: "RECEIVED" | "IGNORED", motivo?: string): Promise<EventoRegistrado>;
  /** attempts + 1 (uma tentativa de processar). */
  iniciarTentativa(stripeEventId: string): Promise<void>;
  /** PROCESSED/IGNORED gravam processed_at; FAILED grava o código do erro (nunca mensagem com dados). */
  marcar(stripeEventId: string, status: "PROCESSED" | "FAILED" | "IGNORED", erro: string | null, at: Date): Promise<void>;
  listarFalhos(limite: number): Promise<EventoFalho[]>;
}

export interface CobrancaFatosRepository {
  /** Faturas com status open da conta. */
  faturasAbertas(contaId: number): Promise<FaturaAbertaRecord[]>;
  /** A assinatura mais relevante: a vigente (se houver), senão a mais recente. */
  assinaturaAtual(contaId: number): Promise<AssinaturaRecord | null>;
}

export interface HistoricoEstadoEntry {
  readonly contaId: number;
  readonly de: EstadoAcesso | null;
  readonly para: EstadoAcesso;
  readonly reason: string;
  readonly source: "sistema" | "stripe" | "super_admin";
  readonly actorUserId: number | null;
  readonly details: Record<string, unknown> | null;
}

export interface HistoricoRepository {
  record(entry: HistoricoEstadoEntry): Promise<void>;
}

export interface AuditEntry {
  /** null = ação global (catálogo, régua). */
  readonly empresaId: number | null;
  readonly actorUserId: number | null;
  readonly action: CobrancaAuditAction;
  readonly motivo: string | null;
  readonly details: Record<string, unknown> | null;
}

export interface AuditRepository {
  record(entry: AuditEntry): Promise<void>;
}

export interface PermissionRegistryPort {
  list(): readonly PermissaoRegistrada[];
}

export interface Repos {
  readonly catalogo: CatalogoRepository;
  readonly regua: ReguaRepository;
  readonly auditoria: AuditRepository;
  readonly contas: ContaRepository;
  readonly fatos: CobrancaFatosRepository;
  readonly historico: HistoricoRepository;
  readonly assinaturas: AssinaturaRepository;
  readonly faturas: FaturaRepository;
  readonly eventos: StripeEventoRepository;
}

/** `repos` fora de transação; `run` agrupa várias operações (escrita + auditoria) atomicamente. */
export interface UnitOfWork {
  readonly repos: Repos;
  run<T>(fn: (repos: Repos) => Promise<T>): Promise<T>;
}

export interface Clock {
  now(): Date;
}

// ── Provedor de pagamento (Adapter: o SDK do Stripe só existe em infra/StripeGateway.ts; os testes usam um fake) ──

export interface ClienteInput {
  readonly empresaId: number;
  readonly nome: string;
  readonly chaveIdempotencia: string;
}

export interface CheckoutInput {
  readonly customerId: string;
  readonly empresaId: number;
  readonly priceIds: readonly string[];
  /** Fim do trial local (só se futuro e aceito pelo Stripe: >= 48 h à frente). */
  readonly trialEnd: Date | null;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

export interface AssinaturaPorFaturaInput {
  readonly customerId: string;
  readonly empresaId: number;
  readonly priceIds: readonly string[];
  readonly trialEnd: Date | null;
  readonly diasParaVencer: number;
  readonly chaveIdempotencia: string;
}

export interface AlterarItensInput {
  readonly subscriptionId: string;
  /** Preços a existir AGORA (itens atuais + adições): as adições geram pró-rata calculado pelo Stripe. */
  readonly adicionar: readonly string[];
  /** Preços que devem constar a partir da próxima renovação (as remoções só valem então: sem estorno). */
  readonly noFimDoPeriodo: readonly string[];
  readonly chaveIdempotencia: string;
}

export interface PreviewLinha {
  readonly descricao: string | null;
  readonly amountCents: number;
  readonly proration: boolean;
}

/** Prévia calculada PELO STRIPE (a aplicação nunca calcula pró-rata). */
export interface PreviewStripe {
  readonly currency: string;
  readonly totalCents: number;
  readonly amountDueCents: number;
  readonly dataCobranca: Date | null;
  readonly linhas: readonly PreviewLinha[];
}

export interface PaymentGateway {
  /** Derivado do prefixo da chave (sk_live_ = true). Eventos de outro modo são descartados. */
  readonly livemode: boolean;
  /** Valida a assinatura do webhook (HMAC) ANTES de qualquer I/O e devolve o evento minimizado. Inválido => WebhookAssinaturaInvalidaError. */
  verificarEvento(corpoBruto: string, assinatura: string | undefined): EventoStripe;
  criarProduto(i: { codigo: string; nome: string; descricao: string | null; chaveIdempotencia: string }): Promise<string>;
  criarPreco(i: { productId: string; amountCents: number; chaveIdempotencia: string }): Promise<string>;
  criarCliente(i: ClienteInput): Promise<string>;
  /** Boleto/Pix por fatura exige e-mail de cobrança no cliente (o Stripe envia a fatura por e-mail). */
  definirEmailCliente(customerId: string, email: string): Promise<void>;
  criarCheckout(i: CheckoutInput): Promise<{ url: string }>;
  criarAssinaturaPorFatura(i: AssinaturaPorFaturaInput): Promise<{ assinatura: AssinaturaStripe; urlFatura: string | null }>;
  criarPortal(i: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  obterAssinatura(id: string): Promise<AssinaturaStripe | null>;
  listarAssinaturas(customerId: string): Promise<AssinaturaStripe[]>;
  obterFatura(id: string): Promise<FaturaStripe | null>;
  listarFaturas(customerId: string, limite: number): Promise<FaturaStripe[]>;
  alterarItens(i: AlterarItensInput): Promise<AssinaturaStripe>;
  preverAlteracao(i: { customerId: string; subscriptionId: string; adicionar: readonly string[] }): Promise<PreviewStripe>;
}
