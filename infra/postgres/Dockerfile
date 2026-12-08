# PostgreSQL with one database per service, for hosts without docker compose volumes (e.g. Railway).
# The init script runs only on the first start with an empty data directory.
FROM postgres:18
COPY init-databases.sh /docker-entrypoint-initdb.d/10-databases.sh
