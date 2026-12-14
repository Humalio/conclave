-- Knowledge graph explorer (docs/design kg-explorer, revision 1): indexed neighbour lookups from either end of a claim or
-- relation, and the community map kg2 builds at refresh (entity -> community, and the relations that cross two communities),
-- so the overview never scans kg_communities.entity_ids or every relation on a request.
CREATE INDEX IF NOT EXISTS kg_claims_object ON kg_claims(object_id);
CREATE INDEX IF NOT EXISTS kg_relations_src ON kg_relations(src_entity);
CREATE INDEX IF NOT EXISTS kg_relations_dst ON kg_relations(dst_entity);
CREATE TABLE kg_community_members (entity_id TEXT PRIMARY KEY, community_id TEXT NOT NULL);
CREATE INDEX kg_community_members_community ON kg_community_members(community_id);
-- One row per pair of communities (a < b) with the number of active relations between their active members.
CREATE TABLE kg_community_links (a TEXT NOT NULL, b TEXT NOT NULL, weight INTEGER NOT NULL, PRIMARY KEY (a, b));
-- The communities computed before this migration get their map now rather than at the next refresh.
INSERT OR IGNORE INTO kg_community_members(entity_id, community_id)
  SELECT j.value, c.id FROM kg_communities c, json_each(c.entity_ids) j ORDER BY c.id, j.value;
INSERT INTO kg_community_links(a, b, weight)
  SELECT MIN(ma.community_id, mb.community_id), MAX(ma.community_id, mb.community_id), COUNT(*)
  FROM kg_relations r
  JOIN kg_entities ea ON ea.id = r.src_entity AND ea.status = 'active'
  JOIN kg_entities eb ON eb.id = r.dst_entity AND eb.status = 'active'
  JOIN kg_community_members ma ON ma.entity_id = r.src_entity
  JOIN kg_community_members mb ON mb.entity_id = r.dst_entity
  WHERE r.status = 'active' AND ma.community_id <> mb.community_id
  GROUP BY 1, 2;
