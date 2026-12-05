// What a person sees once the other side of a one-to-one share stopped it,
// under that person's code.
export function peerStoppedLine(
  stoppedAt: number,
  format: (at: number) => string,
): string {
  return `Stopped sharing with you on ${format(stoppedAt)}. The notes you got stay on this computer.`;
}
