-- Resource entries share the Library's version and assignment lifecycle. The guide
-- storage kind keeps existing foreign keys and the library_items kind check intact.
ALTER TABLE library_items ADD COLUMN resource TEXT
  CHECK (resource IS NULL OR (kind = 'guide' AND json_valid(resource) AND json_type(resource) = 'object'));
ALTER TABLE library_item_versions ADD COLUMN resource TEXT
  CHECK (resource IS NULL OR (json_valid(resource) AND json_type(resource) = 'object'));
