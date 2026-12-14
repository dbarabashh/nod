// Chromium on Linux seals with a key built into itself when no keyring answers,
// and tags that output `v10`; a keyring's key is tagged `v11`.
export function sealedWithBuiltInKey(
  platform: NodeJS.Platform,
  sealed: Buffer,
): boolean {
  return platform === 'linux' && sealed.subarray(0, 3).toString() === 'v10';
}
