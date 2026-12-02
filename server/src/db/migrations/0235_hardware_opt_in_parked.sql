-- The measuring switch leaves the connector's report (docs/connector.md, "Measure-only mode"): the check-in passes it on to
-- the module that declares it, and core keeps none of it. Each value that differs from the column's default (NULL, not
-- reported) is kept in module_parking, by machine and with its type, under the module that adopts it (hardware). Core
-- stored the switch whether or not that module ever ran, so every reported value is kept. The column is dropped in place,
-- which keeps the table and its rowids.

INSERT INTO module_parking SELECT 'hardware', 'connector_reports', machine_id, 'hardware_opt_in', hardware_opt_in FROM connector_reports
  WHERE hardware_opt_in IS NOT NULL;

ALTER TABLE connector_reports DROP COLUMN hardware_opt_in;
