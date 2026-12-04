import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { identityCard } from '../crypto/index.ts';
import type { Fetch, RelayResponse } from '../sync/relay.ts';
import {
  encodeAccessList,
  teamVaultIdOf,
  type SignedAccessRecord,
} from './access-list.ts';
import { replayAccessList } from './access-list-validator.ts';
import { listPage } from './relay/rules.ts';
import { ListWentBack, createTeamRelay } from './team-place.ts';
import {
  accountsAddRecord,
  rootRecord,
  testIdentities,
  type CurrentKey,
} from './testing/index.ts';

const { owner, admin, writer, reader, stranger } = testIdentities();

function team(): SignedAccessRecord[] {
  const root = rootRecord(owner, 1);
  const vaultId = teamVaultIdOf(root.record);
  const key: CurrentKey = { keyId: root.keyId, rootKey: root.rootKey };
  const records = [root.record];
  for (const [index, person] of [admin, writer, reader, stranger].entries()) {
    const replayed = replayAccessList(vaultId, records);
    assert.ok(replayed.ok);
    records.push(
      accountsAddRecord(
        owner,
        replayed.state,
        key,
        [{ card: identityCard(person), role: 'reader' }],
        index + 2,
      ),
    );
  }
  return records;
}

function answer(
  status: number,
  body: Uint8Array | string,
  headers: Record<string, string> = {},
): RelayResponse {
  const bytes =
    typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const response = new Response(status === 304 ? null : Buffer.from(bytes), {
    status,
    headers,
  });
  return {
    status,
    ok: response.ok,
    headers: response.headers,
    body: response.body,
    arrayBuffer: () => response.arrayBuffer(),
  };
}

// A relay that serves the list in pages of at most `pageBytes`, through the
// relays' own paging.
function relay(options: {
  records: () => SignedAccessRecord[];
  pageBytes: number;
  features?: string[] | null;
}) {
  const asked: string[] = [];
  const fetch: Fetch = async (url) => {
    const parsed = new URL(url);
    asked.push(`${parsed.pathname.split('/').pop()}${parsed.search}`);
    if (parsed.pathname === '/v1/features') {
      return options.features === null
        ? answer(404, '')
        : answer(
            200,
            JSON.stringify({ features: options.features ?? ['list-pages'] }),
          );
    }
    const after = parsed.searchParams.get('after');
    if (after === null) {
      return answer(200, encodeAccessList(options.records()));
    }
    const page = listPage(options.records(), after, options.pageBytes);
    if (!page) {
      return answer(404, '');
    }
    const body = page.body;
    return answer(200, body, {
      'nod-list-last': page.last,
      'nod-list-more': page.more ? '1' : '0',
    });
  };
  return { fetch, asked };
}

function vaultOf(records: SignedAccessRecord[]): string {
  const root = records[0];
  assert.ok(root);
  return teamVaultIdOf(root);
}

const placeOf = (fetch: Fetch, records: SignedAccessRecord[]) =>
  createTeamRelay({
    url: 'https://relay.example.org/',
    vaultId: vaultOf(records),
    identity: owner,
    fetch,
    now: () => 1,
  });

describe('reading a team list in pages', () => {
  it('reads every page, then only what follows the last record it read', async () => {
    const records = team();
    let served = records.slice(0, 4);
    const { fetch, asked } = relay({ records: () => served, pageBytes: 1000 });
    const place = placeOf(fetch, records);
    const first = await place.list.read();
    assert.deepEqual(
      first.map((record) => record.id),
      records.slice(0, 4).map((record) => record.id),
    );
    const pages = asked.filter((path) => path.startsWith('acl?after='));
    assert.ok(pages.length > 1);
    assert.equal(pages[0], 'acl?after=');
    served = records;
    asked.length = 0;
    const second = await place.list.read();
    assert.deepEqual(
      second.map((record) => record.id),
      records.map((record) => record.id),
    );
    assert.deepEqual(asked, [`acl?after=${records[3]?.id}`]);
  });

  it('calls a list that lost the record it read after a list that went back', async () => {
    const records = team();
    let served = records;
    const { fetch } = relay({ records: () => served, pageBytes: 1 << 20 });
    const place = placeOf(fetch, records);
    await place.list.read();
    served = records.slice(0, 2);
    await assert.rejects(place.list.read(), ListWentBack);
  });

  it('refuses a page whose records don’t follow the last one read', async () => {
    const records = team();
    const skipped = records.filter((_, index) => index !== 2);
    const { fetch } = relay({ records: () => skipped, pageBytes: 1 << 20 });
    const place = placeOf(fetch, records);
    await assert.rejects(place.list.read(), /could not be read/);
  });

  it('reads the whole list from a relay that doesn’t offer pages', async () => {
    const records = team();
    const { fetch, asked } = relay({
      records: () => records,
      pageBytes: 1,
      features: null,
    });
    const place = placeOf(fetch, records);
    assert.equal((await place.list.read()).length, records.length);
    assert.deepEqual(await place.features(), []);
    assert.deepEqual(asked, ['features', 'acl']);
  });
});
