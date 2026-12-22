/**
 * Leitura dos doadores (tela e convocação) a partir do ESPELHO no Postgres: nunca consulta o legado no request.
 * Aplica os ajustes de telefone e os contatos DA EMPRESA e deriva situação/dias para retorno/idade com "hoje" no fuso do hemocentro.
 */
import type { HemovidaDoadorDto } from "../domain/hemovida.ts";
import { normalizarTelefone } from "../domain/telefone.ts";
import { calcularIdade, diasParaRetorno, faixaDiasSituacao, situacaoRetorno, type RegistroEspelho } from "../domain/hemovidaDoador.ts";
import { addDays, toLocal } from "./captacaoSlots.ts";
import { CaptacaoError, notFound } from "./captacaoErrors.ts";
import type { ConsultaBloqueioContato, TelefoneChaveHasher } from "./convocacaoConversaPorts.ts";
import { filtrarDoadores, type FiltrosDoadores } from "./hemovidaDoadoresConsulta.ts";
import type { AjustesReader, Clock, EspelhoReader, FiltroEspelho } from "./hemovidaDoadoresPorts.ts";
import type { WhatsAppTransport } from "../../../platform/whatsapp/whatsapp.ts";

/** Fuso do hemocentro (o "hoje" da situação de retorno; o SQL legado usava GETDATE() do servidor local). */
export const HEMOVIDA_TIMEZONE = "America/Maceio";

export type ListarDoadoresDeps = {
  espelho: EspelhoReader;
  ajustes: AjustesReader;
  clock: Clock;
  timeZone: string;
  /** DDD padrão para normalizar o telefone AJUSTADO pela empresa (o do legado já vem normalizado no espelho). */
  dddPadrao: () => string;
};

/** Pré-filtro do banco equivalente (superconjunto) aos filtros da tela. */
function preFiltro(f: FiltrosDoadores, hojeKey: string, ajustados: Iterable<string>): FiltroEspelho {
  const out: FiltroEspelho = {};
  if (f.tipos && f.tipos.length > 0) out.tipos = f.tipos;
  if (f.registros) out.registros = f.registros;
  if (f.situacao) {
    const faixa = faixaDiasSituacao(f.situacao);
    if (faixa.ate != null) out.proximaAte = addDays(hojeKey, faixa.ate);
    if (faixa.apos != null) out.proximaApos = addDays(hojeKey, faixa.apos);
    out.semProxima = faixa.semData;
  }
  if (f.search || f.ddd) {
    if (f.search) out.busca = f.search;
    if (f.ddd) out.ddd = f.ddd;
    // Telefone ajustado pela empresa muda texto/DDD: esses registros entram e o filtro exato decide.
    out.sempreIncluir = [...ajustados];
  }
  return out;
}

/** Telefone efetivo do doador NA EMPRESA: o ajuste manual dela (normalizado com o DDD padrão) ou o do espelho. */
function telefoneEfetivo(r: RegistroEspelho, ajuste: string | undefined, dddPadrao: string) {
  return ajuste
    ? { ...normalizarTelefone(ajuste, dddPadrao), status: "manual" as const, motivo: "número corrigido manualmente" }
    : { numero: r.telefoneNumero, formatado: r.telefoneFormatado, status: r.telefoneStatus, motivo: r.telefoneMotivo, whatsapp: r.whatsapp };
}

function montarDto(
  r: RegistroEspelho,
  ajuste: string | undefined,
  contato: { contatadoEm: Date } | undefined,
  hojeKey: string,
  dddPadrao: string,
): HemovidaDoadorDto {
  const tel = telefoneEfetivo(r, ajuste, dddPadrao);
  return {
    registro: r.registro,
    nome: r.nome,
    // Minimização (LGPD): o documento não é espelhado; o campo fica vazio por compatibilidade do contrato.
    documento: "",
    idade: calcularIdade(r.dtNasc, hojeKey),
    tipoSanguineo: r.tipoSanguineo,
    doacoes: r.doacoes,
    doacoes365: r.doacoes365,
    ultimaDoacao: r.ultimaDoacao,
    proximaDoacao: r.proximaDoacao,
    diasParaRetorno: diasParaRetorno(r.proximaDoacao, hojeKey),
    situacao: situacaoRetorno(r.proximaDoacao, hojeKey),
    telefoneOriginal: r.telefoneOriginal,
    telefoneNumero: tel.numero,
    telefoneFormatado: tel.formatado,
    telefoneStatus: tel.status,
    telefoneMotivo: tel.motivo,
    whatsapp: tel.whatsapp,
    contatado: !!contato,
    contatadoEm: contato ? contato.contatadoEm.toISOString() : null,
  };
}

/** Doadores da empresa (todos, ou já filtrados com exatidão quando `filtros` vem). */
export function createListarDoadores(deps: ListarDoadoresDeps) {
  return async function listarDoadores(empresaId: number, filtros?: FiltrosDoadores): Promise<HemovidaDoadorDto[]> {
    const hojeKey = toLocal(deps.clock.now(), deps.timeZone).date;
    const [ajustes, contatos] = await Promise.all([deps.ajustes.ajustesTelefone(empresaId), deps.ajustes.contatos(empresaId)]);
    const registros = await deps.espelho.listar(filtros ? preFiltro(filtros, hojeKey, ajustes.keys()) : undefined);
    const ddd = deps.dddPadrao();
    const dtos = registros.map((r) => montarDto(r, ajustes.get(r.registro), contatos.get(r.registro), hojeKey, ddd));
    return filtros ? filtrarDoadores(dtos, filtros) : dtos;
  };
}

export type ListarDoadores = ReturnType<typeof createListarDoadores>;

/** Dados do doador para pré-preencher o agendamento (link da convocação): só nome, telefone e nascimento (o espelho não tem CPF/e-mail). */
export type DadosDoadorPrefill = { nome: string; telefone: string; dataNascimento: string | null };

/**
 * Leitura de UM doador do espelho para o prefill, com o telefone já ajustado pela empresa (a mesma regra do telefone de listarDoadores:
 * `telefoneEfetivo`). null = o doador saiu do espelho.
 */
export function createLerDadosPrefill(deps: Pick<ListarDoadoresDeps, "espelho" | "ajustes" | "dddPadrao">) {
  return async function lerDadosPrefill(empresaId: number, registro: string): Promise<DadosDoadorPrefill | null> {
    const [[r], ajustes] = await Promise.all([deps.espelho.listar({ registros: [registro] }), deps.ajustes.ajustesTelefone(empresaId)]);
    if (!r || r.registro !== registro) return null;
    return { nome: r.nome, telefone: telefoneEfetivo(r, ajustes.get(registro), deps.dddPadrao()).numero, dataNascimento: r.dtNasc };
  };
}

export type LerDadosPrefill = ReturnType<typeof createLerDadosPrefill>;

export type EnviarConviteDeps = {
  prefill: LerDadosPrefill;
  /** `null` = envio desabilitado (sem EVOLUTION_API_URL configurada). */
  transport: () => WhatsAppTransport | null;
  hasher: TelefoneChaveHasher;
  bloqueios: ConsultaBloqueioContato;
  marcarContatado: (registro: string, empresaId: number) => Promise<void>;
};

/**
 * Envia o convite de doação (texto já pronto, montado na tela a partir do template da empresa) pelo WhatsApp da Evolution, em vez do
 * antigo link `wa.me` manual. Telefone sempre o do ESPELHO (nunca o que o cliente mandar); respeita o bloqueio global de contato
 * (quem pediu para parar na convocação não recebe nenhum outro envio); marca "contatado" só depois do envio confirmado.
 */
export function createEnviarConvite(deps: EnviarConviteDeps) {
  return async function enviarConvite(empresaId: number, registro: string, mensagem: string): Promise<void> {
    const transport = deps.transport();
    if (!transport) throw new CaptacaoError(503, "WHATSAPP_DISABLED", "Envio por WhatsApp não configurado");
    const dados = await deps.prefill(empresaId, registro);
    if (!dados) throw notFound("Doador não encontrado");
    if (!dados.telefone) throw new CaptacaoError(422, "SEM_WHATSAPP", "Doador sem WhatsApp válido");
    const chaves = deps.hasher.configurado() ? deps.hasher.chavesBusca(dados.telefone) : [];
    if (chaves.length > 0) {
      const bloqueadas = await deps.bloqueios.bloqueadas(chaves);
      if (chaves.some((k) => bloqueadas.has(k))) {
        throw new CaptacaoError(409, "CONTATO_BLOQUEADO", "O doador pediu para não ser mais contatado por WhatsApp");
      }
    }
    await transport.send({ to: dados.telefone, text: mensagem });
    await deps.marcarContatado(registro, empresaId);
  };
}

export type EnviarConvite = ReturnType<typeof createEnviarConvite>;
