/**
 * Chave do telefone para conversa/bloqueio/envio: HMAC-SHA256(HEMOVIDA_CONTATO_HMAC_KEY, chaveCanonicaWhatsapp(telefone)).
 *  - A forma canônica (55 + DDD + últimos 8 dígitos) casa o número com e sem o nono dígito; o HMAC impede que a tabela de bloqueio
 *    (global, guardada indefinidamente) seja revertida para o telefone por força bruta (o espaço de celulares BR é pequeno).
 *  - Chave DEDICADA: não reusa CAPTACAO_PEPPER (vazamento/rotação de um não compromete o outro).
 *  - Rotação: chaves NOVAS usam sempre a atual; a BUSCA também tenta HEMOVIDA_CONTATO_HMAC_KEY_ANTERIOR (opcional). `versao` é a do
 *    algoritmo de canonização (CHAVE_WHATSAPP_VERSAO), gravada em chave_versao.
 * O env é lido a cada chamada (rotação sem restart). Sem a chave => ContatoHmacNaoConfiguradoError (o webhook responde 503).
 */
import { createHmac } from "node:crypto";
import { ContatoHmacNaoConfiguradoError, type ChaveTelefone, type TelefoneChaveHasher } from "../../application/convocacaoConversaPorts.ts";
import { CHAVE_WHATSAPP_VERSAO, chaveCanonicaWhatsapp } from "../../domain/telefone.ts";

const hmac = (key: string, valor: string) => createHmac("sha256", key).update(valor, "utf8").digest("hex");

export function createTelefoneChaveHmac(env: NodeJS.ProcessEnv = process.env): TelefoneChaveHasher {
  const atual = (): string => {
    const key = env.HEMOVIDA_CONTATO_HMAC_KEY?.trim();
    if (!key) throw new ContatoHmacNaoConfiguradoError();
    return key;
  };

  return {
    configurado() {
      return !!env.HEMOVIDA_CONTATO_HMAC_KEY?.trim();
    },

    calcularChave(telefoneDigitos): ChaveTelefone | null {
      const key = atual();
      const canonica = chaveCanonicaWhatsapp(telefoneDigitos);
      return canonica ? { chave: hmac(key, canonica), versao: CHAVE_WHATSAPP_VERSAO } : null;
    },

    chavesBusca(telefoneDigitos) {
      const key = atual();
      const canonica = chaveCanonicaWhatsapp(telefoneDigitos);
      if (!canonica) return [];
      const anterior = env.HEMOVIDA_CONTATO_HMAC_KEY_ANTERIOR?.trim();
      const chaves = [hmac(key, canonica)];
      if (anterior && anterior !== key) chaves.push(hmac(anterior, canonica));
      return chaves;
    },
  };
}

export const telefoneChaveHmac: TelefoneChaveHasher = createTelefoneChaveHmac();
