import type { FastifyBaseLogger } from 'fastify';
import type { DatabaseService } from './database.js';
import type { MatchingService } from './matching.js';
import { contentHash, ownerKey } from './reconciliation.js';

/** What was removed when an account deleted its data. Counts only. */
export interface DeletedData {
  /** Knowledge only this account had sent: deleted. */
  nodesDeleted: number;
  relationshipsDeleted: number;
  /** Knowledge other accounts sent too (a shared skill, a company): it stays, without this account as an owner. */
  nodesKept: number;
  devices: number;
  matches: number;
  meetups: number;
  meetings: number;
}

// What stays of a Person that other people's phones also sent (they met this person): what names them, nothing more.
const KEPT_OF_A_MET_PERSON = new Set(['name', 'key']);

/**
 * Deletes everything Big Brain holds about one account, at that person's own request: their knowledge, their
 * matches and chats, their place at meetup tables, the meetings they registered and their devices. The account
 * record itself is kept (who signed in, not what they shared). Knowledge that other accounts sent as well is kept
 * for them. Nothing on anyone's phone is touched.
 */
export class AccountService {
  constructor(
    private readonly db: DatabaseService,
    private readonly matching: MatchingService,
    private readonly brainId: string,
    private readonly log: FastifyBaseLogger,
  ) {}

  async deleteMyData(uid: string): Promise<DeletedData> {
    // Matches, chats, logs, the MATCHED_WITH links, meetup places and the agent's verdicts. This needs the account
    // and its Person to still be there, so it runs first.
    const forgotten = await this.matching.forget(uid);
    const owner = ownerKey(uid);

    const graph = await this.db.write('account.delete', async (tx) => {
      const account = await tx.one<{ personId: string | null }>('MATCH (u:SystemUser {uid: $uid}) RETURN u.personId AS personId', { uid });

      // Relationships: the ones only this account sent go; the others lose this account as an owner.
      const rels = await tx.query<{ id: string; owners: string[] }>('MATCH (:Knowledge)-[r]->(:Knowledge) WHERE $owner IN r.bb_owners RETURN r.bb_id AS id, r.bb_owners AS owners', { owner });
      const soleRels = rels.filter((r) => r.owners.length === 1).map((r) => r.id);
      if (soleRels.length > 0) await tx.query('MATCH (:Knowledge)-[r]->(:Knowledge) WHERE r.bb_id IN $ids DELETE r', { ids: soleRels });
      for (const rel of rels.filter((r) => r.owners.length > 1)) {
        await tx.query('MATCH (:Knowledge)-[r]->(:Knowledge) WHERE r.bb_id = $id SET r.bb_owners = $owners', { id: rel.id, owners: rel.owners.filter((o) => o !== owner) });
      }

      // Nodes, the same way.
      const nodes = await tx.query<{ id: string; owners: string[] }>('MATCH (n:Knowledge) WHERE $owner IN n.bb_owners RETURN n.bb_id AS id, n.bb_owners AS owners', { owner });
      const soleNodes = nodes.filter((n) => n.owners.length === 1).map((n) => n.id);
      if (soleNodes.length > 0) await tx.query('MATCH (n:Knowledge) WHERE n.bb_id IN $ids DETACH DELETE n', { ids: soleNodes });
      const shared = nodes.filter((n) => n.owners.length > 1);
      for (const node of shared) {
        await tx.query('MATCH (n:Knowledge {bb_id: $id}) SET n.bb_owners = $owners', { id: node.id, owners: node.owners.filter((o) => o !== owner) });
      }
      // Their own Person can be shared: someone who met them sent it too, by name. Everything else they said about
      // themselves (headline, summary, email, links) is taken off it.
      if (account?.personId && shared.some((n) => n.id === account.personId)) {
        const person = await tx.one<{ labels: string[]; props: Record<string, unknown> }>('MATCH (p:Knowledge {bb_id: $id}) RETURN labels(p) AS labels, properties(p) AS props', {
          id: account.personId,
        });
        if (person) {
          const props = Object.fromEntries(Object.entries(person.props).filter(([key]) => key.startsWith('bb_') || KEPT_OF_A_MET_PERSON.has(key)));
          props.bb_hash = contentHash(person.labels, props);
          await tx.query('MATCH (p:Knowledge {bb_id: $id}) SET p = $props', { id: account.personId, props: props as never });
        }
      }

      // Meetings this account registered (with who joined them), and its own joins of other people's meetings.
      const meetings = await tx.query('MATCH (m:SystemMeeting {organiserUid: $uid}) RETURN m.meetingId AS id', { uid });
      await tx.query('MATCH (m:SystemMeeting {organiserUid: $uid}) DETACH DELETE m', { uid });
      await tx.query('MATCH (:SystemUser {uid: $uid})-[j:SYSTEM_JOINED]->(:SystemMeeting) DELETE j', { uid });

      // Conflicts recorded when this account's values differed from someone else's: they quote what it sent.
      await tx.query('MATCH (c:SystemFactConflict) WHERE c.owner = $owner DETACH DELETE c', { owner });

      // The phones, with their push tokens. The account record stays, without the link to a Person: it only says
      // that this sign-in exists and when it deleted its data.
      const devices = await tx.query('MATCH (:SystemUser {uid: $uid})-[:SYSTEM_OWNS]->(d:Device) RETURN d.deviceId AS id', { uid });
      await tx.query('MATCH (:SystemUser {uid: $uid})-[:SYSTEM_OWNS]->(d:Device) DETACH DELETE d', { uid });
      await tx.query('MATCH (u:SystemUser {uid: $uid}) REMOVE u.personId SET u.dataDeletedAt = $now', { uid, now: new Date().toISOString() });

      // The graph changed, so its version moves on, as after a push.
      if (rels.length + nodes.length > 0) {
        await tx.query('MATCH (v:SystemGraphVersion {brainId: $brainId}) SET v.version = v.version + 1, v.updatedAt = $now', { brainId: this.brainId, now: new Date().toISOString() });
      }
      return { nodesDeleted: soleNodes.length, relationshipsDeleted: soleRels.length, nodesKept: shared.length, devices: devices.length, meetings: meetings.length };
    });

    const deleted: DeletedData = { ...graph, matches: forgotten.matches, meetups: forgotten.meetups };
    // The account id is not logged: after this, nothing here should point at that person.
    this.log.info({ ...deleted }, 'An account deleted its data');
    return deleted;
  }
}
