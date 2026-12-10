# All-in-one image for hosts that allow a single service (e.g. Railway free plan).
# Runs PostgreSQL, accounts, listings, radar, operations, telegram-bot and the gateway in one container.
# Also runs the Python pipeline, the Telegram channel collector and the OLX.uz / joymee.uz site parsers. Keycloak runs as a separate service.
# Mount a volume at /data to keep the database and generated secrets between deploys.
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql openssl ca-certificates python3 python3-pip \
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
COPY ai/pipeline/requirements.txt ./py/requirements.txt
RUN pip3 install --no-cache-dir --break-system-packages -r ./py/requirements.txt
COPY ai/pipeline/pipeline ./py/pipeline
COPY infra/single/start.sh /usr/local/bin/makon-start
RUN chmod +x /usr/local/bin/makon-start
EXPOSE 8080
CMD ["makon-start"]
