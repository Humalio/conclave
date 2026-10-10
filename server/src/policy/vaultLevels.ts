/** The three levels the console offers on a vault folder, and the operations behind them (docs/vault.md, "Effective access"). */
export type Level = 'none' | 'read' | 'write';
/** Read = list, read, search and history. */
export const READ_OPS = ['fs.list', 'fs.read', 'fs.search', 'fs.history'] as const;
/** Write = Read + create + update (the Writer template). */
export const WRITE_OPS = [...READ_OPS, 'fs.create', 'fs.update'] as const;
export const opsOf = (level: Level): readonly string[] => (level === 'write' ? WRITE_OPS : level === 'read' ? READ_OPS : []);
