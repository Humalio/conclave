import { expect, it } from 'vitest';
import { compareCitations } from '../src/admin/knowledgeCitations.js';

const hub = 'https://hub.example.test', project = 'prj_example00000000';

it('compares the four CAD Motion handoff pin formats, including an encoded slash, and ignores unpinned links', () => {
  const links = '[Reviewed finding F-L3-25, rev 1](https://hub.example.test/#bp/prj_example00000000%7CF-L3-25) · [Run comparison F-L3-01, rev 4](https://hub.example.test/#bp/prj_example00000000%7CF-L3-01) · [PAP-3/C1, rev 13](https://hub.example.test/#bp/prj_example00000000%7CPAP-3%2FC1) · [H-L3-01, rev 11](https://hub.example.test/#bp/prj_example00000000%7CH-L3-01) · [Accepted sourcing decision ADR-164](https://hub.example.test/#bp/prj_example00000000%7CADR-164)';
  const revs: Record<string,number> = {'F-L3-25':1,'F-L3-01':4,'PAP-3/C1':13,'H-L3-01':11};
  const check = () => compareCitations(links,hub,project,key => revs[key] ?? null);
  expect(check().state).toBe('current');
  expect(check().citations).toHaveLength(4);
  revs['PAP-3/C1'] = 14;
  expect(check().state).toBe('needs_review');
  expect(check().citations[2]).toEqual({key:'PAP-3/C1',revision:13,current_revision:14,state:'needs_review'});
  delete revs['PAP-3/C1'];
  expect(check().state).toBe('unverified');
});

it('never looks up foreign projects, foreign hosts, mismatched labels, malformed links, or code examples', () => {
  const local = '[F-1, rev 1](#bp/' + project + '%7CF-1)';
  const body = [
    '[F-1, rev 1](#bp/not_this_project%7CF-1)',
    '[F-1, rev 1](https://other.invalid/#bp/' + project + '%7CF-1)',
    '[F-2, rev 1](#bp/' + project + '%7CF-1)',
    '[F-2, rev 1](#bp/%xx)',
    '`' + local + '`',
    '```md\n' + local + '\n```',
  ].join('\n\n');
  expect(compareCitations(body, hub, project, () => { throw Error('unauthorized lookup'); })).toMatchObject({state:'unverified',citations:[]});
});

it('deduplicates identical pins and bounds the distinct same-project lookups', () => {
  const link = (n: number) => '[F-' + n + ', rev 1](#bp/' + project + '%7CF-' + n + ')';
  const pins = Array.from({length:35},(_,i) => link(i));
  const report = compareCitations([link(0),...pins].join(' · '),hub,project,() => 1);
  expect(report.state).toBe('unverified');
  expect(report.citations).toHaveLength(32);
});
