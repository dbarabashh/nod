import {
  defaultPauseAfterSilenceMinutes,
  pauseAfterSilenceChoices,
  type AppState,
  type ChosenModels,
} from '../../shared/ipc.ts';
import { isVersion } from '../updates/version.ts';

export const defaultAppState: AppState = {
  onboardingCompleted: false,
  suggestMeetings: true,
  quietMeetingApps: [],
  pauseAfterSilenceMinutes: defaultPauseAfterSilenceMinutes,
  checkForUpdates: true,
  testUpdates: false,
  chosenModels: { speech: null, summary: null },
  speechGpuFailedIn: null,
};

const maxQuietApps = 100;

function field(raw: object, key: string): unknown {
  return Reflect.get(raw, key);
}

function modelId(raw: unknown, kind: keyof ChosenModels): string | null {
  const id =
    typeof raw === 'object' && raw !== null ? field(raw, kind) : undefined;
  return typeof id === 'string' && /^[a-z0-9.-]{1,64}$/.test(id) ? id : null;
}

function appVersion(raw: unknown): string | null {
  return typeof raw === 'string' && isVersion(raw) ? raw : null;
}

export function isPauseAfterSilence(value: unknown): value is number | null {
  return (
    value === null ||
    pauseAfterSilenceChoices.some((choice) => choice === value)
  );
}

export function parseAppState(raw: unknown): AppState {
  if (typeof raw !== 'object' || raw === null) {
    return defaultAppState;
  }
  const quiet = field(raw, 'quietMeetingApps');
  const chosen = field(raw, 'chosenModels');
  const pauseAfterSilence = field(raw, 'pauseAfterSilenceMinutes');
  return {
    onboardingCompleted: field(raw, 'onboardingCompleted') === true,
    suggestMeetings: field(raw, 'suggestMeetings') !== false,
    pauseAfterSilenceMinutes: isPauseAfterSilence(pauseAfterSilence)
      ? pauseAfterSilence
      : defaultPauseAfterSilenceMinutes,
    checkForUpdates: field(raw, 'checkForUpdates') !== false,
    testUpdates: field(raw, 'testUpdates') === true,
    chosenModels: {
      speech: modelId(chosen, 'speech'),
      summary: modelId(chosen, 'summary'),
    },
    speechGpuFailedIn: appVersion(field(raw, 'speechGpuFailedIn')),
    quietMeetingApps: Array.isArray(quiet)
      ? [
          ...new Set(
            quiet.filter(
              (key): key is string =>
                typeof key === 'string' && /^[a-z0-9-]{1,32}$/.test(key),
            ),
          ),
        ].slice(0, maxQuietApps)
      : [],
  };
}
