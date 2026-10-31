-- "Takes tasks moved from others" (docs/specification.md, Delivery order): the operator's switch on one team member.
-- NULL means the default for its role; 0 or 1 is what the operator chose.
ALTER TABLE team_members ADD COLUMN takes_moved INTEGER CHECK (takes_moved IS NULL OR takes_moved IN (0, 1));
