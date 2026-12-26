FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
COPY packages/contracts/ts ./packages/contracts/ts
COPY apps/web ./apps/web

RUN npm install --no-audit --no-fund
ENV API_INTERNAL_URL=http://api:8000
RUN npm run build:web

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV API_INTERNAL_URL=http://api:8000

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/contracts/ts ./packages/contracts/ts
COPY --from=builder /app/apps/web ./apps/web

EXPOSE 3000
CMD ["npm", "--workspace", "@voxstudio/web", "run", "start"]
