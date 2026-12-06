# PostgreSQL 18 + pgvector + pg_bigm 1.2
FROM pgvector/pgvector:0.8.7-pg18-trixie

ARG PG_BIGM_TAG=v1.2-20261118
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends build-essential postgresql-server-dev-18 libicu-dev curl ca-certificates; \
    curl -fsSL "https://github.com/pgbigm/pg_bigm/archive/refs/tags/${PG_BIGM_TAG}.tar.gz" -o /tmp/pg_bigm.tgz; \
    mkdir /tmp/pg_bigm && tar -xzf /tmp/pg_bigm.tgz -C /tmp/pg_bigm --strip-components=1; \
    make -C /tmp/pg_bigm USE_PGXS=1; \
    make -C /tmp/pg_bigm USE_PGXS=1 install; \
    rm -rf /tmp/pg_bigm /tmp/pg_bigm.tgz; \
    apt-get purge -y --auto-remove build-essential postgresql-server-dev-18 libicu-dev curl; \
    rm -rf /var/lib/apt/lists/*

COPY init.sql /docker-entrypoint-initdb.d/00-extensions.sql
