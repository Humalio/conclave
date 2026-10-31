// The hub's one client list (src/clients.ts): the connector's report enum, the checkout providers, the key prompt's client and
// the console's labels all come from it.
import { describe, it, expect } from 'vitest';
import { CLIENT_LIST, CLIENTS, AGENT_CLIENTS, clientOfApp, clientViews } from '../src/clients.js';
import { PROVIDERS } from '../src/checkout/fields.js';
import { CLIENTS as CONNECTOR_CLIENTS } from '../src/connector/connector.js';
import { clientOf } from '../src/keys/keyPrompt.js';

describe('client list', () => {
  it('feeds the connector clients, the checkout providers and the key prompt', () => {
    expect([...CLIENTS]).toEqual(['claude_code', 'claude_desktop', 'codex', 'hermes']);
    expect([...AGENT_CLIENTS]).toEqual(['claude_code', 'codex', 'hermes']);
    expect(clientOfApp('Hermes Agent')).toBe('hermes');
    expect(CONNECTOR_CLIENTS).toBe(CLIENTS);
    expect(PROVIDERS).toBe(AGENT_CLIENTS);
    expect(clientOf('Codex CLI')).toBe('codex');
    expect(clientOf('claude-code')).toBe('claude_code');
    expect(clientOf('Claude Desktop')).toBe('claude_code');
    expect(clientOf('something else')).toBe('unknown');
    expect(clientOf(null)).toBe('unknown');
    expect(clientOfApp('codex')).toBe('codex');
  });
  it('gives the console each client with its label and whether an agent can run on it', () => {
    expect(clientViews()).toEqual(CLIENT_LIST.map((c) => ({ id: c.id, label: c.label, agent: c.agent })));
    expect(clientViews().find((c) => c.id === 'claude_desktop')).toEqual({ id: 'claude_desktop', label: 'Claude Desktop', agent: false });
  });
});
