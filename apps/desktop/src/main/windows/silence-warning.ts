import { nativeTheme, screen, type BrowserWindow } from 'electron';
import type { SilenceWarning } from '../../shared/ipc.ts';
import { openFloatingPanel } from './floating-panel.ts';

const width = 344;
const height = 64;
const margin = 16;

// Below where the meeting suggestion shows, so neither covers the other.
function open(appUrl: string): BrowserWindow {
  const { workArea } = screen.getPrimaryDisplay();
  return openFloatingPanel(appUrl, {
    hash: 'silence',
    width,
    height,
    x: workArea.x + workArea.width - width - margin,
    y: workArea.y + margin + height + margin,
    // --color-surface
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181c' : '#ffffff',
  });
}

export function createSilenceWarningWindow(appUrl: string) {
  let card: BrowserWindow | null = null;
  return (warning: SilenceWarning | null) => {
    if (warning && !card) {
      const opened = open(appUrl);
      card = opened;
      opened.on('closed', () => {
        if (card === opened) {
          card = null;
        }
      });
    } else if (!warning && card) {
      card.destroy();
    }
  };
}
