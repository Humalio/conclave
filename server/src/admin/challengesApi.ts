import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import {
  Challenges,
  createChallenge,
  editChallenge,
  hostDefaults,
  challengeMessage,
  pendingChallengeDecisions,
} from '../teams/challenges.js';
import { challengeQuestion, questionChoices, linkChallengeQuestion } from '../teams/linkedChallengeQuestion.js';
import { CHALLENGE_PROVIDERS } from '../teams/challengeIdentity.js';
import type { TeamsDeps } from './teams.js';

const key = z.string().min(1).max(100);
const query = z.object({ source_team: key, host_team: key.optional() }).strict();
export function registerChallenges(api: FastifyInstance, d: TeamsDeps, actor: (req: FastifyRequest) => Actor) {
  const service = new Challenges(d.db, d.keys);
  const admin = (req: FastifyRequest) => {
    const a = actor(req);
    if (a.kind !== 'admin' || !a.id || a.role === 'member')
      throw new KeyError('admin_only', 'Only an operator can use the challenge console.');
    return { kind: 'admin' as const, id: a.id };
  };
  const id = (req: FastifyRequest) => key.parse((req.params as { id: string }).id);
  api.get('/api/challenges/decisions', async (req) => {
    admin(req);
    return { challenges: pendingChallengeDecisions(d.db) };
  });
  api.get('/api/challenges/setup', async (req) => {
    const params = query.parse(req.query);
    return service.setup(params.source_team, params.host_team);
  });
  api.get('/api/teams/:id/challenge-defaults', async (req) => ({
    defaults: service.defaults(id(req)),
    providers: [...CHALLENGE_PROVIDERS],
  }));
  api.put('/api/teams/:id/challenge-defaults', async (req) => ({
    defaults: service.setDefaults(id(req), hostDefaults.parse(req.body), admin(req)),
    providers: [...CHALLENGE_PROVIDERS],
  }));
  api.get('/api/teams/:id/challenges', async (req) => ({ challenges: service.list(id(req)) }));
  api.post('/api/challenges', async (req) => service.create(createChallenge.parse(req.body), admin(req)));
  api.get('/api/challenges/:id', async (req) => {
    const { before } = z.object({ before: z.coerce.number().int().positive().optional() }).strict().parse(req.query);
    admin(req);
    return { ...service.view(id(req), before), linked_question: challengeQuestion(d.db, id(req)) ?? null };
  });
  api.get('/api/challenges/:id/questions', async (req) => {
    admin(req);
    return { questions: questionChoices(d.db, id(req)) };
  });
  api.put('/api/challenges/:id/question', async (req) => {
    const b = z.object({ revision: z.number().int().positive(), question_id: key.nullable() }).strict().parse(req.body);
    return linkChallengeQuestion(d.db, id(req), b.revision, b.question_id, admin(req));
  });
  api.post('/api/challenges/:id/answer', async (req) => {
    const operator = admin(req);
    const b = z
      .object({
        revision: z.number().int().positive(),
        question_id: key,
        options_version: z.number().int().positive(),
        design: z.object({ key, rev: z.number().int().positive(), verdict: z.enum(['accept', 'reject']) }).strict().optional(),
        option: z.string().max(8).optional(),
        text: z.string().max(4000).optional(),
      })
      .strict()
      .parse(req.body);
    if (!d.decisions) throw new KeyError('invalid_state', 'Questions are unavailable.');
    await d.decisions.answer(
      b.question_id,
      { option: b.option, text: b.text, options_version: b.options_version, reject: b.design?.verdict === 'reject' },
      operator,
      { id: id(req), revision: b.revision, design: b.design },
    );
    return service.view(id(req));
  });
  api.patch('/api/challenges/:id', async (req) => service.update(id(req), editChallenge.parse(req.body), admin(req)));
  api.post('/api/challenges/:id/messages', async (req) =>
    service.postMessage(id(req), challengeMessage.parse(req.body).text, admin(req)),
  );
}
