import {
  farewellFile,
  parseFeaturesPath,
  type SuccessorCards,
} from '@nod/core/sharing';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { DocumentState } from '@nod/core/meetings';
import {
  fileKeyOf,
  identityCard,
  identityCardV2,
  identityOf,
  keyFromRecoveryPhrase,
  randomKey,
  recoveryPhrase,
  relayToken,
  vaultCodeOf,
  vaultIdOf,
} from '@nod/core/crypto';
import {
  assertPairingRelay,
  guardedRound,
  pausedMessage,
  type RoundOutcome,
  closedPath,
  composeEngines,
  createSyncEngine,
  devicesPrefix,
  parseMeetingPath,
  parseSharesPath,
  removePublishedFiles,
  sealClosedNotice,
  stillWaiting,
  Throttled,
  throttledMessage,
  type PairingOffer,
  type SyncEngine,
  type Transport,
} from '@nod/core/sync';
import type { SyncDevice, SyncState } from '../../shared/ipc.ts';
import type { MeetingStore } from '../meetings/store.ts';
import type { SharedPlace, SharingController } from '../sharing/controller.ts';
import { createFolderTransport } from './folder-transport.ts';
import { createRelayTransport, type Fetch } from '@nod/core/sync';
import type { PublishedLogs } from './published-log.ts';
import type {
  HandingOver,
  SyncSettings,
  TransportSettings,
  Vault,
} from './settings.ts';

const folderName = 'nod-sync';

type Connection = {
  transport: Transport;
  // Every kind of document in the vault, and the meetings on their own:
  // only a meeting can be the last copy of something.
  engine: SyncEngine;
  meetings: SyncEngine;
  checked: Map<string, string>;
};

// The place a vault syncs through, as the published log and the shared
// vaults name it.
function placeNameOf(transport: TransportSettings): string {
  return transport.kind === 'relay' ? transport.url : transport.folder;
}

const forgetBatch = 8;
const handOverRetryMs = 5 * 60 * 1000;
const handOverPending = 'Sharing is still moving to the new phrase.';

export type PhrasePreview = {
  vaultCode: string;
  switching: boolean;
  replacing: boolean;
  reachable: boolean;
  // How long the place that could be reached asked this device to wait.
  waitMs: number | null;
  devices: number | null;
  // Teams the phrase before this one managed are still being handed over;
  // switching now leaves them with it.
  handingOver: boolean;
};

export class UnreachableError extends Error {}

// The teams this identity manages whose list can't be read now, which a
// change of phrase can't hand over; empty when they couldn't be checked.
export class UnreachableTeamsError extends Error {
  readonly teams: string[];
  constructor(teams: string[]) {
    super(
      teams.length === 0
        ? 'The teams you manage couldn’t be checked, so the phrase wasn’t changed'
        : 'Some teams you manage can’t be reached, so the phrase wasn’t changed',
    );
    this.teams = teams;
  }
}

// Two messages shown together read as two sentences.
function sentences(...parts: Array<string | null>): string | null {
  const shown = parts.filter((part) => part !== null && part !== '');
  if (shown.length < 2) {
    return shown[0] ?? null;
  }
  return shown
    .map((part) => (/[.!?]$/.test(part ?? '') ? part : `${part}.`))
    .join(' ');
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

export type SyncController = ReturnType<typeof createSyncController>;

export function createSyncController(options: {
  settings: SyncSettings;
  publishedLogs?: PublishedLogs;
  store: Pick<MeetingStore, 'ids' | 'document' | 'merge' | 'isDeleted'>;
  onRemote: (state: DocumentState) => void;
  fetch: Fetch;
  newId: () => string;
  now: () => number;
  onChange: () => void;
  defaultRelay: string | null;
  sharing?: Pick<
    SharingController,
    | 'load'
    | 'sharesEngine'
    | 'round'
    | 'leaveDevice'
    | 'closeDevice'
    | 'unreachableTeams'
    | 'endIdentity'
    | 'snapshot'
  > &
    Partial<Pick<SharingController, 'pairingFloors'>>;
  // A second session, apart from the one the app shows, that a hand-over
  // left unfinished loads the old identity into, so nothing the user does in
  // the meantime runs as an identity that is ending.
  endingSharing?: () => Pick<
    SharingController,
    'load' | 'unreachableTeams' | 'endIdentity' | 'snapshot'
  >;
}) {
  const { settings, store, onRemote, fetch, newId, now, onChange, sharing } =
    options;
  let vault: Vault | null = null;
  let unreadable: string | null = null;
  let connection: Connection | null = null;
  let error: string | null = null;
  // Outlives sync rounds and confirming the phrase, unlike error: only the
  // next change of phrase clears it.
  let warning: string | null = null;
  // What a phrase change finished at a later start still has to do, or
  // couldn’t do; it outlives the warnings a change of its own replaces.
  let handOverNote: string | null = null;
  // When a hand-over that couldn't finish is tried again.
  let handOverAfter = 0;
  let closedUnsaved = false;
  let inFlight: Promise<void> = Promise.resolve();
  let busy = false;
  // Bumped by every change, so a connection that finishes opening after the
  // user changed the vault or the place is dropped instead of used.
  let generation = 0;

  // Each vault gets its own subfolder, so vaults sharing one folder never mix.
  async function placeFor(
    target: { id: string; token: string },
    transport: TransportSettings,
  ): Promise<Transport & { register?: () => Promise<void> }> {
    if (transport.kind === 'relay') {
      return createRelayTransport({
        url: transport.url,
        vaultId: target.id,
        token: target.token,
        fetch,
        now,
      });
    }
    await assertMounted(transport.folder);
    return createFolderTransport(
      path.join(transport.folder, folderName, target.id),
    );
  }

  // An unmounted drive looks like an empty folder; removing from it would
  // seem to work while the files stay where the drive is.
  async function assertMounted(folder: string) {
    await stat(folder).catch(() => {
      throw new Error('The sync folder can’t be found');
    });
  }

  function transportFor(
    target: Vault,
    transport: TransportSettings,
  ): Promise<Transport & { register?: () => Promise<void> }> {
    return placeFor(
      { id: target.id, token: relayToken(target.key) },
      transport,
    );
  }

  // Shared vaults go through the same folder or relay as the person's own,
  // each under its own id and token.
  function sharedPlace(): SharedPlace | null {
    return vault?.closed ? null : placeOf(vault?.transport ?? null);
  }

  // The place of a vault this device is leaving, closed or not: its shares
  // end there even after another device changed the phrase.
  function placeOf(transport: TransportSettings | null): SharedPlace | null {
    if (!transport) {
      return null;
    }
    return {
      name: placeNameOf(transport),
      open: async (target) => {
        const opened = await placeFor(target, transport);
        await opened.register?.();
        return opened;
      },
    };
  }

  async function connectionFor(
    next: Vault,
    transport: TransportSettings,
  ): Promise<Connection> {
    const target = await transportFor(next, transport);
    await target.register?.();
    const placeName = placeNameOf(transport);
    const meetings = createSyncEngine({
      transport: target,
      vault: next,
      store,
      onRemote,
      now,
      // Scoped to the place too: copies left in another folder or relay
      // are a different set, and may be older than what the log says.
      publishedLog: await options.publishedLogs?.open(
        `${next.id}:${next.deviceId}:${placeName}`,
      ),
    });
    const shares = await sharing?.sharesEngine(next, target, placeName);
    return {
      transport: target,
      engine: shares ? composeEngines([meetings, shares]) : meetings,
      meetings,
      checked: new Map(),
    };
  }

  // Offline is normal: the vault is kept, and every sync round tries to
  // reach the folder or relay again until it works. A relay that asked this
  // device to wait is not asked again before then: the transport that
  // remembers the wait is dropped with the failed connection.
  let connectAfter = 0;
  async function connect() {
    const current = vault;
    const round = generation;
    if (connection || !current?.transport) {
      return;
    }
    if (stillWaiting(connectAfter, now())) {
      error = throttledMessage(connectAfter - now());
      return;
    }
    try {
      const next = await connectionFor(current, current.transport);
      if (round === generation) {
        connection = next;
        error = null;
      }
    } catch (failure) {
      if (failure instanceof Throttled) {
        connectAfter = now() + failure.retryAfterMs;
      }
      if (round === generation) {
        error = messageOf(failure);
      }
    }
  }

  // Removes what this device published, so the shared folder or relay doesn't
  // keep a copy of meetings nobody syncs any more. Deletions stay, so devices
  // that haven't seen one yet still get them. A place that can't be reached is
  // only left behind when the user agreed to that.
  async function leave(current: Vault, leaveCopies: boolean) {
    connection = null;
    await inFlight;
    let from: Connection | null = null;
    if (current.transport) {
      try {
        from = await connectionFor(current, current.transport);
      } catch (failure) {
        if (!leaveCopies) {
          throw new UnreachableError(messageOf(failure));
        }
      }
    }
    if (from) {
      await removePublishedFiles(
        from.transport,
        current.deviceId,
        heldIds(),
        farewellFile(current, now()),
      );
    }
  }

  // What this device holds and publishes; deletions stay in the vault for
  // devices that haven't seen them.
  const heldIds = () => store.ids().filter((id) => !store.isDeleted(id));

  async function saveClosed() {
    if (closedUnsaved && vault?.closed) {
      await settings.save(vault);
      closedUnsaved = false;
    }
  }

  async function adopt(next: Vault) {
    await settings.save(next);
    vault = next;
    connection = null;
    vault = await loadSharing(next);
    if (vault !== next) {
      await settings.save(vault);
    }
    await connect();
  }

  // A vault from entered words is restored: this device has seen none of
  // its teams, so it waits for another device's floors (0005), from the
  // first load with a folder or relay; without one there is no other
  // device to wait for. Returns the vault to keep, which the caller saves.
  async function loadSharing(target: Vault): Promise<Vault> {
    const restored =
      target.restorePending === true && target.transport !== null;
    const loaded = await sharing?.load({
      ...target,
      ...(restored ? { restored: true } : {}),
      ...(target.transport ? {} : { noPlace: true }),
    });
    return restored && loaded === true
      ? { ...target, restorePending: false }
      : target;
  }

  async function reloadSharing() {
    const current = vault;
    if (!current) {
      await sharing?.load(null);
      return;
    }
    const loaded = await loadSharing(current);
    if (loaded !== current && vault === current) {
      vault = loaded;
      await settings.save(loaded);
    }
  }

  // The session reports what went partly wrong in its state, which loading
  // another vault clears, so it is read right after the call.
  async function sharingStep<T>(
    step: () => Promise<T> | undefined,
    fallback: T,
  ): Promise<{ value: T; trouble: string | null }> {
    try {
      const value = (await step()) ?? fallback;
      const state = sharing?.snapshot();
      return {
        value,
        trouble: state?.status === 'ready' ? state.error : null,
      };
    } catch (failure) {
      return { value: fallback, trouble: messageOf(failure) };
    }
  }

  // A team this identity manages that can't be reached now isn't handed to
  // the new phrase, so the user agrees to leave it behind first.
  async function assertTeamsReachable() {
    const teams = await sharing?.unreachableTeams().catch(() => null);
    if (teams === null || (teams && teams.length > 0)) {
      throw new UnreachableTeamsError(teams ?? []);
    }
  }

  // A change of phrase that stopped before the old identity handed its
  // teams over. The old identity loads into a session of its own and, only
  // once every team it may manage can be reached (one it can't reach would
  // be left to it), ends there while the app's session holds no identity.
  // Until every team is handed over the old key stays, and rounds try again
  // no more often than `handOverRetryMs`.
  async function resumeHandOver(next: Vault, previous: HandingOver) {
    const separate = options.endingSharing;
    // Without a session apart from the app's, the old identity would run
    // where the user acts, so the hand-over waits for one.
    if (now() < handOverAfter || (sharing && !separate)) {
      return;
    }
    busy = true;
    const ending = sharing && separate ? separate() : null;
    let unloaded = false;
    try {
      if (!ending) {
        await finishHandOver(next);
        return;
      }
      handOverAfter = now() + handOverRetryMs;
      if (!(await ending.load(previous))) {
        handOverNote =
          'Sharing is still moving to the new phrase: the old phrase’s shares couldn’t be read.';
        return;
      }
      const unreachable = await ending.unreachableTeams().catch(() => null);
      if (unreachable === null || unreachable.length > 0) {
        handOverNote =
          'Sharing is still moving to the new phrase. It finishes once the teams can be reached.';
        return;
      }
      unloaded = true;
      await sharing?.load(null);
      // Loaded again now that the app's session is gone, so nothing it
      // wrote to a team's files in the meantime is missed.
      if (!(await ending.load(previous))) {
        handOverNote =
          'Sharing is still moving to the new phrase: the old phrase’s shares couldn’t be read.';
        return;
      }
      const ended = await ending.endIdentity(placeOf(next.transport), {
        ...successorCards(next.key),
        vaultId: next.id,
      });
      const snapshot = ending.snapshot();
      const trouble = snapshot.status === 'ready' ? snapshot.error : null;
      if (ended.unfinished.length > 0) {
        handOverNote = `Sharing is still moving to the new phrase: ${trouble ?? `${ended.unfinished.join(', ')} isn’t handed over yet.`}`;
        return;
      }
      await finishHandOver(next);
      handOverAfter = 0;
      handOverNote =
        trouble && `Sharing didn’t fully move to the new phrase: ${trouble}`;
    } catch (failure) {
      handOverNote = `Sharing is still moving to the new phrase: ${messageOf(failure)}`;
    } finally {
      await ending?.load(null).catch(() => undefined);
      if (unloaded) {
        await reloadSharing().catch(() => undefined);
      }
      busy = false;
    }
  }

  async function finishHandOver(next: Vault) {
    const done = { ...next, handingOver: null };
    await settings.save(done);
    vault = done;
  }

  function handingOverOf(current: Vault): HandingOver {
    return { key: current.key, deviceId: current.deviceId };
  }

  function requireVault(): Vault {
    if (!vault) {
      throw new Error('This device has no recovery phrase yet');
    }
    return vault;
  }

  function assertReplaceable(replaceUnreadable: boolean) {
    if (unreadable && !replaceUnreadable) {
      throw new Error(
        'The recovery key saved on this device couldn’t be read, so it isn’t replaced. Unlock the system keyring and restart Nod.',
      );
    }
  }

  // Every change awaits the transport; holding the controller for the whole
  // change keeps a second one from starting in that gap.
  async function change(action: () => Promise<void>) {
    try {
      if (busy) {
        throw new Error(
          'Sync is still finishing another change, such as forgetting a device. Try again when it’s done.',
        );
      }
      busy = true;
      generation += 1;
      error = null;
      handOverNote = null;
      // What the user asks for is one deliberate ask of the place, and may
      // be another place; a relay still refusing says so again.
      connectAfter = 0;
      try {
        await action();
      } finally {
        busy = false;
      }
    } catch (failure) {
      error = messageOf(failure);
      throw failure;
    } finally {
      onChange();
    }
  }

  async function attach(transport: TransportSettings) {
    const current = requireVault();
    if (current.transport) {
      throw new Error('Stop syncing before choosing another place');
    }
    let next: Vault = { ...current, transport };
    if (next.restorePending) {
      next = await loadSharing(next);
    }
    const opened = await connectionFor(next, transport);
    await settings.save(next);
    vault = next;
    connection = opened;
  }

  async function devicesIn(target: Vault, transport: TransportSettings) {
    const probe = await transportFor(target, transport);
    const files = await probe.list(devicesPrefix());
    return new Set(
      files.flatMap((file) => parseMeetingPath(file.path)?.deviceId ?? []),
    ).size;
  }

  function vaultOf(
    key: Uint8Array,
    transport: TransportSettings | null,
    recoveryConfirmed: boolean,
  ): Vault {
    return {
      id: vaultIdOf(key),
      key,
      deviceId: newId(),
      transport,
      recoveryConfirmed,
      closed: false,
    };
  }

  return {
    load: async () => {
      try {
        vault = await settings.load();
        unreadable = null;
      } catch (failure) {
        unreadable = messageOf(failure);
      }
      await reloadSharing();
    },
    sharedPlace,
    state: (): SyncState => {
      if (!vault) {
        return unreadable
          ? { status: 'unavailable', error: unreadable }
          : { status: 'none', error };
      }
      const status = connection?.engine.status();
      return {
        status: 'ready',
        vaultId: vault.id,
        transport: vault.transport,
        defaultRelay: options.defaultRelay,
        connected: connection !== null,
        devices: status?.devices ?? 0,
        lastSyncedAt: status?.lastSyncedAt ?? null,
        error: sentences(
          error ?? status?.error ?? null,
          warning,
          vault.handingOver ? (handOverNote ?? handOverPending) : handOverNote,
        ),
        recoveryConfirmed: vault.recoveryConfirmed,
        closed: vault.closed,
      };
    },
    create: () =>
      change(async () => {
        assertReplaceable(false);
        if (vault) {
          throw new Error('This device already has a recovery phrase');
        }
        await adopt(vaultOf(randomKey(), null, false));
      }),
    // What entering these words would do, so the user can confirm it first:
    // whether this device leaves another vault, and whether any device syncs
    // with them yet. A mistyped word that still passes the checksum shows up
    // as a vault no device uses.
    preview: async (phrase: string): Promise<PhrasePreview> => {
      const key = keyFromRecoveryPhrase(phrase);
      const current = vault;
      if (current && vaultIdOf(key) === current.id) {
        throw new Error('This device already uses that recovery phrase');
      }
      const replacing = unreadable !== null;
      const vaultCode = vaultCodeOf(vaultIdOf(key));
      const handingOver = Boolean(current?.handingOver);
      if (!current?.transport) {
        return {
          vaultCode,
          switching: current !== null,
          replacing,
          reachable: true,
          waitMs: null,
          devices: null,
          handingOver,
        };
      }
      const asked = (waitMs: number | null): PhrasePreview => ({
        vaultCode,
        switching: true,
        replacing,
        reachable: waitMs === null,
        waitMs,
        devices: null,
        handingOver,
      });
      if (stillWaiting(connectAfter, now())) {
        return asked(connectAfter - now());
      }
      try {
        return {
          ...asked(null),
          devices: await devicesIn(
            vaultOf(key, current.transport, true),
            current.transport,
          ),
        };
      } catch (failure) {
        if (failure instanceof Throttled) {
          connectAfter = now() + failure.retryAfterMs;
          return asked(failure.retryAfterMs);
        }
        return { ...asked(null), reachable: false };
      }
    },
    // Words that belong to another vault switch this device over to it,
    // through the same folder or relay, and its meetings join that vault.
    enterPhrase: (
      phrase: string,
      choices: { leaveCopies: boolean; replaceUnreadable: boolean },
    ) =>
      change(async () => {
        assertReplaceable(choices.replaceUnreadable);
        warning = null;
        const key = keyFromRecoveryPhrase(phrase);
        const current = vault;
        if (current && vaultIdOf(key) === current.id) {
          throw new Error('This device already uses that recovery phrase');
        }
        if (current) {
          await leave(current, choices.leaveCopies);
          // Only this device moves: the person's other devices may still use
          // the old phrase, so its identity and shares stay as they are.
          const left = await sharingStep(
            () => sharing?.leaveDevice(placeOf(current.transport)),
            undefined,
          );
          warning =
            left.trouble &&
            `This device’s shared copies weren’t all removed: ${left.trouble}`;
        }
        await adopt({
          ...vaultOf(key, current?.transport ?? null, true),
          restorePending: true,
        });
        unreadable = null;
      }),
    useFolder: (folder: string) =>
      change(() => attach({ kind: 'folder', folder })),
    useRelay: (url: string) => change(() => attach({ kind: 'relay', url })),
    disconnect: (leaveCopies: boolean) =>
      change(async () => {
        await leave(requireVault(), leaveCopies);
        connection = null;
        vault = { ...requireVault(), transport: null };
        await settings.save(vault);
      }),
    // The new phrase is never sent anywhere, so a lost device can't get it;
    // the user enters it on the devices they keep. It is saved before the old
    // vault is touched, so a failure there can't lose it.
    changePhrase: (leaveCopies: boolean, leaveTeams = false) =>
      change(async () => {
        const current = requireVault();
        warning = null;
        if (!leaveTeams) {
          // A new old key would replace the one still handing over, leaving
          // its teams to it, so the user agrees to that first.
          if (current.handingOver) {
            throw new UnreachableTeamsError([]);
          }
          await assertTeamsReachable();
        }
        const next = vaultOf(randomKey(), current.transport, false);
        let old: Connection | null = null;
        if (current.transport) {
          connection = null;
          await inFlight;
          try {
            old = await connectionFor(current, current.transport);
          } catch (failure) {
            if (!leaveCopies) {
              throw new UnreachableError(messageOf(failure));
            }
          }
        }
        // Saved with the old key beside it until the hand-over is done, so a
        // crash in between finishes it at the next start.
        await settings.save({ ...next, handingOver: handingOverOf(current) });
        // The old identity ends while it is still loaded: its one-to-one
        // shares stop, its copies come off the old place while it can be
        // reached, and the teams it manages go to the new identity, whose
        // shares list on this device names them before they are handed over.
        const ended = await sharingStep(
          () =>
            sharing?.endIdentity(old ? placeOf(current.transport) : null, {
              ...successorCards(next.key),
              vaultId: next.id,
            }),
          null,
        );
        // Teams it couldn't hand over yet are finished by later rounds,
        // which need the old key, unless the user agreed to leave them.
        const unfinished =
          !leaveTeams &&
          sharing !== undefined &&
          (ended.value === null || ended.value.unfinished.length > 0);
        const saved = unfinished
          ? { ...next, handingOver: handingOverOf(current) }
          : next;
        if (!unfinished) {
          await settings.save(saved);
        }
        vault = saved;
        connection = null;
        await loadSharing(next);
        const sharingTrouble = ended.trouble;
        if (old) {
          let kept: string | null = null;
          try {
            await removePublishedFiles(
              old.transport,
              current.deviceId,
              heldIds(),
              farewellFile(current, now()),
            );
          } catch (failure) {
            kept = `This device’s copies stayed in the old place: ${messageOf(failure)}`;
          }
          try {
            await old.transport.write(
              closedPath(current.deviceId),
              sealClosedNotice(
                fileKeyOf(current.key),
                current.id,
                current.deviceId,
                now(),
              ),
            );
            warning = kept && `The new phrase is saved. ${kept}`;
          } catch (failure) {
            warning = `The new phrase is saved, but your other devices weren’t told: ${messageOf(failure)}. Enter the new phrase on them now.${kept ? ` ${kept}` : ''}`;
          }
        } else if (current.transport) {
          warning =
            'The new phrase is saved, but the folder or relay couldn’t be reached, so your other devices weren’t told. Enter the new phrase on them now.';
        }
        warning = sentences(
          warning,
          sharingTrouble &&
            `Sharing didn’t fully move to the new phrase: ${sharingTrouble}`,
        );
        await connect();
      }),
    recoveryPhrase: (): string => recoveryPhrase(requireVault().key),
    // A phone can only reach a relay, never a folder on this computer.
    pairingOffer: (): PairingOffer => {
      const current = requireVault();
      if (current.closed) {
        throw new Error('Sync through this phrase has stopped');
      }
      if (current.transport?.kind !== 'relay') {
        throw new Error('Connect a relay before pairing a phone');
      }
      // The phone holds every team to the rotations this computer saw
      // (0005); without them it waits for another device's.
      const floors = sharing?.pairingFloors?.() ?? null;
      return {
        key: current.key,
        relayUrl: assertPairingRelay(current.transport.url),
        ...(floors ? { floors } : {}),
      };
    },
    confirmRecoveryPhrase: () =>
      change(async () => {
        await inFlight;
        vault = { ...requireVault(), recoveryConfirmed: true };
        await settings.save(vault);
      }),
    // The other devices with files in the vault, as the vault shows them:
    // there is no name to show, only what they put there and when. One with
    // no meetings still counts, since a restored device waits on it (0005).
    devices: async (): Promise<SyncDevice[]> => {
      const current = requireVault();
      if (!current.transport) {
        return [];
      }
      await connect();
      const at = connection;
      if (!at) {
        throw new Error(error ?? 'The relay or folder can’t be reached');
      }
      const byDevice = new Map<string, SyncDevice>();
      for (const file of await at.transport.list(devicesPrefix())) {
        const meeting = parseMeetingPath(file.path);
        const deviceId = meeting?.deviceId ?? deviceOfOwnFile(file.path);
        if (!deviceId || deviceId === current.deviceId) {
          continue;
        }
        const seen = byDevice.get(deviceId) ?? {
          id: deviceId,
          meetings: 0,
          lastChangedAt: 0,
        };
        byDevice.set(deviceId, {
          ...seen,
          meetings: seen.meetings + (meeting ? 1 : 0),
          lastChangedAt: Math.max(seen.lastChangedAt, file.changedAt),
        });
      }
      return [...byDevice.values()].sort(
        (a, b) => b.lastChangedAt - a.lastChangedAt,
      );
    },
    // Removes what a lost or reinstalled device left in the vault. Run after
    // a sync round, so its meetings are here first; this device then writes
    // its own copy of any that only that device held. A device still in use
    // writes its copies again as its meetings change; shutting one out is
    // changing the phrase.
    forgetDevice: async (deviceId: string) => {
      await change(async () => {
        const current = requireVault();
        if (deviceId === current.deviceId) {
          throw new Error('This device can’t forget itself');
        }
        await inFlight;
        await connect();
        const at = connection;
        if (!at) {
          throw new Error(error ?? 'The relay or folder can’t be reached');
        }
        const listing = await at.transport.list(devicesPrefix());
        const meetings = listing.filter(
          (file) => parseMeetingPath(file.path)?.deviceId === deviceId,
        );
        // Removing a file this device hasn't merged at that version could
        // remove the only copy of a meeting, so nothing is removed until all
        // of them are here. The device's shares list is a copy of the one
        // every device of this person carries, so it holds nothing to wait for.
        if (
          meetings.some(
            (file) => at.meetings.merged(file.path) !== file.version,
          )
        ) {
          throw new Error(
            'Some of that device’s meetings haven’t reached this computer yet. Sync, then try again.',
          );
        }
        const files = [
          ...meetings,
          ...listing.filter((file) => deviceOfOwnFile(file.path) === deviceId),
        ];
        // Recorded before anything goes, so a device whose files are gone is
        // never left counting in what this person reads (0005); a closing
        // undoes itself if the device writes again.
        await sharing?.closeDevice(deviceId);
        // Devices don't write back what another device holds, so this one
        // may have no copy of its own of a meeting only that device had. A
        // round that no longer counts that device's files writes those
        // copies, and nothing is removed unless it did.
        await at.engine.sync(listing.filter((file) => !files.includes(file)));
        const failed = at.meetings.status().error;
        if (failed) {
          throw new Error(
            `This computer couldn’t put its own copies in the vault first, so nothing was removed: ${failed}`,
          );
        }
        // A few at a time: one by one, a device with a hundred meetings
        // takes a minute over the internet.
        for (let index = 0; index < files.length; index += forgetBatch) {
          await Promise.all(
            files
              .slice(index, index + forgetBatch)
              .map((file) => at.transport.remove(file.path)),
          );
        }
        at.engine.forget(deviceId);
      });
    },
    refresh: () => {
      const round = inFlight.then(async () => {
        if (busy) {
          return;
        }
        const handing = vault?.handingOver;
        if (vault && handing) {
          await resumeHandOver(vault, handing);
          onChange();
        }
        await connect();
        const current = connection;
        const owner = vault;
        if (current && owner?.closed) {
          await saveClosed().catch(() => undefined);
        } else if (current && owner) {
          let outcome: RoundOutcome;
          try {
            outcome = await guardedRound(current, {
              fileKey: fileKeyOf(owner.key),
              id: owner.id,
              deviceId: owner.deviceId,
            });
          } catch (failure) {
            error = messageOf(failure);
            onChange();
            return;
          }
          // A vault stays closed even if its notice later disappears, since
          // a device holding the old phrase could delete it.
          if (outcome === 'closed' && vault?.id === owner.id) {
            vault = { ...vault, closed: true };
            closedUnsaved = true;
          }
          await saveClosed().catch(() => undefined);
          if (outcome === 'paused') {
            error = pausedMessage;
          }
          if (outcome !== 'synced') {
            onChange();
            return;
          }
          if (current === connection) {
            error = null;
          }
          await sharing?.round(sharedPlace());
        }
        onChange();
      });
      inFlight = round.catch(() => undefined);
      return round;
    },
  };
}

function deviceOfOwnFile(file: string): string | null {
  return parseSharesPath(file) ?? parseFeaturesPath(file);
}

function successorCards(key: Uint8Array): SuccessorCards {
  const identity = identityOf(key);
  return { card: identityCard(identity), cardV2: identityCardV2(identity) };
}
