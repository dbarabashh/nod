import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  checksums,
  compareAssets,
  macFeedBase,
  macFeeds,
  releaseAssets,
  releaseManifest,
} from './assets.ts';

const base = 'https://github.com/owner/repo/releases';

const complete = [
  'Nod-darwin-arm64-1.2.0.zip',
  'Nod-1.2.0-arm64.dmg',
  'Nod-darwin-x64-1.2.0.zip',
  'Nod-1.2.0-x64.dmg',
  'Nod.ico',
  'RELEASES',
  'nod_desktop-1.2.0-full.nupkg',
  'Nod-1.2.0-Setup.exe',
  'nod-desktop_1.2.0_amd64.deb',
  'nod-desktop_1.2.0_arm64.deb',
  'nod-desktop-1.2.0-1.x86_64.rpm',
  'nod-desktop-1.2.0-1.arm64.rpm',
];

describe('releaseAssets', () => {
  it('names every installer the workflow builds', () => {
    assert.deepEqual(releaseAssets('Nod', 'nod-desktop', '1.2.0'), complete);
  });
});

describe('compareAssets', () => {
  const expected = releaseAssets('Nod', 'nod-desktop', '1.2.0');

  it('accepts a release with every installer and nothing else', () => {
    assert.deepEqual(compareAssets(complete, expected), {
      missing: [],
      unexpected: [],
    });
  });

  it('names what a failed build left out and what a build added', () => {
    assert.deepEqual(
      compareAssets(
        [
          ...complete.filter(
            (file) =>
              file !== 'Nod-darwin-x64-1.2.0.zip' && file !== 'RELEASES',
          ),
          'a stray.txt',
          'Nod-1.1.0-arm64.dmg',
        ],
        expected,
      ),
      {
        missing: ['Nod-darwin-x64-1.2.0.zip', 'RELEASES'],
        unexpected: ['a stray.txt', 'Nod-1.1.0-arm64.dmg'],
      },
    );
  });
});

describe('macFeeds', () => {
  it('writes a Squirrel.Mac feed per architecture that downloads from its own release', () => {
    const feeds = macFeeds({
      base,
      tag: 'desktop-test-v1.2.0',
      productName: 'Nod',
      version: '1.2.0',
      notes: '- Faster.',
      publishedAt: '2026-10-27T10:00:00.000Z',
    });
    assert.deepEqual(
      [...feeds.keys()],
      ['RELEASES-darwin-arm64.json', 'RELEASES-darwin-x64.json'],
    );
    assert.deepEqual(JSON.parse(feeds.get('RELEASES-darwin-x64.json') ?? ''), {
      currentRelease: '1.2.0',
      releases: [
        {
          version: '1.2.0',
          updateTo: {
            version: '1.2.0',
            name: 'Nod 1.2.0',
            notes: '- Faster.',
            pub_date: '2026-10-27T10:00:00.000Z',
            url: 'https://github.com/owner/repo/releases/download/desktop-test-v1.2.0/Nod-darwin-x64-1.2.0.zip',
          },
        },
      ],
    });
  });
});

describe('releaseManifest', () => {
  it('lists every file by name, with its size and hash', () => {
    assert.equal(
      releaseManifest(
        '1.2.0',
        'desktop-v1.2.0',
        new Map([
          ['b.zip', { size: 2, sha256: 'bb' }],
          ['RELEASES', { size: 1, sha256: 'aa' }],
        ]),
      ),
      `{
  "version": "1.2.0",
  "tag": "desktop-v1.2.0",
  "files": {
    "RELEASES": {
      "size": 1,
      "sha256": "aa"
    },
    "b.zip": {
      "size": 2,
      "sha256": "bb"
    }
  }
}
`,
    );
  });
});

describe('checksums', () => {
  it('lists files in sha256sum format, sorted by name', () => {
    assert.equal(
      checksums(
        new Map([
          ['b.zip', 'bb'],
          ['RELEASES', 'cc'],
          ['a.dmg', 'aa'],
        ]),
      ),
      'cc  RELEASES\naa  a.dmg\nbb  b.zip\n',
    );
  });
});

describe('macFeedBase', () => {
  it('keeps the repository’s own address when nothing else is set', () => {
    assert.equal(macFeedBase(base, undefined), base);
    assert.equal(macFeedBase(base, ''), base);
  });

  it('uses the repository’s earlier name', () => {
    assert.equal(
      macFeedBase(base, 'https://github.com/owner/old-repo/releases'),
      'https://github.com/owner/old-repo/releases',
    );
  });

  it('refuses another owner or a mistyped address', () => {
    for (const earlier of [
      'https://github.com/other/old-repo/releases',
      'https://github.com/owner/old-repo',
      'https://github.com/owner/old-repo/releases/',
      'https://example.com/owner/old-repo/releases',
    ]) {
      assert.throws(() => macFeedBase(base, earlier), /NOD_MAC_FEED_URL/);
    }
  });
});
