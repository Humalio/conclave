import { describe,it,expect } from 'vitest';
import { portableHeader,PORTABLE_BYTES } from '../src/vault/portableMarkdown.js';

const id='7e83c464-5a6e-4e84-a854-a663f66c276b';
describe('Obsidian-compatible identity metadata',()=>{
  it('preserves UTF-8 BOM, CRLF, comments, nested properties, folded text and every byte of the body',()=>{
    const source='\ufeff---\r\n# project metadata\r\ntags:\r\n  - paper\r\nabstract: |\r\n  first line\r\n  second line\r\n---\r\n# Résumé\r\n';
    const raw=Buffer.from(source), next=portableHeader(raw)!.insert(id);
    expect(next.toString()).toBe(source.replace('---\r\n','---\r\nconclave_note_id: '+id+'\r\n'));
    expect(portableHeader(next)?.id).toBe(id);
    expect(portableHeader(Buffer.from('---\n"conclave_note_id": "'+id+'" # stable\n---\nBody'))?.id).toBe(id);
  });
  it('refuses malformed, conflicting or unsupported metadata',()=>{
    for(const text of ['---\ntags: [','---\nx: [\n---\n','---\nconclave_note_id: a user value\n---\n',
      '---\nconclave_note_id: '+id+'\nconclave_note_id: '+id+'\n---\n','---\n{tags: [x]}\n---\n']) expect(portableHeader(Buffer.from(text))).toBeNull();
    expect(portableHeader(Buffer.alloc(PORTABLE_BYTES+1))).toBeNull();
    expect(portableHeader(Buffer.from([0xff,0xff]))).toBeNull();
  });
});
