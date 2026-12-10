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
- Super-admin: **todas as chaves `platformOnly` do catálogo** (hoje `plataforma.empresas.gerir` e, do módulo de cobrança, `plataforma.cobranca.gerir`; nunca atribuíveis a empresa; a identidade não conhece os módulos que as registram). **Não acessa dados de negócio**: roda sem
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

- **Login unificado: e-mail + senha** (`POST /api/auth/login`, corpo `{ email, senha }`). O usuário **não digita a empresa**: o e-mail é
  **globalmente único** (índice `users_email_lower_key` em `lower(email)`, migration `20261217000001`), então a empresa é reconhecida por ele.
  A sessão abre na empresa do usuário; se o e-mail for do **super-admin** (sem empresa), o mesmo endpoint emite a sessão de plataforma
  (resposta `usuario.isSuperAdmin = true`, `empresa = null`). `POST /api/platform/auth/login` segue funcionando (compatibilidade).
  Campo **legado e opcional** `empresa` (alias `slug`): se vier, só **restringe** (tem de ser a empresa do usuário; senão o mesmo 401).
  Respostas: `200` (me + cookies), `400 VALIDATION`, `401 INVALID_CREDENTIALS` (único código de falha), `429 RATE_LIMITED`.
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
- Rate limit do login (chaves só da entrada, em memória): por IP (30/15 min); por **(IP, e-mail)** (10/15 min: um IP martelando
  uma conta esgota só o próprio orçamento); e pelo **alvo isolado** com limiar mais alto (40/15 min, contra ataque distribuído). Assim
  poucas requisições de terceiros não esgotam o login do usuário legítimo. A chave é só o **e-mail normalizado** (o slug legado não entra:
  variá-lo não driblaria o limite) e é a mesma nas duas rotas de login (sem dobrar o orçamento de tentativas).
- **Sem enumeração pelo login**: a busca por e-mail é global (repositório de identidade, acesso explícito), mas e-mail inexistente, senha
  errada, bloqueado, inativo, empresa inativa e slug legado divergente respondem o mesmo 401 e fazem o mesmo trabalho de senha (hash
  descartável); a empresa nunca aparece na falha e a auditoria da falha de usuário desconhecido não leva empresa.

### Trade-off aceito: e-mail único na plataforma

Com o e-mail globalmente único, criar/atualizar usuário (ou o primeiro admin de uma empresa) com um e-mail já usado **em qualquer empresa**
responde `409 EMAIL_IN_USE` com mensagem genérica (`Este e-mail já está em uso`). Consequência conhecida e **aceita**: um administrador
de uma empresa consegue descobrir que um e-mail existe em *algum* lugar da plataforma (não qual empresa nem o usuário). Em troca, o
usuário não precisa informar a empresa no login. Normalização: e-mail sempre `trim` + minúsculas (CHECK `users_email_check`), na criação,
atualização e login. Aplicar a migration: ela **aborta com mensagem clara** se já houver e-mails duplicados (sem apagar nada); resolver
(renomear/desativar) e reaplicar. Rollback: `DROP INDEX IF EXISTS "users_email_lower_key"`.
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

`/api/auth/*`, `/api/platform/*`, `/api/admin/*`, `/api/operator/*`, `/api/analytics/*`, `/api/workflows/*` (e, sem mutação hoje, `/api/dashboard/*` e `/api/live/*`) passam pelo `csrfOriginGuard`; `/api/tickets`, `/api/services`, `/api/display` e `/api/public/*` são públicos e ficam fora (guards próprios). O `empresaId` das rotas `/api/admin/*` vem do token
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

### O que protege a ESCRITA entre empresas (e o que não)

- **FK composta com a empresa** só existe em `user_roles` (`(user_id, empresa)` e `(role_id, empresa)`) e em `tickets.priority_type`
  (`(empresa, code)`). Nas demais tabelas as FKs são simples (`id`): o Postgres aceitaria um id de relação de OUTRA empresa.
- Nelas, a proteção é **da aplicação**: o `db()` escopado filtra leituras e injeta a empresa nas criações, e todo id de relação vindo do
  corpo/rota é validado antes de gravar: Chamada com `assertTenantRefs` (corpo) e `requireInTenant` (caminho) em `infra/tenantRefs.ts`
  (id de outra empresa = inexistente: 422 `INVALID_REFERENCE` / 404); Captação com leitura escopada (`findById` do model,
  `assertServiceBelongsToUnit`, `assertServicesInTenant`, ...).
- `src/architecture.tenantRefs.test.ts` falha se (1) um campo `*Id`/`*Ids` novo entrar nos schemas zod da Captação sem registro da checagem
  ou (2) um arquivo de escrita da Chamada/Captação gravar id de relação sem marcador de checagem nem entrada justificada na allowlist.
  É heurística por arquivo (limites descritos no próprio teste): não substitui revisão.
- Conhecido: `captacao_campanhas.responsible_user_id` guarda um id de usuário do authz externo, sem checagem de tenant no banco local.

## Tempo real (WebSocket) e vídeos por empresa (fatia 6)

**WebSocket** (`/ws` ou `/websocket`) é **por empresa**: todo evento só chega aos sockets da empresa que o gerou; sem empresa no contexto
o evento é descartado (nunca há broadcast global).

- **Com cookie de sessão** (`auth_token` no modo barramento, `sga_at` no modo local): o handshake é autenticado pela porta `AuthProvider`
  e o socket fica preso à empresa **do usuário**; cookie inválido => `401`, fonte de auth fora => `503`, super-admin => `403`; query de
  identificação é ignorada. A credencial é revalidada a cada ~30 s (sessão revogada, usuário/empresa desativados ou troca de empresa =>
  socket derrubado em até ~1 min). No modo local o access token vence em minutos: o cliente deve renovar (`POST /api/auth/refresh`) e
  reconectar quando o socket cair ou o handshake devolver `401`.
- **Sem cookie** (painel/totem/acompanhamento públicos): a empresa vem de **um identificador na query**, resolvido no servidor:
  `?panelId=<id>`, `?totemId=<id>`, `?ticketId=<id>`, `?unitId=<id>` ou `?empresa=<slug>`. Vários identificadores devem ser da mesma
  empresa. Sem identificador => `400`; não encontrado/empresa inativa => `404`; empresas diferentes => `422`. Payload reduzido, como antes.
  **O front dos painéis/totem precisa passar o identificador** (ex.: `new WebSocket(".../ws?panelId=7")`).
- Cloudflare Durable Object: uma instância por empresa (`idFromName("empresa-<id>")`).

**Vídeos** (`/videos/*`, público): URL nova `/videos/<empresaId>/Painel_<painelId>/<arquivo>`; só é servida se o painel existe, pertence
à empresa da URL e ela está ativa (`404` caso contrário; sem `..`/`%`/pastas soltas). O formato legado `/videos/Painel_<id>/<arquivo>`
continua servido para painéis existentes **até a migração dos arquivos**:

```bash
# no host que monta o volume videos/ (cwd = raiz do app); mova as pastas para videos/<empresaId>/Painel_<id> e reescreva display_settings.media_url
npm run videos:migrate -- --dry-run   # só lista
npm run videos:migrate
```

A migração é idempotente e não sobrescreve arquivos existentes. Uploads novos já gravam no namespace da empresa.

**DEFAULT de tenant removido** (migration `20261216000001`): `empresa_operadora_id` não tem mais `DEFAULT 1`; toda escrita informa a empresa
(o Prisma Client passou a exigir o campo) e o modo barramento resolve a empresa Padrão pelo slug `padrao` (cache de 60 s). Aplicar a migration
só junto do código da fatia 6. Rota de negócio sem tenant (`TenantContextError`) responde `403`/`401` genéricos, nunca `500`.

## Testes

`npm test` roda tudo com fakes em memória (`src/test/identidadeFakes.ts`, `identidadeApp.ts`). O ponta a ponta com Postgres real
(`src/modules/identidade/identidade.pg.test.ts`) só roda com `IDENTIDADE_TEST_DATABASE_URL` apontando para um banco **descartável** já
migrado (`prisma migrate deploy`); sem a variável é ignorado. A fumaça cross-tenant final (2 empresas: rotas, WS, vídeos, públicas, sem DEFAULT) é
`src/e2e.multitenant.pg.test.ts` (`E2E_TEST_DATABASE_URL`).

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
- **Guards legados**: resolvido nas fatias 4-5 (Chamada/Captação usam `requirePermission`).
- **Vídeos legados**: após rodar `videos:migrate` em todos os ambientes, remover o suporte ao formato `/videos/Painel_<id>/...` (`videosAccess`/`panelVideos`).
- **Derrubada imediata do WS**: hoje em até ~1 min (revalidação periódica); um gancho de desativação de usuário no WS exigiria evento entre módulos.
