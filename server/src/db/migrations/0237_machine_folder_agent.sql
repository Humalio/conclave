-- Whose folder a PC folder row is: the agent the connector registered it for (Connector.proposeFolders), or NULL for a
-- folder proposed at bridge setup. A share upload through the connector is refused at once when the caller has rows and
-- the path is outside them (Channels.resolveLocal). No foreign key: an agent's rows stay when the agent is removed.
ALTER TABLE machine_folders ADD COLUMN agent_id TEXT;
