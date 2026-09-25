-- Runtime roles. Migrations run as relay_owner (table owner).
-- relay_app: used by the API. Row-level security is ENFORCED.
-- relay_worker: used by background workers. BYPASSRLS, because it claims work across brands;
--               worker code still scopes every query by brand_id explicitly.
CREATE ROLE relay_app LOGIN PASSWORD 'relay_app' NOBYPASSRLS;
CREATE ROLE relay_worker LOGIN PASSWORD 'relay_worker' BYPASSRLS;
GRANT CONNECT ON DATABASE relay TO relay_app, relay_worker;
