import type { SpeechGpu } from './protocol.ts';

// macOS and Windows run speech on the default builds. Linux has no Metal, so
// it gets the Vulkan build, until Vulkan fails once in this version of the
// app: a new version tries it again, since drivers and builds change.
export function speechGpu(
  platform: string,
  failedIn: string | null,
  version: string,
): SpeechGpu {
  return platform === 'linux' && failedIn !== version ? 'vulkan' : 'default';
}
