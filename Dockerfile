# All-in-one image for hosts that allow a single service (e.g. Railway free plan).
# Runs PostgreSQL, accounts, listings, radar, operations, telegram-bot and the gateway in one container.
# Keycloak is not included, so admin panel sign-in needs the full stack (see compose.yaml).
# Mount a volume at /data to keep the database and generated secrets between deploys.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PATH="/usr/lib/postgresql/15/bin:${PATH}"
WORKDIR /app
COPY api/package*.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY api/lib ./lib
COPY api/accounts ./accounts
COPY api/listings ./listings
COPY api/radar ./radar
COPY api/operations ./operations
COPY api/telegram-bot ./telegram-bot
COPY api/gateway ./gateway
COPY infra/single/start.sh /usr/local/bin/makon-start
RUN chmod +x /usr/local/bin/makon-start
EXPOSE 8080
CMD ["makon-start"]
