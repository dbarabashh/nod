export function pauseCountdown(pauseInMs: number, elapsedMs: number): string {
  const seconds = Math.max(0, Math.ceil((pauseInMs - elapsedMs) / 1000));
  return seconds === 0 ? 'Pausing…' : `Pausing in ${seconds} s`;
}
