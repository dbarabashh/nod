import { bytesOf, textOf, type Identity } from '../crypto/index.ts';
import {
  createRelayRequester,
  readBody,
  relayTransportOver,
  type Fetch,
  type RelayResponse,
} from '../sync/relay.ts';
import { RequestRefused, type Transport } from '../sync/transport.ts';
import {
  isJoinRecord,
  parseAccessRecord,
  recordJson,
  signedButUnknown,
  teamVaultIdOf,
  type SignedAccessRecord,
} from './access-list.ts';
import { replayAccessList, roleOf } from './access-list-validator.ts';
import { signRelayRequest } from '../crypto/relay-request.ts';
import type { JoinLink } from './invite.ts';

export type JoinStatus = 'pending' | 'accepted' | 'declined' | 'unknown';

// Where a team's access list is kept and appended to: the relay's `/acl`
// route.
export type AccessListPlace = {
  read: () => Promise<SignedAccessRecord[]>;
  // Refuses with `HeadMoved` when the list grew since the record was made.
  append: (record: SignedAccessRecord) => Promise<void>;
};

export class HeadMoved extends Error {}

// The relay no longer holds a record this device read from it.
export class ListWentBack extends Error {}

// The relay refuses the list to an identity its team no longer lists.
export class NotAMember extends Error {}

// A team vault at one place: its files, its list, and what only a relay
// does (join requests by outsiders, invite files).
export type TeamPlace = {
  transport: Transport;
  list: AccessListPlace;
  // What the place accepts beyond 0003 (0005): empty for a relay from
  // before it.
  features: () => Promise<string[]>;
  status: (recordId: string) => Promise<JoinStatus>;
  putInvite: (fileId: string, sealed: Uint8Array) => Promise<void>;
};

// A post-quantum key change for a team at the relay's 500 members is about
// 830 KB; the list holds room for dozens of them (0005).
const maxListBytes = 32 * 1024 * 1024;
const maxStatusBytes = 1024;
export const maxInviteFileBytes = 8 * 1024;
export const maxRecordBytes = 1024 * 1024;

// Carries the records read before the one this build doesn't know, so the
// caller can tell a newer list from one a relay cut back to a point where a
// past member signed something made up.
export const maxListPageBytes = 2 * 1024 * 1024;
export const listLastHeader = 'nod-list-last';
export const listMoreHeader = 'nod-list-more';
const maxFeaturesAnswerBytes = 4 * 1024;

export class NeedsNewerBuild extends Error {
  readonly readable: SignedAccessRecord[];

  constructor(message: string, readable: SignedAccessRecord[]) {
    super(message);
    this.readable = readable;
  }
}

// `before` is what earlier pages held, so a record from a newer build is
// judged against the whole list read so far.
export function parseTeamList(
  data: Uint8Array,
  before: SignedAccessRecord[] = [],
): SignedAccessRecord[] {
  let raw: unknown;
  try {
    raw = JSON.parse(textOf(data));
  } catch {
    throw new Error('The team’s list could not be read');
  }
  if (!Array.isArray(raw)) {
    throw new Error('The team’s list could not be read');
  }
  const records: SignedAccessRecord[] = [];
  for (const item of raw) {
    const record = parseAccessRecord(item);
    if (!record) {
      throw newerBuildWrote([...before, ...records], item)
        ? new NeedsNewerBuild(
            'This team uses a newer version of Nod. Update Nod to open it.',
            [...before, ...records],
          )
        : new Error('The team’s list could not be read');
    }
    records.push(record);
  }
  return records;
}

// Only a member's signed record, right after the records this build read,
// says a newer build is needed; anything else a relay could have made up to
// keep someone from noticing a broken list.
function newerBuildWrote(before: SignedAccessRecord[], item: unknown): boolean {
  const unknown = signedButUnknown(item);
  const root = before[0];
  if (!unknown || !root || unknown.prev !== (before.at(-1)?.id ?? null)) {
    return false;
  }
  const replayed = replayAccessList(teamVaultIdOf(root), before);
  return replayed.ok && roleOf(replayed.state, unknown.author) !== null;
}

function statusOf(data: Uint8Array): JoinStatus {
  try {
    const raw: unknown = JSON.parse(textOf(data));
    const status =
      typeof raw === 'object' && raw !== null
        ? Reflect.get(raw, 'status')
        : null;
    return status === 'pending' ||
      status === 'accepted' ||
      status === 'declined'
      ? status
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

// A team vault on a relay: every request signed by this identity, the list
// at `/acl`, join outcomes at `/acl/<record>` and invite files at
// `/invites/<file>`.
export function createTeamRelay(options: {
  url: string;
  vaultId: string;
  identity: Identity;
  fetch: Fetch;
  now?: () => number;
}): TeamPlace {
  const now = options.now ?? (() => Date.now());
  const requester = createRelayRequester({
    url: options.url,
    vaultId: options.vaultId,
    fetch: options.fetch,
    now,
    authorization: {
      kind: 'identity',
      sign: (request) =>
        signRelayRequest(
          options.identity,
          {
            host: requester.base.host,
            method: request.method,
            path: request.path,
            vaultId: options.vaultId,
            body: request.body,
          },
          now(),
        ),
    },
  });
  const { vaultUrl, request } = requester;
  const aclUrl = `${vaultUrl}/acl`;
  let known: { version: string; records: SignedAccessRecord[] } | null = null;
  let accepted: string[] | null = null;
  let paged: SignedAccessRecord[] = [];

  const features = async (): Promise<string[]> => {
    accepted ??= await relayFeatures(requester.base, options.fetch);
    return accepted;
  };

  const asMember = async (url: string): Promise<RelayResponse> => {
    try {
      return await request(url, { method: 'GET' });
    } catch (failure) {
      throw failure instanceof RequestRefused && failure.status === 403
        ? new NotAMember('The team no longer lists this identity')
        : failure;
    }
  };

  // Each page asks for what follows the last record read, and must follow
  // it: a join follows nothing, every other record names the one before.
  // The list is returned only once a page says nothing more follows.
  const readPages = async (): Promise<SignedAccessRecord[]> => {
    const records = [...paged];
    let size = 0;
    for (;;) {
      const after = records.at(-1)?.id ?? '';
      const response = await asMember(
        `${aclUrl}?after=${encodeURIComponent(after)}`,
      );
      if (response.status === 404) {
        paged = [];
        throw after === ''
          ? new Error('The team isn’t on this relay')
          : new ListWentBack('The relay no longer holds the team’s list');
      }
      const body = await readBody(response, maxListPageBytes);
      size += body.length;
      if (size > maxListBytes) {
        throw new Error('The team’s list is larger than Nod reads');
      }
      const page = parseTeamList(body, records);
      for (const record of page) {
        const follows =
          record.prev === (records.at(-1)?.id ?? null) ||
          (isJoinRecord(record) && record.prev === null);
        if (!follows) {
          throw new Error('The team’s list could not be read');
        }
        records.push(record);
      }
      const more = response.headers.get(listMoreHeader) === '1';
      if (response.headers.get(listLastHeader) !== (records.at(-1)?.id ?? '')) {
        throw new Error('The team’s list could not be read');
      }
      if (!more) {
        paged = records;
        return records;
      }
      if (page.length === 0) {
        throw new Error('The team’s list could not be read');
      }
    }
  };

  return {
    transport: relayTransportOver(requester),
    features,
    list: {
      read: async () => {
        if ((await features()).includes('list-pages')) {
          return readPages();
        }
        let response: RelayResponse;
        try {
          response = await request(
            aclUrl,
            {
              method: 'GET',
              headers: known ? { 'if-none-match': known.version } : {},
            },
            known !== null,
          );
        } catch (failure) {
          throw failure instanceof RequestRefused && failure.status === 403
            ? new NotAMember('The team no longer lists this identity')
            : failure;
        }
        if (response.status === 304 && known) {
          return known.records;
        }
        if (response.status === 404) {
          throw new Error('The team isn’t on this relay');
        }
        const records = parseTeamList(await readBody(response, maxListBytes));
        const version = response.headers.get('etag');
        known = version ? { version, records } : null;
        return records;
      },
      append: async (record) => {
        try {
          await request(aclUrl, {
            method: 'PUT',
            body: new Uint8Array(bytesOf(JSON.stringify(recordJson(record)))),
          });
        } catch (failure) {
          throw failure instanceof RequestRefused && failure.status === 409
            ? new HeadMoved('The team’s list changed; trying again')
            : failure;
        }
      },
    },
    status: async (recordId) => {
      const response = await request(
        `${aclUrl}/${encodeURIComponent(recordId)}`,
        { method: 'GET' },
      );
      return response.status === 404
        ? 'unknown'
        : statusOf(await readBody(response, maxStatusBytes));
    },
    putInvite: async (fileId, sealed) => {
      await request(`${vaultUrl}/invites/${encodeURIComponent(fileId)}`, {
        method: 'PUT',
        body: new Uint8Array(sealed),
      });
    },
  };
}

// Anyone with the link fetches the invite file: it opens only with the key
// the link carries, so the relay hands it out without a signature.
export async function fetchInviteFile(
  link: JoinLink,
  fetch: Fetch,
  now?: () => number,
): Promise<Uint8Array | null> {
  const { vaultUrl, request } = createRelayRequester({
    url: link.host,
    vaultId: link.vaultId,
    authorization: null,
    fetch,
    now,
  });
  const response = await request(
    `${vaultUrl}/invites/${encodeURIComponent(link.fileId)}`,
    { method: 'GET' },
  );
  return response.status === 404
    ? null
    : readBody(response, maxInviteFileBytes);
}

// A relay from before 0005 answers 404 here, and one that can't be reached
// is asked again next time.
async function relayFeatures(base: URL, fetch: Fetch): Promise<string[]> {
  const url = new URL(
    'v1/features',
    base.href.endsWith('/') ? base : `${base.href}/`,
  ).href;
  const response = await fetch(url, {
    method: 'GET',
    headers: {},
    redirect: 'error',
  });
  if (!response.ok) {
    return [];
  }
  try {
    const raw: unknown = JSON.parse(
      textOf(await readBody(response, maxFeaturesAnswerBytes)),
    );
    const listed =
      typeof raw === 'object' && raw !== null
        ? Reflect.get(raw, 'features')
        : null;
    return Array.isArray(listed)
      ? listed.filter((name): name is string => typeof name === 'string')
      : [];
  } catch {
    return [];
  }
}
