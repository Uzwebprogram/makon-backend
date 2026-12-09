# One image recipe for every Node service: docker build --build-arg SERVICE=listings .
FROM node:24-bookworm-slim
ARG SERVICE
ENV NODE_ENV=production SERVICE=${SERVICE}
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY lib ./lib
COPY ${SERVICE} ./${SERVICE}
RUN mkdir -p /data && chown node:node /data
USER node
HEALTHCHECK --interval=5s --timeout=3s --retries=20 CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["sh", "-c", "exec node ${SERVICE}/src/server.ts"]
