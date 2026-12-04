import { featuresPath, meetingPath, sharesPath } from './layout.ts';
import { RequestRefused, type Transport } from './transport.ts';

// Takes this device's files out of a vault it leaves: its meetings and its
// shares list. Its features file is replaced by the farewell the caller
// seals (`farewellFile` in sharing), or removed when there is none. Deletions stay for devices that haven't seen them, so the
// caller passes the ids it still holds. A place from before sharing never
// held a shares list and refuses its path, and one from before 0005 the
// features file's; that is no failure to leave.
export async function removePublishedFiles(
  transport: Transport,
  deviceId: string,
  meetingIds: string[],
  farewell?: Uint8Array,
): Promise<void> {
  for (const id of meetingIds) {
    await transport.remove(meetingPath(deviceId, id));
  }
  for (const path of [sharesPath(deviceId), featuresPath(deviceId)]) {
    try {
      if (farewell && path === featuresPath(deviceId)) {
        await transport.write(path, farewell);
      } else {
        await transport.remove(path);
      }
    } catch (failure) {
      if (!(failure instanceof RequestRefused && failure.status === 400)) {
        throw failure;
      }
    }
  }
}
