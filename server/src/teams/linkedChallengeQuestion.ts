import { type Db, tx } from '../db/db.js';
import { type Actor, Audit, isAdmin } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';

export type ExpectedChallenge = { id: string; revision: number };
const candidate = `SELECT d.id,d.question,d.status FROM decisions d JOIN challenges c ON c.id=?
  WHERE d.team_id=c.source_team AND d.status IN ('open','needs_info') AND d.team_change IS NULL
  AND d.relay_state IS NULL AND EXISTS (SELECT 1 FROM team_members m WHERE m.team_id=d.team_id
    AND m.agent_id=d.agent_id AND m.role='coordinator' AND m.removed_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM challenge_questions l WHERE l.question_id=d.id AND l.challenge_id<>c.id)`;

export function challengeQuestion(db: Db, challenge: string) {
  return db
    .prepare(
      'SELECT d.id,d.question,d.status FROM challenge_questions l JOIN decisions d ON d.id=l.question_id WHERE l.challenge_id=?',
    )
    .get(challenge) as { id: string; question: string; status: string } | undefined;
}
export function questionChoices(db: Db, challenge: string) {
  return db.prepare(candidate + ' ORDER BY d.created_at DESC,d.id').all(challenge) as {
    id: string;
    question: string;
    status: string;
  }[];
}
export function linkChallengeQuestion(
  db: Db,
  challenge: string,
  revision: number,
  question: string | null,
  actor: Actor,
) {
  if (!isAdmin(actor) || !actor.id) throw new KeyError('denied', 'Only the operator can link a coordinator question.');
  const operator = actor.id;
  return tx(db, () => {
    const c = db.prepare('SELECT status,stage,revision FROM challenges WHERE id=?').get(challenge);
    if (!c) throw new KeyError('not_found', 'Challenge not found.');
    if (c.revision !== revision || c.status !== 'open' || c.stage !== 'decision')
      throw new KeyError('conflict', 'Read the pending recommendation before linking a question.');
    if (question && !db.prepare(candidate + ' AND d.id=?').get(challenge, question))
      throw new KeyError('invalid_argument', 'Choose an open coordinator question from the requesting team.');
    const previous = challengeQuestion(db, challenge)?.id ?? null;
    if (previous !== question) {
      db.prepare('DELETE FROM challenge_questions WHERE challenge_id=?').run(challenge);
      const now = Date.now();
      if (question)
        db.prepare('INSERT INTO challenge_questions(challenge_id,question_id,linked_by,linked_at) VALUES(?,?,?,?)').run(
          challenge,
          question,
          operator,
          now,
        );
      db.prepare('UPDATE challenges SET revision=revision+1,updated_at=? WHERE id=?').run(now, challenge);
      new Audit(db).event(
        actor,
        'challenge.updated',
        { kind: 'challenge', id: challenge },
        { previous_question_id: previous, question_id: question },
      );
    }
    return { linked_question: challengeQuestion(db, challenge) ?? null };
  });
}
export function linkedChallenge(db: Db, question: string) {
  return db
    .prepare(
      'SELECT c.id,c.revision,c.stage,c.status FROM challenge_questions l JOIN challenges c ON c.id=l.challenge_id WHERE l.question_id=?',
    )
    .get(question) as { id: string; revision: number; stage: string; status: string } | undefined;
}
// Called within the canonical question settlement transaction; normal question delivery owns the single wake.
/**
 * The question no longer decides its challenge (declined, as the withdraw trigger of 0290_challenge_questions.sql does for a
 * withdrawn one): the link goes, the challenge stays open with its recommendation, and its revision changes.
 */
export function unlinkChallengeQuestion(db: Db, question: string, now: number) {
  db.prepare(`UPDATE challenges SET revision=revision+1,updated_at=?
    WHERE status='open' AND id=(SELECT challenge_id FROM challenge_questions WHERE question_id=?)`).run(now, question);
  db.prepare('DELETE FROM challenge_questions WHERE question_id=?').run(question);
}

export function settleChallengeQuestion(
  db: Db,
  question: string,
  answer: string,
  actor: Actor,
  now: number,
  expected?: ExpectedChallenge,
) {
  const challenge = linkedChallenge(db, question);
  if (expected && (expected.id !== challenge?.id || expected.revision !== challenge.revision))
    throw new KeyError('conflict', 'The linked question changed. Read the challenge again.');
  if (!challenge) return;
  if (!isAdmin(actor) || !actor.id) throw new KeyError('denied', 'Only the operator can decide this linked challenge.');
  if (challenge.status !== 'open' || challenge.stage !== 'decision')
    throw new KeyError('conflict', 'This challenge is already settled.');
  db.prepare(
    "UPDATE challenges SET status='closed',decision=?,turn_agent_id=NULL,turn_revision=turn_revision+1,revision=revision+1,updated_at=? WHERE id=?",
  ).run(answer, now, challenge.id);
  db.prepare(
    "INSERT INTO challenge_messages(challenge_id,author_kind,author_id,author_label,text,created_at,stage) VALUES(?,'admin',?,'Operator',?,?,'decision')",
  ).run(challenge.id, actor.id, answer, now);
  new Audit(db).event(
    actor,
    'challenge.updated',
    { kind: 'challenge', id: challenge.id },
    { status: 'closed', question_id: question, revision: challenge.revision + 1 },
  );
}
