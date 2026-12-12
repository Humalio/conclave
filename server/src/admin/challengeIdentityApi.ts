import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor } from '../audit/audit.js';
import type { TeamsDeps } from './teams.js';
import { providerSetup, providerUpdate, setChallengeProvider } from '../teams/challengeIdentity.js';
import { KeyError } from '../keys/keys.js';

export function registerChallengeIdentityApi(
  api: FastifyInstance,
  d: TeamsDeps,
  actor: (req: FastifyRequest) => Actor,
) {
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  api.get('/api/agents/:id/challenge-provider', async (req) => providerSetup(d.db, id(req)));
  api.put('/api/agents/:id/challenge-provider', async (req) => {
    const operator = actor(req);
    if (operator.kind !== 'admin' || operator.role === 'member' || !operator.id)
      throw new KeyError('denied', 'Operator access required.');
    return setChallengeProvider(d.db, id(req), providerUpdate.parse(req.body), operator.id);
  });
}
