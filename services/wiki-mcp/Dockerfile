# Railway image. No build step: Node runs the .ts files directly (type stripping, needs >= 22.18).
FROM node:22.23-slim
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "src/server/main.ts"]
