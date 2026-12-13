FROM node:24.12-alpine

WORKDIR /app

# 仅复制复用共享包与联邦中心服务端代码
COPY packages/schemas ./packages/schemas
COPY packages/core ./packages/core
COPY federation-center/migrations ./federation-center/migrations
COPY federation-center/docs ./federation-center/docs
COPY federation-center/web ./federation-center/web
COPY federation-center/server/package.json ./federation-center/server/package.json

WORKDIR /app/federation-center/server
RUN npm install --omit=dev --no-audit --no-fund

COPY federation-center/server/src ./src

RUN chown -R node:node /app
USER node

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080

EXPOSE 8080

CMD ["node", "./src/index.ts"]
