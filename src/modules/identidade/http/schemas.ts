import { z } from "zod";

const permKey = z.string().min(3).max(80);
const nome = z.string().trim().min(2).max(120);
const email = z.string().trim().max(254);
const senha = z.string().min(1).max(128);

/** `empresa`/`slug` são LEGADOS e opcionais: o login unificado reconhece a empresa pelo e-mail; se vierem, só restringem (têm de bater). */
export const loginBody = z.object({ empresa: z.string().trim().max(60).optional(), slug: z.string().trim().max(60).optional(), email, senha });
export const platformLoginBody = z.object({ email, senha });
export const trocarSenhaBody = z.object({ senhaAtual: senha, novaSenha: senha });

const roleIds = z.array(z.number().int().positive()).max(100);
const permList = z.array(permKey).max(500);

export const usuarioCreateBody = z.object({
  nome, email, senhaInicial: senha,
  isEmpresaAdmin: z.boolean().optional(),
  roleIds: roleIds.optional(), grants: permList.optional(), denies: permList.optional(),
});

export const usuarioUpdateBody = z.object({
  nome: nome.optional(), email: email.optional(),
  isEmpresaAdmin: z.boolean().optional(),
  roleIds: roleIds.optional(), grants: permList.optional(), denies: permList.optional(),
});

export const redefinirSenhaBody = z.object({ novaSenha: senha });

export const usuarioListQuery = z.object({ busca: z.string().trim().max(100).optional() });

export const roleCreateBody = z.object({ nome: z.string().trim().min(2).max(60), descricao: z.string().trim().max(300).nullish(), permissoes: permList });
export const roleUpdateBody = z.object({ nome: z.string().trim().min(2).max(60).optional(), descricao: z.string().trim().max(300).nullish(), permissoes: permList.optional() });
export const roleCloneBody = z.object({ nome: z.string().trim().min(2).max(60).optional() });

export const empresaCreateBody = z.object({
  nome, slug: z.string().trim().max(60), cnpj: z.string().trim().max(20).nullish(),
  permissoesTeto: permList,
  admin: z.object({ nome, email, senhaInicial: senha }),
});
export const empresaUpdateBody = z.object({ nome: nome.optional(), cnpj: z.string().trim().max(20).nullish(), isActive: z.boolean().optional() });
export const empresaTetoBody = z.object({ permissoes: permList });

export const auditoriaQuery = z.object({ event: z.string().trim().max(40).optional() });
