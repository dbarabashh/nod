import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { SilenceWarning } from '../../shared/ipc.ts';
import { createSilencePause, silencePauseNote } from './silence-pause.ts';

function setup() {
  let recording: string | null = 'm1';
  let pauseAfterMs: number | null = 600_000;
  const warnings: Array<SilenceWarning | null> = [];
  const pauses: string[] = [];
  let settlePause = (_failure?: Error) => {};
  const silence = createSilencePause({
    pauseAfterMs: () => pauseAfterMs,
    recording: () => recording,
    pause: (meetingId, pausedAfterMs) => {
      pauses.push(`${meetingId} ${pausedAfterMs}`);
      return new Promise((resolve, reject) => {
        settlePause = (failure) => (failure ? reject(failure) : resolve());
      });
    },
    onWarning: (warning) => warnings.push(warning),
  });
  return {
    silence,
    warnings,
    pauses,
    settlePause: (failure?: Error) => settlePause(failure),
    record: (meetingId: string | null) => {
      recording = meetingId;
      silence.recordingChanged();
    },
    setLimit: (ms: number | null) => {
      pauseAfterMs = ms;
      silence.settingsChanged();
    },
  };
}

describe('createSilencePause', () => {
  it('warns through the last minute, then pauses once', () => {
    const { silence, warnings, pauses } = setup();
    silence.report('m1', 500_000);
    silence.report('m1', 540_000);
    silence.report('m1', 570_000);
    silence.report('m1', 600_000);
    silence.report('m1', 602_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      { meetingId: 'm1', pauseInMs: 30_000 },
      null,
    ]);
    assert.deepEqual(pauses, ['m1 600000']);
  });

  it('takes the warning back when someone speaks', () => {
    const { silence, warnings, pauses } = setup();
    silence.report('m1', 560_000);
    silence.report('m1', 1_000);
    assert.deepEqual(warnings, [{ meetingId: 'm1', pauseInMs: 60_000 }, null]);
    assert.equal(silence.warning(), null);
    assert.deepEqual(pauses, []);
  });

  it('waits the whole time again once the recording was kept', () => {
    const { silence, warnings, pauses } = setup();
    silence.report('m1', 540_000);
    silence.report('m1', 570_000);
    silence.keep();
    silence.report('m1', 600_000);
    silence.report('m1', 1_110_000);
    silence.report('m1', 1_169_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      { meetingId: 'm1', pauseInMs: 30_000 },
      null,
      { meetingId: 'm1', pauseInMs: 60_000 },
      { meetingId: 'm1', pauseInMs: 1_000 },
    ]);
    assert.deepEqual(pauses, []);
    silence.report('m1', 1_170_000);
    assert.deepEqual(pauses, ['m1 600000']);
  });

  it('ignores a keep with no warning showing', () => {
    const { silence, pauses } = setup();
    silence.report('m1', 300_000);
    silence.keep();
    silence.report('m1', 540_000);
    silence.report('m1', 600_000);
    assert.deepEqual(pauses, ['m1 600000']);
  });

  it('does nothing while turned off', () => {
    const { silence, warnings, pauses, setLimit } = setup();
    setLimit(null);
    silence.report('m1', 3_000_000);
    assert.deepEqual(warnings, []);
    assert.deepEqual(pauses, []);
  });

  it('warns for a whole minute before pausing when a shorter time is chosen mid-silence', () => {
    const { silence, warnings, pauses, setLimit } = setup();
    setLimit(1_800_000);
    silence.report('m1', 700_000);
    setLimit(300_000);
    silence.report('m1', 759_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      { meetingId: 'm1', pauseInMs: 1_000 },
    ]);
    assert.deepEqual(pauses, []);
    silence.report('m1', 760_000);
    assert.deepEqual(pauses, ['m1 300000']);
  });

  it('warns anew when turned off and on again during a warning', () => {
    const { silence, warnings, pauses, setLimit } = setup();
    silence.report('m1', 540_000);
    setLimit(null);
    silence.report('m1', 900_000);
    setLimit(600_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      null,
      { meetingId: 'm1', pauseInMs: 60_000 },
    ]);
    assert.deepEqual(pauses, []);
  });

  it('warns anew when the quiet was unknown past the end of a warning', () => {
    const { silence, warnings, pauses } = setup();
    silence.report('m1', 540_000);
    silence.report('m1', null);
    silence.report('m1', 620_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      null,
      { meetingId: 'm1', pauseInMs: 60_000 },
    ]);
    assert.deepEqual(pauses, []);
  });

  it('warns again before a second pause when the first failed at once', async () => {
    const { silence, warnings, pauses, settlePause } = setup();
    silence.report('m1', 540_000);
    silence.report('m1', 600_000);
    settlePause(new Error('disk full'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    silence.report('m1', 604_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      null,
      { meetingId: 'm1', pauseInMs: 60_000 },
    ]);
    assert.deepEqual(pauses, ['m1 600000']);
  });

  it('starts the warning over when the quiet falls back while it shows', () => {
    const { silence, warnings, pauses } = setup();
    silence.report('m1', 558_000);
    silence.report('m1', 617_000);
    silence.report('m1', 573_000);
    silence.report('m1', 632_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      { meetingId: 'm1', pauseInMs: 1_000 },
      { meetingId: 'm1', pauseInMs: 60_000 },
      { meetingId: 'm1', pauseInMs: 1_000 },
    ]);
    assert.deepEqual(pauses, []);
  });

  it('warns and pauses again when the pause failed and the recording goes on', async () => {
    const { silence, warnings, pauses, settlePause } = setup();
    silence.report('m1', 540_000);
    silence.report('m1', 600_000);
    silence.report('m1', 602_000);
    assert.deepEqual(pauses, ['m1 600000']);
    settlePause(new Error('disk full'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    silence.report('m1', 604_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      null,
      { meetingId: 'm1', pauseInMs: 60_000 },
    ]);
    assert.deepEqual(pauses, ['m1 600000']);
    silence.report('m1', 664_000);
    assert.deepEqual(pauses, ['m1 600000', 'm1 600000']);
  });

  it('drops the warning when the recording stops, and forgets a keep by the next one', () => {
    const { silence, warnings, pauses, record } = setup();
    silence.report('m1', 570_000);
    silence.keep();
    record(null);
    record('m2');
    silence.report('m2', 560_000);
    assert.deepEqual(warnings, [
      { meetingId: 'm1', pauseInMs: 60_000 },
      null,
      { meetingId: 'm2', pauseInMs: 60_000 },
    ]);
    assert.deepEqual(pauses, []);
  });

  it('takes the warning back when the recording stops by other means', () => {
    const { silence, warnings, record } = setup();
    silence.report('m1', 570_000);
    record(null);
    assert.deepEqual(warnings, [{ meetingId: 'm1', pauseInMs: 60_000 }, null]);
    assert.equal(silence.warning(), null);
  });

  it('ignores quiet reported for a meeting that is not recording', () => {
    const { silence, warnings, pauses } = setup();
    silence.report('m0', 900_000);
    assert.deepEqual(warnings, []);
    assert.deepEqual(pauses, []);
  });

  it('neither warns nor pauses while the quiet is unknown', () => {
    const { silence, warnings, pauses } = setup();
    silence.report('m1', 570_000);
    silence.report('m1', null);
    assert.deepEqual(warnings, [{ meetingId: 'm1', pauseInMs: 60_000 }, null]);
    assert.deepEqual(pauses, []);
  });
});

describe('silencePauseNote', () => {
  it('says how long the silence was', () => {
    assert.equal(
      silencePauseNote(900_000),
      'Recording paused after 15 minutes without speech. Resume to keep recording, or finish the meeting. You can change this in Settings → Audio.',
    );
  });
});
