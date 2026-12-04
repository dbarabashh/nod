import { bytesOf, textOf } from '../crypto/index.ts';
import { field } from '../meetings/field.ts';

// What this build reads (0005). A name is never reused for another format.
export const featureNames = ['card:v2', 'wrap:v2', 'one-to-one:v2'];

export const featuresMaxAgeMs = 30 * 24 * 60 * 60 * 1000;
export const featuresRewriteMs = 7 * 24 * 60 * 60 * 1000;
export const featuresQuietMs = 7 * 24 * 60 * 60 * 1000;
// A device restates itself in a shared vault every week, so an older
// statement is one a relay may be replaying in place of a newer one that
// reads less; past a week and a day it no longer counts.
export const statementMaxAgeMs = featuresRewriteMs + 24 * 60 * 60 * 1000;
export const clockSlackMs = 5 * 60 * 1000;

const namePattern = /^[a-z0-9-]{1,32}:v[0-9]{1,4}$/;
const floorPattern = /^[0-9a-f]{32}:[0-9a-f]{64}$/;
const maxNames = 64;
// About 100 bytes each, so a file stays under the relay's 64 KiB.
const maxFloors = 512;

// What one device of a person reads, in their own vault. The time is inside
// the sealed file, so a relay can't make an old device look active.
export type DeviceFeatures = {
  reads: string[];
  floors: string[];
  at: number;
  // Written once by a device leaving the vault, in place of deleting its
  // file: a missing file is one a relay may be hiding.
  left?: true;
  // Since when the device waits as a restored one for another device's
  // newer file; older files have no such field.
  waiting?: number;
};

// What a person reads, as one of their devices states it in a shared vault.
export type PersonFeatures = { reads: string[]; at: number };

function stringsOf(
  raw: unknown,
  pattern: RegExp,
  max: number,
): string[] | null {
  if (!Array.isArray(raw) || raw.length > max) {
    return null;
  }
  const strings = raw.filter(
    (item): item is string => typeof item === 'string' && pattern.test(item),
  );
  return strings.length === raw.length ? [...new Set(strings)].sort() : null;
}

function timeOf(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0
    ? raw
    : null;
}

function jsonOf(plain: Uint8Array): unknown {
  try {
    return JSON.parse(textOf(plain));
  } catch {
    return null;
  }
}

export function encodeDeviceFeatures(features: DeviceFeatures): Uint8Array {
  return bytesOf(
    JSON.stringify({
      schema: 1,
      reads: [...new Set(features.reads)].sort(),
      floors: [...new Set(features.floors)].sort(),
      at: features.at,
      ...(features.left ? { left: true } : {}),
      ...(features.waiting === undefined ? {} : { waiting: features.waiting }),
    }),
  );
}

// Anything else a file holds is ignored, so a later schema can add to it.
export function parseDeviceFeatures(plain: Uint8Array): DeviceFeatures | null {
  const raw = jsonOf(plain);
  if (typeof raw !== 'object' || raw === null || field(raw, 'schema') !== 1) {
    return null;
  }
  const reads = stringsOf(field(raw, 'reads'), namePattern, maxNames);
  const floors = stringsOf(field(raw, 'floors'), floorPattern, maxFloors);
  const at = timeOf(field(raw, 'at'));
  if (!reads || !floors || at === null) {
    return null;
  }
  const waiting = timeOf(field(raw, 'waiting'));
  const parsed: DeviceFeatures = { reads, floors, at };
  if (field(raw, 'left') === true) {
    parsed.left = true;
  }
  if (waiting !== null) {
    parsed.waiting = waiting;
  }
  return parsed;
}

export function encodePersonFeatures(features: PersonFeatures): Uint8Array {
  return bytesOf(
    JSON.stringify({
      schema: 1,
      reads: [...new Set(features.reads)].sort(),
      at: features.at,
    }),
  );
}

export function parsePersonFeatures(plain: Uint8Array): PersonFeatures | null {
  const raw = jsonOf(plain);
  if (typeof raw !== 'object' || raw === null || field(raw, 'schema') !== 1) {
    return null;
  }
  const reads = stringsOf(field(raw, 'reads'), namePattern, maxNames);
  const at = timeOf(field(raw, 'at'));
  return reads && at !== null ? { reads, at } : null;
}

export function featuresContext(vaultId: string, deviceId: string): string {
  return `features:${vaultId}:${deviceId}`;
}

export function sharedFeaturesContext(
  vaultId: string,
  deviceId: string,
): string {
  return `nod:features:v2:${vaultId}:${deviceId}`;
}

export { featuresPath as featuresPathOf } from '../sync/layout.ts';

const featuresFile = /^devices\/([A-Za-z0-9_-]{1,64})\/features\.bin$/;

export function parseFeaturesPath(path: string): string | null {
  return featuresFile.exec(path)?.[1] ?? null;
}

function intersect(lists: string[][]): string[] {
  const [first, ...rest] = lists;
  return first
    ? first.filter((name) => rest.every((list) => list.includes(name))).sort()
    : [];
}

// A time ahead of this device's clock by more than the slack is ignored:
// one written on a wrong clock can't stand forever.
function fresh(
  at: number,
  now: number,
  maxAge: number = featuresMaxAgeMs,
): boolean {
  return at <= now + clockSlackMs && now - at <= maxAge;
}

// What a person reads, from their own vault: the intersection over every
// device that counts. A device counts while it is in `devices`, its newest
// features file doesn't say it left, and it hasn't closed since that file
// was written; one whose file is missing,
// stale or from a clock ahead reads nothing, so a build from before 0005,
// which never writes one, holds its person back.
export function personReads(input: {
  devices: string[];
  closed: Array<{ device: string; at: number }>;
  files: ReadonlyMap<string, DeviceFeatures>;
  // When a file that proves a device's folder last changed, as the place
  // says. A place can only make a closed device count again with it, which
  // holds its person back; it is how a forgotten device that is still in use,
  // on a build that writes no features file, comes back (0001).
  proofs?: ReadonlyMap<string, number>;
  now: number;
}): string[] {
  const { devices, closed, files, now } = input;
  const counted = devices.filter((device) => {
    const file = files.get(device);
    if (file?.left) {
      // A farewell a place serves again after the device came back holds
      // only until a file in its folder shows it is in use.
      return (input.proofs?.get(device) ?? -1) > file.at + clockSlackMs;
    }
    const closings = closed
      .filter((entry) => entry.device === device)
      .map((entry) => entry.at);
    if (closings.length === 0) {
      return true;
    }
    const latest = Math.max(...closings) + clockSlackMs;
    const written = files.get(device)?.at;
    const proved = input.proofs?.get(device);
    return (
      (written !== undefined &&
        written <= now + clockSlackMs &&
        written > latest) ||
      (proved !== undefined && proved > latest)
    );
  });
  return intersect(
    counted.map((device) => {
      const file = files.get(device);
      return file && fresh(file.at, now) ? file.reads : [];
    }),
  );
}

// When a device folder last appeared, leaving out times a clock running
// ahead wrote, which would otherwise hold every statement back until then.
export function newestDeviceAt(
  seen: Array<{ device: string; at: number }>,
  now: number,
): number {
  return Math.max(
    0,
    ...seen.map(({ at }) => at).filter((at) => at <= now + clockSlackMs),
  );
}

// A statement that reads less than the last one goes out at once; one that
// reads more waits until no new device has appeared in the person's vault
// for `quietMs`, so a phone paired a moment ago has time to show up.
export function nextStatement(input: {
  last: string[] | null;
  computed: string[];
  newestDeviceAt: number;
  now: number;
  quietMs: number;
}): string[] {
  const { last, computed, newestDeviceAt, now, quietMs } = input;
  if (last === null) {
    return now - newestDeviceAt >= quietMs ? computed : [];
  }
  const widens = computed.some((name) => !last.includes(name));
  if (!widens) {
    return computed;
  }
  return now - newestDeviceAt >= quietMs
    ? computed
    : intersect([last, computed]);
}

// What a person reads in a shared vault: the intersection of all their
// devices' statements there from the last week and a day.
export function memberReads(
  statements: PersonFeatures[],
  now: number,
): string[] {
  const live = statements.filter((statement) =>
    fresh(statement.at, now, statementMaxAgeMs),
  );
  return live.length === 0 ? [] : intersect(live.map((s) => s.reads));
}

// Whether a shared vault may use a format: every member the list names (in
// a team, not pending invites or requests), or both people one to one, read
// it. Who it waits for is what the app shows.
export function vaultReads(
  feature: string,
  members: string[],
  statements: ReadonlyMap<string, PersonFeatures[]>,
  now: number,
): { ready: boolean; waitingFor: string[] } {
  const waitingFor = members.filter(
    (member) =>
      !memberReads(statements.get(member) ?? [], now).includes(feature),
  );
  return { ready: members.length > 0 && waitingFor.length === 0, waitingFor };
}
