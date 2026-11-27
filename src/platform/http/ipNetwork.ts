import { isIPv4, isIPv6 } from "net";

/**
 * Chave de rede do cliente para rate limit e ipHash: IPv4 inteiro (/32) e IPv6 agrupado por /64.
 * Um único assinante IPv6 costuma receber um /64 inteiro (2^64 endereços): limitar por endereço
 * deixaria qualquer pessoa trocar de IP a cada pedido. IPv4 mapeado em IPv6 (::ffff:a.b.c.d) vira o IPv4.
 * Entrada que não é IP (ex.: lixo em x-forwarded-for) volta aparada e em minúsculas, sem agrupar.
 */
export function networkKey(ip: string | null | undefined): string | null {
  const raw = ip?.trim().toLowerCase();
  if (!raw) return null;
  // Zona de escopo (fe80::1%eth0) não faz parte do endereço.
  const value = raw.replace(/%.*$/, "");
  if (isIPv4(value)) return value;
  if (!isIPv6(value)) return raw;

  const groups = expandIPv6(value);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/** IPv6 válido -> 8 grupos de 16 bits (sufixo IPv4 embutido convertido). */
function expandIPv6(value: string): number[] {
  let addr = value;
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr);
  if (v4) {
    const [a, b, c, d] = v4[1].split(".").map(Number);
    addr = `${addr.slice(0, -v4[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const hasGap = addr.includes("::");
  const [head, tail] = hasGap ? addr.split("::") : [addr, ""];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = hasGap ? Array<string>(8 - left.length - right.length).fill("0") : [];
  return [...left, ...fill, ...right].map((g) => parseInt(g, 16) || 0);
}
