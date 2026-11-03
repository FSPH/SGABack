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

3. Suba o banco:
   ```bash
   npm run prisma:push
   ```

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
| `TRUST_PROXY_HOPS` | Nº de proxies confiáveis na frente do app (Railway = 1; Railway + Cloudflare = 2). **Em `NODE_ENV=production` (padrão do Dockerfile) o servidor não sobe sem ela (>= 1)**, a menos que `CAPTACAO_ALLOW_NO_PROXY=true`. |
| `ROOM_OCCUPANCY_TIMEOUT_MS` | Fallback do timeout de ocupação de sala (configurável também em `/api/admin/settings`). |

> **Banco:** o PostgreSQL deve rodar com `timezone = 'UTC'` (as consultas de "hoje" e os timestamps assumem UTC).

## 📡 Endpoints Principais
- `/api/admin/*`: Rotas administrativas.
- `/api/operator/*`: Rotas do painel do operador.
- `/api/tickets/*`: Gestão de senhas e geração.
- `/api/display/*`: Dados para o painel de visualização.

---
Para informações completas do sistema, consulte o README na pasta do Frontend.
