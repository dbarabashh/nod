import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  heardAfter,
  keepRecording,
  quietMs,
  silenceStep,
  silenceWatch,
  startHearing,
} from './silence.ts';

const limits = { pauseAfterMs: 600_000, warnForMs: 60_000 };

describe('heardAfter', () => {
  it('moves on through audio with no speech and keeps where speech last ended', () => {
    const start = startHearing(60_000);
    assert.deepEqual(start, { heardMs: 60_000, spokeMs: 60_000 });
    assert.deepEqual(heardAfter(start, 60_000, 2_000, []), {
      heardMs: 62_000,
      spokeMs: 60_000,
    });
  });

  it('places speech from the start of the meeting, at the end of its last span', () => {
    assert.deepEqual(
      heardAfter({ heardMs: 62_000, spokeMs: 60_000 }, 61_200, 4_000, [
        { startMs: 500, endMs: 1_500 },
        { startMs: 2_000, endMs: 3_100 },
      ]),
      { heardMs: 65_200, spokeMs: 64_300 },
    );
  });

  it('counts audio that was dropped unheard as speech', () => {
    assert.deepEqual(
      heardAfter({ heardMs: 62_000, spokeMs: 60_000 }, 962_000, 2_000, []),
      { heardMs: 964_000, spokeMs: 962_000 },
    );
  });

  it('never moves back when the same audio is listened to again', () => {
    assert.deepEqual(
      heardAfter({ heardMs: 70_000, spokeMs: 69_000 }, 60_000, 4_000, [
        { startMs: 0, endMs: 1_000 },
      ]),
      { heardMs: 70_000, spokeMs: 69_000 },
    );
  });
});

describe('quietMs', () => {
  it('is the quiet of whoever spoke last', () => {
    assert.equal(
      quietMs([
        { receivedMs: 900_000, heardMs: 899_000, spokeMs: 100_000, idleMs: 20 },
        { receivedMs: 900_000, heardMs: 898_000, spokeMs: 890_000, idleMs: 20 },
      ]),
      8_000,
    );
  });

  it('counts a stream that fell behind in audio but still gets some', () => {
    assert.equal(
      quietMs([
        {
          receivedMs: 1_000_000,
          heardMs: 999_000,
          spokeMs: 100_000,
          idleMs: 20,
        },
        { receivedMs: 969_000, heardMs: 968_000, spokeMs: 967_500, idleMs: 20 },
      ]),
      500,
    );
  });

  it('leaves out a stream whose audio stopped arriving', () => {
    assert.equal(
      quietMs([
        { receivedMs: 900_000, heardMs: 899_000, spokeMs: 100_000, idleMs: 20 },
        {
          receivedMs: 200_000,
          heardMs: 200_000,
          spokeMs: 199_000,
          idleMs: 30_001,
        },
      ]),
      799_000,
    );
  });

  it('is unknown while audio still waits to be listened to', () => {
    assert.equal(
      quietMs([
        { receivedMs: 900_000, heardMs: 899_000, spokeMs: 100_000, idleMs: 20 },
        { receivedMs: 900_000, heardMs: 895_999, spokeMs: 100_000, idleMs: 20 },
      ]),
      null,
    );
  });

  it('is unknown with no stream at all, or when every stream went quiet at once', () => {
    assert.equal(quietMs([]), null);
    assert.equal(
      quietMs([
        {
          receivedMs: 900_000,
          heardMs: 900_000,
          spokeMs: 100_000,
          idleMs: 3_600_000,
        },
      ]),
      null,
    );
  });
});

describe('silenceStep', () => {
  it('does nothing while the quiet is short', () => {
    assert.deepEqual(silenceStep(silenceWatch, 539_999, limits), {
      watch: { keptAtMs: 0, warnedAtMs: null, lastMs: 539_999 },
      pauseInMs: null,
      pause: false,
    });
  });

  it('warns for a minute, then pauses', () => {
    const first = silenceStep(silenceWatch, 540_000, limits);
    assert.deepEqual(first, {
      watch: { keptAtMs: 0, warnedAtMs: 540_000, lastMs: 540_000 },
      pauseInMs: 60_000,
      pause: false,
    });
    assert.deepEqual(silenceStep(first.watch, 599_000, limits), {
      watch: { keptAtMs: 0, warnedAtMs: 540_000, lastMs: 599_000 },
      pauseInMs: 1_000,
      pause: false,
    });
    assert.deepEqual(silenceStep(first.watch, 600_000, limits), {
      watch: { keptAtMs: 0, warnedAtMs: 540_000, lastMs: 600_000 },
      pauseInMs: null,
      pause: true,
    });
  });

  it('starts with the warning when the quiet is already past the limit', () => {
    const first = silenceStep(silenceWatch, 899_000, limits);
    assert.deepEqual(first, {
      watch: { keptAtMs: 0, warnedAtMs: 899_000, lastMs: 899_000 },
      pauseInMs: 60_000,
      pause: false,
    });
    assert.deepEqual(silenceStep(first.watch, 958_999, limits), {
      watch: { keptAtMs: 0, warnedAtMs: 899_000, lastMs: 958_999 },
      pauseInMs: 1,
      pause: false,
    });
    assert.equal(silenceStep(first.watch, 959_000, limits).pause, true);
  });

  it('takes the warning back while the quiet is unknown, and warns anew after', () => {
    const unknown = silenceStep(
      { keptAtMs: 120_000, warnedAtMs: 660_000, lastMs: 700_000 },
      null,
      limits,
    );
    assert.deepEqual(unknown, {
      watch: { keptAtMs: 120_000, warnedAtMs: null, lastMs: 700_000 },
      pauseInMs: null,
      pause: false,
    });
    assert.deepEqual(silenceStep(unknown.watch, 900_000, limits), {
      watch: { keptAtMs: 120_000, warnedAtMs: 900_000, lastMs: 900_000 },
      pauseInMs: 60_000,
      pause: false,
    });
  });

  it('starts the warning over when the quiet falls back while it shows', () => {
    assert.deepEqual(
      silenceStep(
        { keptAtMs: 0, warnedAtMs: 540_000, lastMs: 590_000 },
        550_000,
        limits,
      ),
      {
        watch: { keptAtMs: 0, warnedAtMs: 550_000, lastMs: 550_000 },
        pauseInMs: 60_000,
        pause: false,
      },
    );
  });

  it('waits the whole time again after the recording was kept', () => {
    const kept = keepRecording(570_000);
    assert.deepEqual(kept, {
      keptAtMs: 570_000,
      warnedAtMs: null,
      lastMs: 570_000,
    });
    assert.deepEqual(silenceStep(kept, 1_109_999, limits), {
      watch: { keptAtMs: 570_000, warnedAtMs: null, lastMs: 1_109_999 },
      pauseInMs: null,
      pause: false,
    });
    const warned = silenceStep(kept, 1_110_000, limits);
    assert.deepEqual(warned, {
      watch: { keptAtMs: 570_000, warnedAtMs: 1_110_000, lastMs: 1_110_000 },
      pauseInMs: 60_000,
      pause: false,
    });
    assert.equal(silenceStep(warned.watch, 1_170_000, limits).pause, true);
  });

  it('forgets the warning and the keep once someone speaks', () => {
    assert.deepEqual(
      silenceStep(
        { keptAtMs: 570_000, warnedAtMs: 1_110_000, lastMs: 1_120_000 },
        4_000,
        limits,
      ),
      {
        watch: { keptAtMs: 0, warnedAtMs: null, lastMs: 4_000 },
        pauseInMs: null,
        pause: false,
      },
    );
  });
});
