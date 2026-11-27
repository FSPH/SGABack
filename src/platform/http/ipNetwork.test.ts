import { describe, it, expect } from "vitest";
import { networkKey } from "./ipNetwork.ts";

describe("networkKey (IPv4 /32, IPv6 /64)", () => {
  it("IPv4 inteiro, aparado", () => {
    expect(networkKey(" 203.0.113.7 ")).toBe("203.0.113.7");
  });

  it("IPv6 agrupado pelo /64 em forma canônica (zeros à esquerda, ::, maiúsculas)", () => {
    const key = "2001:db8:1:2::/64";
    expect(networkKey("2001:db8:1:2::1")).toBe(key);
    expect(networkKey("2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd")).toBe(key);
    expect(networkKey("2001:db8:1:2:0:0:0:ffff")).toBe(key);
    expect(networkKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(networkKey("::1")).toBe("0:0:0:0::/64");
    expect(networkKey("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(networkKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("IPv4 mapeado em IPv6 vira o IPv4 (mesma cota de quem chega por IPv4)", () => {
    expect(networkKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(networkKey("::ffff:cb00:7107")).toBe("203.0.113.7");
  });

  it("IPv6 com sufixo IPv4 embutido (não mapeado) é tratado como IPv6", () => {
    expect(networkKey("64:ff9b::203.0.113.7")).toBe("64:ff9b:0:0::/64");
  });

  it("vazio => null; não-IP volta como veio (minúsculas), sem agrupar", () => {
    expect(networkKey(null)).toBeNull();
    expect(networkKey(undefined)).toBeNull();
    expect(networkKey("  ")).toBeNull();
    expect(networkKey("Unknown")).toBe("unknown");
  });
});
