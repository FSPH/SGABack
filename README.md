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

## 📡 Endpoints Principais
- `/api/admin/*`: Rotas administrativas.
- `/api/operator/*`: Rotas do painel do operador.
- `/api/tickets/*`: Gestão de senhas e geração.
- `/api/display/*`: Dados para o painel de visualização.

---
Para informações completas do sistema, consulte o README na pasta do Frontend.
