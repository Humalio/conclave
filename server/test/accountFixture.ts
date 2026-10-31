import type { Db } from '../src/db/db.js';

export interface AccountFixture {
  collection: string;
  grant(db: Db, user: string, project: string, components: string[], folders: string[]): void;
  removeGrant(db: Db, user: string, project: string): void;
  makeTeammate(db: Db, user: string): void;
  invitePc(db: Db, team: string, pc: string): void;
}

const unavailable = (): never => { throw new Error('Account fixture requires its module overlay'); };
export const accountFixture: AccountFixture = {
  get collection() { return unavailable(); }, grant: unavailable, removeGrant: unavailable, makeTeammate: unavailable, invitePc: unavailable,
};
