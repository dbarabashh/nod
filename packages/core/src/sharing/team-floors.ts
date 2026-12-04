import { bytesOf, isIdentityHex, textOf } from '../crypto/index.ts';
import { field } from '../meetings/field.ts';
import type { SignedAccessRecord } from './access-list.ts';
import { clockSlackMs, type DeviceFeatures } from './features.ts';

// A floor is a post-quantum rotation a person's device has seen in a team's
// list (0005): `<vault id>:<record id>` in the shares list and features
// files, and in a pairing offer a 16-byte vault id followed by a 16-byte
// prefix of the record id, both hex, to fit the 4 KiB older builds read.
const floorPattern = /^([0-9a-f]{32}):([0-9a-f]{64})$/;
const pairingFloorPattern = /^[0-9a-f]{64}$/;
const vaultIdHexLength = 32;
export const maxPairingFloors = 64;

export type VaultFloors = { records: string[]; prefixes: string[] };

// The records whose key change took the list to hybrid wraps only.
export function hybridOnlyRecords(records: SignedAccessRecord[]): string[] {
  return records
    .filter((record) => {
      const { body } = record;
      switch (body.type) {
        case 'keyChange':
        case 'accountsRemove':
          return body.keyChange.hybridOnly === true;
        case 'permissionChanges':
        case 'inviteRevoke':
          return body.keyChange?.hybridOnly === true;
        default:
          return false;
      }
    })
    .map((record) => record.id);
}

export function isPairingFloor(value: unknown): value is string {
  return typeof value === 'string' && pairingFloorPattern.test(value);
}

export function pairingFloorOf(floor: {
  vaultId: string;
  recordId: string;
}): string {
  return `${floor.vaultId}${floor.recordId.slice(0, vaultIdHexLength)}`;
}

// What a device knows a team's list must contain: whole record ids from its
// shares list and other devices' features files, and prefixes from the
// offer it was paired with.
export function floorsOf(
  vaultId: string,
  floors: string[],
  pairingFloors: string[],
): VaultFloors {
  const records = new Set<string>();
  for (const floor of floors) {
    const [, vault, record] = floorPattern.exec(floor) ?? [];
    if (vault === vaultId && record) {
      records.add(record);
    }
  }
  const prefixes = new Set(
    pairingFloors
      .filter((floor) => floor.slice(0, vaultIdHexLength) === vaultId)
      .map((floor) => floor.slice(vaultIdHexLength)),
  );
  return { records: [...records].sort(), prefixes: [...prefixes].sort() };
}

export function lacksFloor(
  records: SignedAccessRecord[],
  floors: VaultFloors,
): boolean {
  const ids = records.map((record) => record.id);
  return (
    floors.records.some((id) => !ids.includes(id)) ||
    floors.prefixes.some((prefix) => !ids.some((id) => id.startsWith(prefix)))
  );
}

// A device with no team state of its own (restored from the phrase, or
// paired by an offer without floors) appends nothing to a team until another
// of its person's devices has written a features file since it started,
// allowing five minutes for clocks, so it has that device's floors. With no
// other device that counts it trusts the list the relay serves, as a person
// restoring from paper does. A device that is itself waiting holds no team
// state to hand on, so its file doesn't count.
//
// `released`: another device answered, or the person forgot every other
// one; kept. `alone`: no other device and no team names this identity,
// so nothing to wait for, but a relay may only be hiding the folders for
// now; not kept. `confirm`: teams name this identity but no device that
// could answer is in sight, so only the person can say the others are gone.
export type RestoreRelease = 'released' | 'alone' | 'confirm' | 'waiting';

export function restoreRelease(input: {
  since: number;
  me: string;
  devices: string[];
  closed: Array<{ device: string; at: number }>;
  files: ReadonlyMap<string, DeviceFeatures>;
  namedInTeams: boolean;
}): RestoreRelease {
  const { since, me, devices, closed, files, namedInTeams } = input;
  const others = devices.filter((device) => {
    const file = files.get(device);
    if (device === me || file?.left) {
      return false;
    }
    const closings = closed
      .filter((entry) => entry.device === device)
      .map((entry) => entry.at);
    return (
      closings.length === 0 ||
      (file !== undefined && file.at > Math.max(...closings) + clockSlackMs)
    );
  });
  // Forgetting is recorded in the person's own shares list; a farewell file
  // is one a relay could replay, so it alone never ends the wait for good.
  if (
    others.length === 0 &&
    devices.some(
      (device) =>
        device !== me && closed.some((entry) => entry.device === device),
    )
  ) {
    return 'released';
  }
  const answering = others.filter(
    (device) => files.get(device)?.waiting === undefined,
  );
  if (answering.length === 0) {
    return namedInTeams ? 'confirm' : 'alone';
  }
  return answering.some(
    (device) => (files.get(device)?.at ?? -1) >= since - clockSlackMs,
  )
    ? 'released'
    : 'waiting';
}

// What a device keeps of sharing that never leaves it: when it started
// waiting as a restored device, the floors its pairing offer carried, the
// teams whose notes it must seal again after dropping a list, when each
// one-to-one share last warned of an older build, and the teams it made or
// joined while waiting, which hold nothing it could have missed, and the
// one-to-one shares it stopped without yet saying so in the shared vault.
export type LocalSharingState = {
  waitingSince: number | null;
  pairingFloors: string[];
  reseal: string[];
  warnedAt: Record<string, number>;
  created: string[];
  pendingStops: string[];
};

export function emptyLocalState(): LocalSharingState {
  return {
    waitingSince: null,
    pairingFloors: [],
    reseal: [],
    warnedAt: {},
    created: [],
    pendingStops: [],
  };
}

export function encodeLocalState(state: LocalSharingState): Uint8Array {
  return bytesOf(JSON.stringify({ schema: 1, ...state }));
}

const isVaultHex = (id: string) => /^[0-9a-f]{32}$/.test(id);

function timeOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function stringsOf(value: unknown, valid: (item: string) => boolean) {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string => typeof item === 'string' && valid(item),
      )
    : [];
}

// A file that doesn't parse reads as empty: waiting is only ever started by
// the app naming a restore, never inferred.
export function parseLocalState(plain: Uint8Array): LocalSharingState {
  let raw: unknown;
  try {
    raw = JSON.parse(textOf(plain));
  } catch {
    return emptyLocalState();
  }
  if (typeof raw !== 'object' || raw === null || field(raw, 'schema') !== 1) {
    return emptyLocalState();
  }
  const warned = field(raw, 'warnedAt');
  const warnedAt: Record<string, number> = {};
  if (typeof warned === 'object' && warned !== null) {
    for (const [peer, at] of Object.entries(warned)) {
      const time = timeOf(at);
      if (isIdentityHex(peer) && time !== null) {
        warnedAt[peer] = time;
      }
    }
  }
  const waiting = field(raw, 'waitingSince');
  return {
    waitingSince: timeOf(waiting),
    pairingFloors: stringsOf(field(raw, 'pairingFloors'), isPairingFloor),
    reseal: stringsOf(field(raw, 'reseal'), isVaultHex),
    warnedAt,
    created: stringsOf(field(raw, 'created'), isVaultHex),
    pendingStops: stringsOf(field(raw, 'pendingStops'), isIdentityHex),
  };
}
