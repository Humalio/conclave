-- The model names the PC's Hermes setup can reach (its provider's /models list), names only: a JSON array, or null when the PC reports none.
ALTER TABLE connector_reports ADD COLUMN hermes_models TEXT;
