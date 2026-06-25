FROM node:22

WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund --legacy-peer-deps --ignore-scripts

COPY . .

EXPOSE 3001

CMD sh -c "npm rebuild && npx prisma generate && npx prisma db push --accept-data-loss && npm run dev"
