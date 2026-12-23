# ---------- BUILD ----------
FROM node:22-alpine AS builder

WORKDIR /app

COPY package*.json ./

RUN npm ci

COPY . .

ENV DATABASE_URL="postgresql://dummy:dummy@localhost:5432/dummy"
RUN npx prisma generate

RUN npm run build

# ---------- PRODUCTION ----------
FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./

RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
# Imagens embutidas nos e-mails (lidas de <cwd>/assets no envio).
COPY --from=builder /app/assets ./assets
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/scripts/db-migrate.mjs ./scripts/db-migrate.mjs

EXPOSE 3001

# Migrations versionadas (prisma migrate deploy); um banco legado criado por db push é convertido uma única vez.
# O CLI do prisma é dependência de produção (versão do package-lock, sem download no boot).
CMD ["sh","-c","node scripts/db-migrate.mjs && node dist/index.js"]