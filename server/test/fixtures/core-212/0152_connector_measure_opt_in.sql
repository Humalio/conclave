-- Keep the connector check-in report's opt-in as part of its wire contract.
ALTER TABLE connector_reports ADD COLUMN hardware_opt_in INTEGER;
