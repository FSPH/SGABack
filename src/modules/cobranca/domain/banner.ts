/** Aviso exibido à empresa na tela de assinatura (puro). `codigo` é estável (o front pode traduzir/estilizar); `mensagem` é o texto padrão em pt-BR. */
import { diasDeCalendario } from "./fusoHorario.ts";
import type { EstadoAcesso } from "./estadoAcesso.ts";

export type BannerNivel = "info" | "aviso" | "erro";

export interface Banner {
  readonly codigo: "TRIAL" | "AVISO" | "RESTRITA" | "SUSPENSA" | "CORTADA" | "CANCELAMENTO_AGENDADO";
  readonly nivel: BannerNivel;
  readonly mensagem: string;
}

export interface FatosDoBanner {
  readonly estado: EstadoAcesso;
  readonly trialEndsAt: Date | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly currentPeriodEnd: Date | null;
  readonly now: Date;
  readonly timeZone: string;
}

const dataBr = (d: Date, timeZone: string) => new Intl.DateTimeFormat("pt-BR", { timeZone, day: "2-digit", month: "2-digit", year: "numeric" }).format(d);

export function bannerDe(f: FatosDoBanner): Banner | null {
  switch (f.estado) {
    case "AVISO": return { codigo: "AVISO", nivel: "aviso", mensagem: "Há uma fatura em atraso. Regularize para evitar restrições de acesso." };
    case "RESTRITA": return { codigo: "RESTRITA", nivel: "erro", mensagem: "Fatura em atraso: o acesso está restrito (somente leitura nas áreas administrativas). Regularize o pagamento." };
    case "SUSPENSA": return { codigo: "SUSPENSA", nivel: "erro", mensagem: "Conta suspensa por falta de pagamento. Regularize para reativar o acesso; seus dados foram mantidos." };
    case "CORTADA": return { codigo: "CORTADA", nivel: "erro", mensagem: "Conta cortada por falta de pagamento. Regularize para reativar o acesso; seus dados foram mantidos." };
    case "TRIAL": {
      if (!f.trialEndsAt) return null;
      const dias = diasDeCalendario(f.now, f.trialEndsAt, f.timeZone);
      return { codigo: "TRIAL", nivel: "info", mensagem: `Período de teste até ${dataBr(f.trialEndsAt, f.timeZone)}${dias >= 0 ? ` (${dias} dia${dias === 1 ? "" : "s"} restante${dias === 1 ? "" : "s"})` : ""}.` };
    }
    case "ATIVA":
      return f.cancelAtPeriodEnd && f.currentPeriodEnd
        ? { codigo: "CANCELAMENTO_AGENDADO", nivel: "aviso", mensagem: `A assinatura será cancelada em ${dataBr(f.currentPeriodEnd, f.timeZone)}.` }
        : null;
    default: return null;
  }
}
