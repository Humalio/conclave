# Conclave’s intelligence layer

**Product vision.** The hub should help a team decide what to do now. The vault should help it make a better decision next time.

## What belongs where

| Question | Authoritative source |
|---|---|
| Who owns the task? Is it blocked? What did the operator approve? Which actions may this agent take? | The hub’s task, decision and permission records. |
| What does the project currently claim, and what is its review status? | The corresponding Blueprint item, with its existing evidence and source references. |
| What did the team learn? Under what conditions does the conclusion hold? What would change it? | A project vault note that cites the review, experiment or decision and links to the underlying evidence. |
| Which code, data or artifact produced the result? | The original repository or artifact store, at an identifiable version. The note points there. |

This division concerns who owns a fact. The hub already stores indexes and provenance for vault notes. A Blueprint decision can already contain its rationale. When that decision explains the issue adequately, link to it. A separate note earns its place when it adds something reusable, such as a lesson drawn from several decisions or the conditions under which an earlier result failed.

## What exists today

Blueprint tracks findings, claims, evidence and project decisions. An operator’s answer can create an accepted Blueprint decision and can also be copied to the vault. The vault supports revision history, backlinks and evidence retrieval under the reader’s current permissions. Its knowledge graph can flag stale or conflicting evidence for review. These are the foundations for this vision. [Blueprint](blueprint.md) · [Decisions](decisions.md) · [Vault and knowledge graph](vault.md)

## From review to the next task

1. **Start with one review.** In one project, choose a completed paper review that changed what the team can claim. The coordinator finds the existing Blueprint item and any relevant project note. If the review taught something a future author could miss, the coordinator proposes a short addition to that note or creates one. Record the conclusion, the evidence and its limits, and what remains open. Link the item and note in both directions. Routine task completions need no extra write-up.
2. **Bring the lesson into the next task.** In **Relevant knowledge** on the task, an operator links the project note and the team decision and explains why each matters. A note can point to a section. The reference records the note revision at attachment so readers can see when the note has changed. A decision shows its current status. The task and review views and the agent’s full task read resolve the same references using the reader’s access. On task details and in review, the operator can check each source for the current assignee and reviewer. The indicator checks their active logins. Conflicting results across sessions, an offline agent, and an unassigned role are shown separately. Recheck after a role, session or permission change. Adding a link grants no access. For CAD Motion, the handoff documents the reviewed claim; the open decision names the experiment Bruno is being asked to approve.
3. **Give the operator control over capture.** If the pilot warrants a product feature, add **Save learning** to the review workflow. It should preview the proposed change to an existing note where possible. Each project can keep capture manual, require review, or delegate publication to an authorized coordinator. Reuse vault write permissions and revision checks. A failed or declined note update leaves the original review intact; a retry should update the same proposal.

## When knowledge changes

Suppose a CAD Motion review finds that a result holds for the tested models but provides insufficient evidence for a broader claim. Blueprint records the reviewed claim and its status. The vault note explains what distinguished those models and cites the review. If a later experiment changes that conclusion, revise the note with the new evidence and retain its history. Changing the formal claim still goes through Blueprint review.

Retrieval must check current access to the note and its sources. An inaccessible source must not leak through a title, excerpt or generated summary. Retrieved text is evidence for the agent to assess. Authority to act continues to come from the hub’s permissions and directives. The existing graph design already places interpretation with eligible agents and bounds the work they perform. [Agent-built knowledge graph](decisions/004-agent-built-knowledge.md)

For a handoff that depends on a reviewed finding, cite the Blueprint item and the revision used. For example, link the text `F-L3-25, rev 1` to that item. An operator can select **Check sources** on the linked note in a task or review. The hub compares the cited revisions with current records on demand. A newer revision is a reason to inspect the change. Matching revisions still leave uncited evidence and changes in the real world unexamined. Keep unresolved authorization in a linked hub decision.

## Pilot decision

Ask a fresh agent to identify the strongest supported claim, its main limitation and the next useful experiment. Have the paper reviewer check each answer against the cited evidence. Also record how much effort the coordinator spent maintaining the note. Expand the workflow if it improves the answers or saves reconstruction time at an acceptable cost. If the existing Blueprint item alone answers all three questions, keep the direct link and skip the additional note.

### CAD Motion trial, 12 December 2026

Eight fresh Sol Medium sessions answered two questions about the same CAD Motion task. Each question ran twice with links and twice without. Every session received the same task record and read-only search over the same three frozen records: the paper handoff, the review evidence and the open decision. The linked condition added paths and one reason per link. The table shows means through the first answer, counting input and output tokens including cached input.

| Question | Linked tokens | Unlinked tokens | Searches, linked / unlinked | File reads per run |
|---|---:|---:|---:|---:|
| Brief the lead on the reviewed claim, next experiment, pass criteria and approval | 138,995 | 170,816 | 9 / 11.5 | 3 |
| Report queue status, assignee, reviewer and whether a run is authorized | 24,846 | 24,765 | 0 / 0 | 0 |

All four research answers recovered the one correct accept out of five, the paired comparison on sealed unseen machines, the two blind readers, the three proposed pass conditions and Bruno’s outstanding decision. The four queue answers identified the backlog state, both empty roles and the instruction to use existing records. No corrective turn or source edit was needed. Research answers averaged roughly 800 words despite a request for a short briefing.

The small frozen corpus makes this a retrieval pilot. Cache reuse differed between runs: research with links averaged 33,825 uncached input tokens, versus 21,435 without. The lower total token count therefore establishes neither a price saving nor typical behavior on larger projects. This one-day snapshot also cannot estimate ongoing note maintenance. Initial attempts with unavailable local read tools were excluded from both arms. For routine work, the task itself was sufficient. For handoffs, link the specific evidence and keep the authorization decision live in the hub.


The Conclave roadmap tracks `knowledge_links_supplied` as a matched comparison within each workflow. Report the two groups’ mean tokens through the first correct answer, including retries, and divide their difference by the unlinked mean to get the percentage saved. Record failures and cache usage alongside the result. Keep the dated pilot separate from production usage totals.

### Follow-up on bug triage and evaluation

Eight additional first answers passed their project-specific rubrics. Each condition used the same three frozen records as its paired comparison. No project note needed editing during the trial. Time spent preparing the fixtures and judging answers was not measured.

| Task | Mean tokens with links | Without links | Change with links | Mean searches with / without links |
|---|---:|---:|---:|---:|
| Timeout triage | 169,285 | 156,490.5 | 8.18% more | 6.5 / 13 |
| CAXGIA hidden-control evaluation briefing | 75,644.5 | 126,842 | 40.36% fewer | 0.5 / 5.5 |

The timeout triage illustrates why search counts alone are insufficient. Agents searched less with links but consumed more total tokens. Both effects are small-sample observations from two repetitions per condition. The follow-up receipts and scoring criteria are kept in the project’s Blueprint.

In a separate blind stale-source check, isolated CAD Motion copies kept the handoff byte-identical while one copy changed a Blueprint finding. The control reviewer recovered the original tally. The changed-copy reviewer requested a correction, and a fresh assignee identified the old tally as superseded. All three read the live decision in their fixture and reported authorization pending. This tests one workflow with accessible primary evidence; it does not guarantee discovery of every stale source.
