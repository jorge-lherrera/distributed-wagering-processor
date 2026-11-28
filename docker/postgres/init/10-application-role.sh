#!/bin/sh
set -eu

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  -v app_password="$APP_DB_PASSWORD" \
  -v app_database="$POSTGRES_DB" <<'SQL'
CREATE ROLE wagering_app LOGIN PASSWORD :'app_password';
GRANT CONNECT ON DATABASE :"app_database" TO wagering_app;
GRANT USAGE ON SCHEMA public TO wagering_app;
SQL
