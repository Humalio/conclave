import { OPEN } from './kinds.js';

const deliveringKinds = ['fr', 'nfr', 'hypothesis', 'paper'];
const openDeliverable = deliveringKinds.map((kind) =>
  `(r.kind='${kind}' AND r.status IN (${OPEN[kind]!.map((status) => `'${status}'`).join(',')}))`).join(' OR ');

export const hasDeliveringLinks = (milestone: string) => `EXISTS (
  SELECT 1 FROM bp_links l WHERE l.project_id=${milestone}.project_id AND l.from_key=${milestone}.key AND l.rel='delivers'
)`;

/** Project and team views use the same test for a milestone that still delivers open work. */
export const hasOpenRequirement = (milestone: string) => `EXISTS (
  SELECT 1 FROM bp_links l JOIN bp_items r ON r.project_id=l.project_id AND r.key=l.to_key
  WHERE l.project_id=${milestone}.project_id AND l.from_key=${milestone}.key AND l.rel='delivers'
    AND r.deleted_at IS NULL AND r.archived=0
    AND (${openDeliverable})
)`;
