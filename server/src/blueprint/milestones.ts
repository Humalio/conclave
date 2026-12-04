import { DELIVERING_OPEN } from './kinds.js';

// SQL forms of milestoneOpenWork (kinds.ts), from the same DELIVERING_OPEN table. A link counts only to a live item.
const openDeliverable = Object.entries(DELIVERING_OPEN).map(([kind, statuses]) =>
  `(r.kind='${kind}' AND r.status IN (${statuses.map((status) => `'${status}'`).join(',')}))`).join(' OR ');
const delivered = (milestone: string, extra = '') => `EXISTS (
  SELECT 1 FROM bp_links l JOIN bp_items r ON r.project_id=l.project_id AND r.key=l.to_key
  WHERE l.project_id=${milestone}.project_id AND l.from_key=${milestone}.key AND l.rel='delivers'
    AND r.deleted_at IS NULL AND r.archived=0${extra}
)`;

/** A milestone that delivers at least one live item. */
export const hasDeliveringLinks = (milestone: string) => delivered(milestone);

/** Project and team views use the same test for a milestone that still delivers open work. */
export const hasOpenRequirement = (milestone: string) => delivered(milestone, `\n    AND (${openDeliverable})`);

/** milestoneOpenWork in SQL: the milestone delivers nothing live yet, or something it delivers is still open. */
export const milestoneOpenWorkSql = (milestone: string) => `(NOT ${hasDeliveringLinks(milestone)} OR ${hasOpenRequirement(milestone)})`;
