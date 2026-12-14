import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { parseAppState } from './app-state.ts';

const fresh = {
  onboardingCompleted: false,
  suggestMeetings: true,
  quietMeetingApps: [],
  checkForUpdates: true,
  testUpdates: false,
  chosenModels: { speech: null, summary: null },
  speechGpuFailedIn: null,
};

describe('parseAppState', () => {
  it('reads a completed onboarding', () => {
    assert.deepEqual(parseAppState({ onboardingCompleted: true }), {
      ...fresh,
      onboardingCompleted: true,
    });
  });

  it('starts onboarding again when the file is missing or unreadable', () => {
    for (const raw of [undefined, null, 'true', 42, []]) {
      assert.deepEqual(parseAppState(raw), fresh);
    }
  });

  it('accepts only a real true, so a damaged value never skips onboarding', () => {
    for (const value of ['true', 1, 'yes', {}]) {
      assert.deepEqual(parseAppState({ onboardingCompleted: value }), fresh);
    }
  });

  it('remembers the version in which the speech GPU failed', () => {
    assert.deepEqual(parseAppState({ speechGpuFailedIn: '0.4.2' }), {
      ...fresh,
      speechGpuFailedIn: '0.4.2',
    });
  });

  it('ignores a damaged GPU failure version', () => {
    for (const value of [42, true, '', '0.4.2/../x', 'v0.4.2', '0.4', '...']) {
      assert.deepEqual(parseAppState({ speechGpuFailedIn: value }), fresh);
    }
  });

  it('drops keys it does not know', () => {
    assert.deepEqual(parseAppState({ onboardingCompleted: true, extra: 'x' }), {
      ...fresh,
      onboardingCompleted: true,
    });
  });

  it('suggests meetings unless they were turned off', () => {
    assert.equal(parseAppState({}).suggestMeetings, true);
    assert.equal(
      parseAppState({ suggestMeetings: 'no' }).suggestMeetings,
      true,
    );
    assert.equal(
      parseAppState({ suggestMeetings: false }).suggestMeetings,
      false,
    );
  });

  it('checks for updates unless that was turned off', () => {
    assert.equal(parseAppState({}).checkForUpdates, true);
    assert.equal(
      parseAppState({ checkForUpdates: 'no' }).checkForUpdates,
      true,
    );
    assert.equal(
      parseAppState({ checkForUpdates: false }).checkForUpdates,
      false,
    );
  });

  it('offers test releases only when that was turned on', () => {
    assert.equal(parseAppState({}).testUpdates, false);
    assert.equal(parseAppState({ testUpdates: 'yes' }).testUpdates, false);
    assert.equal(parseAppState({ testUpdates: true }).testUpdates, true);
  });

  it('keeps chosen models only when they look like model ids', () => {
    assert.deepEqual(
      parseAppState({
        chosenModels: { speech: 'whisper-small', summary: 'qwen3.5-4b' },
      }).chosenModels,
      { speech: 'whisper-small', summary: 'qwen3.5-4b' },
    );
    assert.deepEqual(
      parseAppState({ chosenModels: { speech: '../x', summary: 4 } })
        .chosenModels,
      { speech: null, summary: null },
    );
    assert.deepEqual(parseAppState({ chosenModels: 'qwen' }).chosenModels, {
      speech: null,
      summary: null,
    });
  });

  it('keeps only well-formed quiet apps, once each', () => {
    assert.deepEqual(
      parseAppState({
        quietMeetingApps: ['zoom', 'zoom', 'Teams', 7, '../x', 'chrome'],
      }).quietMeetingApps,
      ['zoom', 'chrome'],
    );
    assert.deepEqual(
      parseAppState({ quietMeetingApps: 'zoom' }).quietMeetingApps,
      [],
    );
  });
});
