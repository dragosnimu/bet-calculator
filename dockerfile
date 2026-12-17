# Node 24 = LTS suportat (Node 20 e EOL din aprilie 2026). Next 16 cere Node >= 20.9.
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && cp -R node_modules /prod_modules && npm ci

FROM node:24-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN mkdir -p public
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM node:24-alpine AS runner
WORKDIR /app
# Pachete OS patch-uite; runtime-ul are nevoie doar de `node` -> scoatem npm/npx/corepack/yarn
# (nefolosite la rulare, dar aduc dependente proprii care apar in scanerele de CVE).
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* \
            /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 -G nodejs nextjs
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME="0.0.0.0"
# Codul ramane proprietatea root (read-only pt. utilizatorul procesului) — defense in depth.
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
# Scripturile worker-ului de alerte (rulate de serviciul separat din docker-compose)
COPY --from=builder /app/scripts ./scripts
# Singurele locuri scriibile de nextjs: starea partajata (volum) si cache-ul Next.
RUN mkdir -p /data /app/.next/cache && chown nextjs:nodejs /data /app/.next/cache
USER nextjs
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/ || exit 1
CMD ["node", "server.js"]
