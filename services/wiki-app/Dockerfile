# wiki-app: builds the web app, then runs the server with Node type stripping (no server build step).
FROM node:22.23-slim AS web
WORKDIR /w
COPY shared ./shared
COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci
COPY web ./web
RUN cd web && npm run build

FROM node:22.23-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY shared ./shared
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev
COPY server/src ./server/src
COPY --from=web /w/web/dist ./web/dist
USER node
WORKDIR /app/server
EXPOSE 3000
CMD ["node", "src/main.ts"]
