FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY tools ./tools
COPY web ./web
ENV HOST=0.0.0.0
ENV PORT=10000
ENV RENDER=1
ENV ENABLE_EMBEDDED_PROP_BOT=1
ENV OSUL_DB_PATH=/app/data/osul_trades.db
EXPOSE 10000
CMD ["node", "tools/dev-server.mjs"]
