import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import {
  dragRecordingWidget,
  onRecordingLevel,
  pauseRecording,
  showMainWindow,
} from './api.ts';
import { LevelBars } from './components/level-bars.tsx';
import { NodMark } from './components/nod-mark.tsx';
import { finishedShare, shortTimeLeft, timeLeft } from './lib/time-left.ts';
import {
  useLoadedRecording,
  useLongestTranscriptLeft,
} from './use-recording.ts';
import './recording.css';

const clickSlop = 4;

type Press = { x: number; y: number };

function useWidgetDrag() {
  const press = useRef<Press | null>(null);
  const dragged = useRef(false);

  const end = () => {
    press.current = null;
  };

  // Linux drags the widget by its edges through the compositor instead (see
  // recording.css), since Wayland ignores a window moving itself.
  if (document.documentElement.dataset.platform === 'linux') {
    return {};
  }
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button === 0) {
        press.current = { x: event.screenX, y: event.screenY };
        dragged.current = false;
      }
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const start = press.current;
      if (!start) {
        return;
      }
      // A release can go missing (a system gesture mid-press); without the
      // button held the widget must not follow the pointer.
      if ((event.buttons & 1) === 0) {
        end();
        return;
      }
      const dx = event.screenX - start.x;
      const dy = event.screenY - start.y;
      if (!dragged.current) {
        if (Math.hypot(dx, dy) < clickSlop) {
          return;
        }
        dragged.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRecordingWidget('start', 0, 0);
      }
      dragRecordingWidget('move', dx, dy);
    },
    onPointerUp: end,
    onLostPointerCapture: end,
    onPointerCancel: () => {
      end();
      dragged.current = false;
    },
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      if (dragged.current && event.detail > 0) {
        dragged.current = false;
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}

function FinishingProgress() {
  const left = useLongestTranscriptLeft();
  const [mostLeft, setMostLeft] = useState(0);
  if (left > mostLeft) {
    setMostLeft(left);
  }
  const percent =
    mostLeft === 0 ? 0 : Math.round(finishedShare(left, mostLeft) * 100);
  const text = `Finishing the transcript: ${timeLeft(left)} of audio left`;
  return (
    <div className="recording-widget__finishing" title={text}>
      <div
        className="recording-widget__progress"
        role="progressbar"
        aria-label="Finishing the transcript"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={text}
      >
        <span
          className="recording-widget__progress-fill"
          style={{ blockSize: `${percent}%` }}
        />
      </div>
      <span className="recording-widget__left" aria-hidden>
        {shortTimeLeft(left)}
      </span>
    </div>
  );
}

export function RecordingWidget() {
  const [level, setLevel] = useState(0);
  const drag = useWidgetDrag();
  const recording = useLoadedRecording();

  useEffect(() => onRecordingLevel(setLevel), []);

  const open = (
    <button
      type="button"
      className="recording-widget__open"
      onClick={() => void showMainWindow()}
      aria-label="Open the app"
      title="Open the app"
    >
      <NodMark className="recording-widget__mark" />
    </button>
  );

  if (recording === null) {
    return <main className="recording-widget" {...drag} />;
  }

  if (recording.status !== 'recording') {
    return (
      <main className="recording-widget" {...drag}>
        {open}
        <FinishingProgress />
      </main>
    );
  }

  return (
    <main className="recording-widget" {...drag}>
      {open}
      <button
        type="button"
        className="recording-widget__pause"
        onClick={() => void pauseRecording()}
        aria-label="Pause recording"
        title="Pause recording"
      >
        <LevelBars level={level} live className="recording-widget__level" />
        <span className="recording-widget__pause-icon" aria-hidden>
          <span />
          <span />
        </span>
      </button>
    </main>
  );
}
