import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/index.ts';
import { useAsync } from '../../lib/use-async.ts';
import { getSilenceWarning, keepRecording, onSilenceWarning } from './api.ts';
import { pauseCountdown } from './lib/pause-countdown.ts';
import './recording.css';

const tickMs = 250;

// Main reports the time left every second or two; the card counts down
// between reports so the number never stands still.
function useCountdown(pauseInMs: number): string {
  const [counting, setCounting] = useState({ from: pauseInMs, elapsedMs: 0 });
  if (counting.from !== pauseInMs) {
    setCounting({ from: pauseInMs, elapsedMs: 0 });
  }
  useEffect(() => {
    const startedAt = performance.now();
    const timer = setInterval(
      () =>
        setCounting({
          from: pauseInMs,
          elapsedMs: performance.now() - startedAt,
        }),
      tickMs,
    );
    return () => clearInterval(timer);
  }, [pauseInMs]);
  return pauseCountdown(
    pauseInMs,
    counting.from === pauseInMs ? counting.elapsedMs : 0,
  );
}

export function SilenceWarning() {
  const { state } = useAsync(getSilenceWarning, onSilenceWarning);
  const warning = state.status === 'ready' ? state.value : null;
  return warning ? <WarningCard pauseInMs={warning.pauseInMs} /> : null;
}

function WarningCard({ pauseInMs }: { pauseInMs: number }) {
  const countdown = useCountdown(pauseInMs);
  return (
    <section className="meeting-suggestion" aria-label="Nobody is speaking">
      <img
        className="meeting-suggestion__icon"
        src="app-icon.png"
        alt=""
        draggable={false}
      />
      <div className="meeting-suggestion__text">
        <p className="meeting-suggestion__title">Nobody is speaking</p>
        <p className="meeting-suggestion__detail" role="timer">
          {countdown}
        </p>
      </div>
      <div className="meeting-suggestion__actions">
        <Button
          size="sm"
          onClick={() => void keepRecording().catch(() => undefined)}
        >
          Keep recording
        </Button>
      </div>
    </section>
  );
}
