/** Names every client adapter shares: the connector's MCP server name and the Codex startup and tool timeouts. */
export const SERVER_NAME = 'conclave';
export const STARTUP_TIMEOUT_SEC = 60;
// Longer than the relay's own 10-minute call timeout (mcpserver.mjs), so its error reaches Codex first.
export const TOOL_TIMEOUT_SEC = 660;

import { readFileSync } from 'node:fs';

export const raw = (p) => { try { return readFileSync(p); } catch { return Buffer.from('unreadable'); } };
export const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
export const empty = (v) => v === undefined || v === null || (isObj(v) && Object.keys(v).length === 0) || (Array.isArray(v) && v.length === 0);
/** `o` without its empty values, so "nothing there" and "an empty list there" are the same. */
export const trim = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => !empty(v)));

/**
 * A model name the console may choose for an agent: what a provider lists (`claude-opus-4-1`, `gpt-5-codex`, `vm003/qwen3.8-27b`). Letters, digits and
 * `. _ : / @ + -`, at most 80, starting with a letter or digit. NO brackets. A copy of validModel in the hub (server/src/checkout/fields.ts); a test keeps them equal.
 */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/;
