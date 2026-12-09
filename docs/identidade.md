# Identidade (autenticação local, usuários, papéis e empresas)

Módulo `src/modules/identidade/` (fatia 3 do multi-tenant). Só importa `platform/`; Chamada e Captação não o importam
(`src/architecture.test.ts` e `eslint.config.js`). Camadas: `domain/` (puro) → `application/` (casos de uso + `ports.ts`) →
`infra/` (Prisma, argon2, jose) → `http/` (Hono + zod). Composição em `compose.ts`/`index.ts`.

## Modos de autenticação

`AUTH_MODE=barramento` (padrão) mantém o SSO legado e **nada muda**: as rotas abaixo respondem 404. Com `AUTH_MODE=local`:

- o boot **falha** sem `AUTH_JWT_SECRET` (>= 32 bytes) e sincroniza a tabela `permissions` com o catálogo registrado;
- o `LocalAuthProvider` é registrado na porta `AuthProvider` da platform;
- as rotas de negócio da Chamada/Captação ainda usam os guards legados (fatias 4-5): **não use `local` em produção antes delas**.

## Modelo de acesso

- **Não há papéis semente.** Só o super-admin (`users.is_super_admin`, sem empresa) pré-existe. Ele cria empresas, define o
  **teto** de permissões de cada uma e os **papéis** (qualquer combinação do catálogo dentro do teto) e o primeiro administrador.
- Permissões efetivas = `(papéis ∪ grants) − denies ∩ teto da empresa`. `escrever`/`gerir` implica `ler` (quando existe);
  `captacao.*.gerir` implica `captacao.atendimento`; negar `.ler` derruba `.escrever`/`.gerir`. O administrador da empresa
  (`is_empresa_admin`) parte de todo o catálogo, ainda limitado pelo teto e pelos denies. Teto vazio = nenhuma permissão.
- Super-admin: só `plataforma.empresas.gerir` (platformOnly, nunca atribuível a empresa). **Não acessa dados de negócio**: roda sem
  contexto de tenant (o `db()` escopado falha fechado) e nenhuma rota de negócio exige a permissão dele.
- Anti-escalonamento: o ator só concede o que possui e que está no teto (403); chave fora do catálogo = 422; só administrador mexe
  em administradores; ninguém altera o próprio acesso nem se desativa (409); o **último administrador ativo** é protegido
  (409, `SELECT ... FOR UPDATE` na transação); sem mover usuário entre empresas; papel em uso não é excluído (409).
  - **Agir sobre outro usuário** (atualizar, inclusive trocar e-mail; desativar; ativar; desbloquear; redefinir senha) só é permitido
    se as permissões **efetivas do alvo** estão contidas nas do ator, ou se o ator é administrador da empresa/super-admin no escopo
    dele; senão 403 `PRIVILEGE_ESCALATION` (sem isso, quem tem `usuarios.gerir` redefiniria a senha de quem tem `papeis.gerir`).
  - **Conceder** inclui papéis/grants **adicionados** e **denies removidos** (remover um deny reativa a permissão que papéis/grants ainda
    concedem): o ator precisa possuir as chaves (ou ser admin). Deny residual fora do teto (inócuo) pode ser limpo. Remover papel/grant
    e adicionar deny só reduzem acesso e não exigem posse. Excluir papel trava o papel (`FOR UPDATE`) e atribuir papel o trava
    (`FOR SHARE`): a checagem `ROLE_IN_USE` é transacional e não sobra vínculo órfão.
- Chaves de identidade: `usuarios.ler|gerir`, `papeis.ler|gerir`, `auditoria.ler`, `plataforma.empresas.gerir`.

## Sessão

- Login por **slug da empresa + e-mail + senha** (sem slug = empresa `padrao`); o super-admin entra por `POST /api/platform/auth/login`.
- Access JWT HS256 (`iss`/`aud` fixos, `alg` fixado na verificação), 10–15 min, claims `sub/emp/sid/ver`, **sem permissões**.
  `ver` = `users.permissions_version`: qualquer mudança de acesso (papéis, overrides, teto, desativação, senha) a incrementa e o token
  antigo deixa de valer até o refresh. Estado/permissões em cache curto (10 s / 60 s) por processo, invalidado nas mudanças locais.
- Refresh opaco de 32 bytes (só o SHA-256 vai ao banco), **rotativo por família**; reapresentar um refresh usado fora da carência revoga a família.
  **Carência** (`AUTH_REFRESH_GRACE_SECONDS`, padrão 10 s, 0 desliga): reapresentar um refresh recém-rotacionado cujo sucessor ainda está
  ativo (duas abas/requisições em corrida) devolve **só um access novo**, sem novo refresh e sem revogar nada (evento `refresh.grace`);
  o cliente legítimo já recebeu o refresh novo da outra requisição, e quem roubou o token não ganha continuidade. Com o sucessor já
  rotacionado/revogado (logout, desativação) ou fora da janela é reuso: revoga a família e audita `refresh.reuse`.
- Cookies httpOnly `sga_at` (`Path=/`) e `sga_rt` (`Path=/api/auth`), `SameSite=Lax`, `Secure` fora de dev/teste.
- Senha: argon2id (`@node-rs/argon2`, atrás da porta `PasswordHasher`), mínimo 10 caracteres. Troca obrigatória no 1º acesso
  (`must_change_password`): até trocar, só `/api/auth/*` responde (403 no resto).
- Lockout **progressivo**: 5 falhas consecutivas bloqueiam por 15 min; o contador não zera quando o bloqueio expira, então cada falha
  seguinte dobra a duração (30, 60 min...) até o teto `AUTH_LOCKOUT_MAX_MINUTES` (padrão 60). Só login com sucesso, troca de senha
  ou desbloqueio administrativo zera. A senha atual errada em `trocar-senha` conta no mesmo contador (e conta bloqueada não troca senha).
  Usuário inexistente, senha errada, bloqueado, inativo e empresa inativa dão a **mesma resposta** (401 `Credenciais inválidas`) e o
  mesmo custo (a senha é sempre verificada).
- Rate limit do login (chaves só da entrada, em memória): por IP (30/15 min); por **(IP, empresa+e-mail)** (10/15 min: um IP martelando
  uma conta esgota só o próprio orçamento); e pelo **alvo isolado** com limiar mais alto (40/15 min, contra ataque distribuído). Assim
  poucas requisições de terceiros não esgotam o login do usuário legítimo.
- Desbloqueio: usuário de empresa por `usuarios.gerir` (`POST /api/admin/usuarios/:id/desbloquear`, sujeito à regra de contenção acima)
  ou pelo super-admin; **super-admin** bloqueado só pelo CLI abaixo (não há outro super-admin nem endpoint). `login.locked` do super-admin
  é auditado com empresa nula e consultável em `GET /api/platform/auditoria`.

## Rotas

| Rota | Guard |
|---|---|
| `POST /api/auth/login`, `refresh`, `logout` | públicas (rate limit; `refresh`/`logout` usam o cookie `sga_rt`) |
| `GET /api/auth/me`, `POST /api/auth/trocar-senha` | sessão |
| `POST /api/platform/auth/login` | pública (super-admin) |
| `/api/platform/permissoes`, `/empresas` (CRUD, `PUT /:id/teto`), `/empresas/:id/roles`, `/empresas/:id/usuarios` | `plataforma.empresas.gerir` |
| `/api/admin/usuarios` (CRUD, `desativar`, `ativar`, `desbloquear`, `redefinir-senha`) | `usuarios.ler` / `usuarios.gerir` |
| `/api/admin/roles` (CRUD, `clonar`) | `papeis.ler` / `papeis.gerir` |
| `/api/admin/permissoes` (catálogo por módulo, com `implica` e `concedivel`) | `papeis.*` ou `usuarios.*` |
| `/api/admin/auditoria` | `auditoria.ler` |
| `GET /api/platform/auditoria` (eventos sem empresa: login/bloqueio/desbloqueio do super-admin) | `plataforma.empresas.gerir` |

`/api/auth/*`, `/api/platform/*` e `/api/admin/*` passam pelo `csrfOriginGuard`. O `empresaId` das rotas `/api/admin/*` vem do token
(nunca do cliente); empresa/usuário/papel de outra empresa responde 404. Auditoria em `auth_audit_log` (eventos `login.ok`,
`login.failed`, `login.locked`, `logout`, `refresh.reuse`, `password.*`, `user.*`, `role.*`, `empresa.*`).

## Super-admin (seed)

```bash
AUTH_SEED_SUPERADMIN_EMAIL=root@empresa.com AUTH_SEED_SUPERADMIN_PASSWORD='...' npm run auth:seed-superadmin
# produção (após o build): npm run auth:seed-superadmin:prod
```

Idempotente; sem senha fixa; a senha nasce com troca obrigatória. `AUTH_SEED_SUPERADMIN_RESET=true` redefine a senha de um super-admin
existente. Remova as variáveis do ambiente depois.

**Super-admin bloqueado por tentativas** (único caminho de desbloqueio; só o e-mail, a senha não é lida nem alterada; audita
`user.unlocked` com origem `cli` na trilha da plataforma):

```bash
AUTH_SEED_SUPERADMIN_UNLOCK=true AUTH_SEED_SUPERADMIN_EMAIL=root@empresa.com npm run auth:seed-superadmin
```

## Isolamento e `dbUnscoped`

Os repositórios (`infra/Prisma*Repository.ts`) usam `dbUnscoped()` com `empresaOperadoraId` **explícito em toda consulta**.
`dbUnscoped()` só é permitido em `modules/identidade/infra/`, `platform/tenant|db/` e `scripts/` (teste de arquitetura + regra de lint).

## Testes

`npm test` roda tudo com fakes em memória (`src/test/identidadeFakes.ts`, `identidadeApp.ts`). O ponta a ponta com Postgres real
(`src/modules/identidade/identidade.pg.test.ts`) só roda com `IDENTIDADE_TEST_DATABASE_URL` apontando para um banco **descartável** já
migrado (`prisma migrate deploy`); sem a variável é ignorado.

## Pendências conhecidas (follow-ups; não bloqueiam a fatia 3)

- **Retenção e LGPD**: `refresh_tokens` (expirados/revogados) e `auth_audit_log` crescem sem limite. Definir retenção (ex.: tokens
  expirados > 30 dias, auditoria de acesso conforme política) e um job de limpeza por empresa; a auditoria guarda só HMAC do IP, e-mail
  não entra nos `details`. Direito de eliminação do usuário: hoje só desativa (sem `DELETE`) para preservar a trilha.
- **Multi-réplica**: caches de estado/permissões (10 s / 60 s) e rate limits são por processo. Revogação e mudança de permissão chegam
  a outra réplica em até o TTL do cache; limites do login valem por réplica. Para revogação instantânea/limites globais: Redis ou
  consulta ao banco por requisição.
- **Teto absoluto da família de refresh**: a rotação estende a sessão indefinidamente; considerar vida máxima da família.
- **Backoff de lockout sem decaimento**: o contador só zera com sucesso/desbloqueio (o schema não guarda a data da última falha);
  um usuário com falhas antigas pode ser bloqueado por menos falhas. Considerar coluna `last_failed_at` para decair o contador.
- **Troca do `AUTH_JWT_SECRET`** invalida todas as sessões (um único segredo; sem `kid`/rotação gradual).
- **Guards legados**: Chamada/Captação ainda não usam `requirePermission` (fatias 4-5); `AUTH_MODE=local` não vai para produção antes.
