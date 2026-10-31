/**
 * The leak guard refuses private keys of other systems (docs/threat-model.md, "Private keys"): OpenSSH, PEM (RSA, EC, DSA,
 * PKCS #8 and its encrypted form) and PuTTY key files, also wrapped, indented, quoted, in a code block, collapsed to one
 * line, JSON-escaped or base64-encoded. A public key line, and prose or docs that name the headers, are never refused. The
 * keys here are made for the test and used nowhere else.
 */
import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LeakGuard, privateKeyIn } from '../src/guard/leakGuard.js';

const g = new LeakGuard({ isIssued: () => false });
const lines = (b64: string, w = 70) => b64.match(new RegExp(`.{1,${w}}`, 'g'))!.join('\n');
const block = (label: string, body: string) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;

const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 });
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const ed = generateKeyPairSync('ed25519');
const KEYS: Record<string, string> = {
  'RSA (PKCS #1)': rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string,
  'RSA, encrypted (Proc-Type and DEK-Info)': rsa.privateKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-128-cbc', passphrase: 'test only' }) as string,
  'EC (SEC 1)': ec.privateKey.export({ type: 'sec1', format: 'pem' }) as string,
  'PKCS #8': ed.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  'PKCS #8, encrypted': ed.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'test only' }) as string,
  DSA: block('DSA PRIVATE KEY', lines(randomBytes(440).toString('base64'), 64)),
  OpenSSH: block('OPENSSH PRIVATE KEY', lines(Buffer.concat([Buffer.from('openssh-key-v1\0'), randomBytes(380)]).toString('base64'))),
  PuTTY: [
    'PuTTY-User-Key-File-3: ssh-ed25519', 'Encryption: none', 'Comment: test-only',
    'Public-Lines: 2', ...lines(randomBytes(51).toString('base64'), 64).split('\n'),
    'Private-Lines: 1', randomBytes(36).toString('base64'), `Private-MAC: ${randomBytes(32).toString('hex')}`,
  ].join('\n'),
};
const PUBLIC = `ssh-ed25519 ${Buffer.concat([Buffer.from('\0\0\0\x0bssh-ed25519\0\0\0 '), randomBytes(32)]).toString('base64')} someone@laptop`;

describe('each private key format is refused', () => {
  for (const [name, key] of Object.entries(KEYS)) {
    it(name, () => {
      expect(privateKeyIn(key)).toBe(true);
      expect(g.scan({ access: `Use this:\n${key}` })).toEqual({ field: 'access', kind: 'private_key', issued: false });
      expect(g.scanString(key, 'note')).toMatchObject({ kind: 'private_key', issued: false });
    });
  }
});

describe('however it is pasted', () => {
  const key = KEYS.OpenSSH!, putty = KEYS.PuTTY!;
  const forms: Record<string, (k: string) => string> = {
    'indented': (k) => k.split('\n').map((l) => `    ${l}`).join('\n'),
    'quoted in a reply': (k) => k.split('\n').map((l) => `> ${l}`).join('\n'),
    'in a code block': (k) => `Here is the key:\n\`\`\`\n${k}\`\`\`\nThanks.`,
    'collapsed to one line': (k) => k.replace(/\n/g, ' '),
    'with Windows line ends': (k) => k.replace(/\n/g, '\r\n'),
    'wrapped narrower': (k) => { const [head, ...rest] = k.trim().split('\n'); const end = rest.pop()!; return [head, lines(rest.join(''), 24), end].join('\n'); },
    'JSON-escaped in a string': (k) => JSON.stringify(k).slice(1, -1),
    'as a Markdown table cell': (k) => `| machine | key |\n|---|---|\n| box | ${k.replace(/\n/g, ' ')} |`,
    'base64-encoded': (k) => Buffer.from(k).toString('base64'),
  };
  for (const [name, f] of Object.entries(forms)) {
    it(name, () => {
      expect(g.scan({ text: f(key) }), 'OpenSSH').toMatchObject({ kind: 'private_key', issued: false });
      if (name !== 'wrapped narrower' && name !== 'as a Markdown table cell') expect(g.scan({ text: f(putty) }), 'PuTTY').toMatchObject({ kind: 'private_key' });
    });
  }
  it('with each line wrapped by a narrow pane (a long piece, then a short remainder)', () => {
    // Only the body lines: the pane wraps them, and the header and END lines stay as they are.
    const wrapEach = (k: string, w: number) => k.split('\n').flatMap((l) => l.startsWith('-----') ? [l] : l.match(new RegExp(`.{1,${w}}`, 'g')) ?? ['']).join('\n');
    for (const [name, k] of [['OpenSSH', KEYS.OpenSSH!], ['RSA', KEYS['RSA (PKCS #1)']!], ['EC', KEYS['EC (SEC 1)']!]] as const) {
      for (const w of [60, 56, 30]) expect(privateKeyIn(wrapEach(k, w)), `${name} at ${w}`).toBe(true);
    }
  });
  it('escaped twice, or with slashes written \\/', () => {
    const key = KEYS['RSA (PKCS #1)']!;
    expect(privateKeyIn(JSON.stringify(JSON.stringify(key)))).toBe(true);
    expect(privateKeyIn(JSON.stringify(key).replace(/\//g, '\\/'))).toBe(true);
  });
  it('in a nested field, and in an object key', () => {
    expect(g.scan({ a: { b: [1, `ok ${KEYS['PKCS #8']}`] } })).toMatchObject({ field: 'a.b[1]', kind: 'private_key' });
    expect(g.scan({ [KEYS['EC (SEC 1)']!]: 1 })).toMatchObject({ kind: 'private_key' });
  });
});

describe('what is never refused', () => {
  it('a public key line, an authorized_keys file and a known_hosts line', () => {
    expect(g.scan({ access: PUBLIC })).toBeNull();
    expect(g.scan({ access: `${PUBLIC}\n${PUBLIC.replace('someone', 'other')}` })).toBeNull();
    expect(g.scan({ note: `gpu-box,10.0.0.5 ${PUBLIC.split(' ').slice(0, 2).join(' ')}` })).toBeNull();
    expect(g.scan({ pem: rsa.publicKey.export({ type: 'spki', format: 'pem' }) as string })).toBeNull();
  });
  it('the headers named in prose, a table, inline code or a truncated example', () => {
    for (const t of [
      'An OpenSSH key file starts with -----BEGIN OPENSSH PRIVATE KEY----- and ends with the matching END line. Never paste it here.',
      'Refused: `-----BEGIN RSA PRIVATE KEY-----`, `-----BEGIN EC PRIVATE KEY-----` and `-----BEGIN ENCRYPTED PRIVATE KEY-----`.',
      '| Header | Format |\n|---|---|\n| `-----BEGIN PRIVATE KEY-----` | PKCS #8 |\n| `PuTTY-User-Key-File-3:` | PuTTY |',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA…\n-----END OPENSSH PRIVATE KEY-----',
      '-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----',
      '-----BEGIN DSA PRIVATE KEY-----\nthe base64 encoded key material follows here and goes on for many lines of text that you must never paste anywhere\n',
      'A PuTTY file has PuTTY-User-Key-File-3: ssh-ed25519, then Private-Lines: 1 and the private part, which stays on the PC.',
      '-----BEGIN CERTIFICATE-----\n' + lines(randomBytes(300).toString('base64'), 64) + '\n-----END CERTIFICATE-----',
    ]) expect(g.scan({ text: t }), t.slice(0, 60)).toBeNull();
  });
  it('the hub\'s own docs, which describe these keys', () => {
    const dir = join(__dirname, '..', '..', 'docs');
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.md'))) expect(privateKeyIn(readFileSync(join(dir, f), 'utf8')), f).toBe(false);
  });
  it('costs little on many headers in one text', () => {
    const t = '-----BEGIN PRIVATE KEY----- '.repeat(40_000);
    const t0 = performance.now();
    expect(g.scan({ text: t })).toBeNull();
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
