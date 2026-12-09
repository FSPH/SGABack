# 🚀 SGA Backend - API & Services

Este é o servidor de API do **SGA (Sistema de Gestão de Atendimento)**, construído com foco em performance e tempo real.

## 🛠️ Tecnologias
- **Hono**: Framework Web.
- **Prisma**: ORM.
- **WebSockets**: Comunicação em tempo real.
- **PostgreSQL**: Banco de dados relacional.

## 🚀 Instalação Rápida

1. Instale as dependências:
   ```bash
   npm install
   ```

2. Configure seu `.env`:
   ```env
   DATABASE_URL="postgresql://user:password@host:port/dbname"
   PORT=3001
   ```

3. Suba o banco (aplica `prisma/migrations`; o container faz o mesmo no boot):
   ```bash
   npm run db:migrate
   ```
   Mudança de schema: edite `prisma/schema.prisma` e gere a migration com `npm run prisma:migrate -- --name <nome>`
   (nunca `prisma db push` em banco compartilhado). Diagnóstico somente leitura: `npm run db:diagnostico`.

4. Rode o servidor:
   ```bash
   npm run dev
   ```

## 🔐 Variáveis de ambiente (segurança)
| Variável | Descrição |
|---|---|
| `URL_AUTH_BARRAMENTO` | Base URL do barramento (SSO). Obrigatória: valida tokens e permissões (admin / acesso à aplicação id 9). |
| `CORS_ORIGINS` | CSV de origens permitidas para CORS e para a checagem de Origin (CSRF) em mutações de `/api/admin` e `/api/operator`. Sem ela: em `NODE_ENV=production` só origem *same-host*; fora de produção permanece permissivo (dev com proxy do Vite). Para Electron (`file://`/`null`), liste a origem explicitamente. Requisições sem `Origin` (apps nativos) são aceitas. |
| `WS_ALLOWED_ORIGINS` | CSV de origens aceitas no handshake do WebSocket (normalizadas: minúsculas, sem `/` final). Sem ela: em produção só Origin same-host; fora de produção libera. |
| `WS_ALLOW_ANON_TOTEM_HEARTBEAT` | `true` permite `totem_heartbeat` vindo de socket sem login (por padrão só sockets autenticados). |
| `CAPTACAO_*`, `SMTP_*` | Módulo Captação (agendamento público, e-mail, retenção LGPD): ver `.env.example`. Decisões do controlador (todo admin vê todas as unidades; confirmação por e-mail; idade e consentimentos; resposta uniforme para duplicidade; limites anti-abuso) em `docs/captacao.md`. |
| `AUTH_MODE`, `AUTH_JWT_SECRET`, `AUTH_*` | Identidade (multi-empresa). `AUTH_MODE=barramento` (padrão) mantém o SSO; `local` ativa login por empresa + e-mail + senha (JWT em cookie httpOnly). **Com `local` o servidor não sobe sem `AUTH_JWT_SECRET` (>= 32 bytes).** TTLs, lockout e seed do super-admin: `.env.example` e `docs/identidade.md`. |
| `COBRANCA_ENABLED`, `BILLING_TIMEZONE`, `STRIPE_*` | Cobrança por empresa (`false` por padrão; na fatia 1 nada bloqueia ninguém). Ver `.env.example` e `docs/cobranca.md`. |
| `TRUST_PROXY_HOPS` | Nº de proxies confiáveis na frente do app (Railway = 1; Railway + Cloudflare = 2). **Em `NODE_ENV=production` (padrão do Dockerfile) o servidor não sobe sem ela (>= 1)**, a menos que `CAPTACAO_ALLOW_NO_PROXY=true`. |
| `ROOM_OCCUPANCY_TIMEOUT_MS` | Fallback do timeout de ocupação de sala (configurável também em `/api/admin/settings`). |

> **Banco:** o PostgreSQL deve rodar com `timezone = 'UTC'` (as consultas de "hoje" e os timestamps assumem UTC).

## 🧩 Estrutura (monólito modular)

```
src/
  app.ts, index.ts        # composição: únicos que importam modules/*/index.ts (rotas, jobs, boot checks)
  platform/               # infra comum: db (prisma), http (cors, csrf, rate limit, erros, log), auth, mail
  modules/
    chamada/              # senhas, salas, workflows, painéis, totens, analytics, websocket
      public/index.ts     # porta pública da Chamada (a única coisa que outros módulos podem importar)
    captacao/             # agendas, campanhas, parceiros, agendamentos, consentimento LGPD, e-mails
    identidade/           # auth local (login, refresh, cookies), usuários, papéis por empresa, empresas (super-admin); só importa platform
    cobranca/             # cobrança Stripe por empresa (catálogo de módulos, preços, régua; super-admin); só importa platform; docs/cobranca.md
```

Cada módulo segue `domain/` (regras puras), `application/` (casos de uso), `infra/` (repositórios Prisma, jobs) e
`http/` (controllers e rotas).

**Regras de dependência** (verificadas por `npm run lint` e por `src/architecture.test.ts`):
- `platform/` não importa `modules/`.
- `chamada` não importa `captacao`.
- `captacao` só usa a Chamada por `modules/chamada/public/index.ts` (unidade/serviço, emissão da senha do check-in
  na mesma transação, limpeza do nome do cliente na retenção, nome do operador) e nunca acessa as tabelas da Chamada
  direto.

## 📡 Endpoints Principais
- `/api/admin/*`: Rotas administrativas.
- `/api/operator/*`: Rotas do painel do operador.
- `/api/tickets/*`: Gestão de senhas e geração.
- `/api/display/*`: Dados para o painel de visualização.

---
Para informações completas do sistema, consulte o README na pasta do Frontend.
