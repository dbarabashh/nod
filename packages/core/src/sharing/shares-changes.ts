import { fromHex } from '../crypto/index.ts';

// The bytes are committed rather than built on each device, because a later
// Automerge could encode the same change with another hash under the same
// actor and sequence number, and the document would stop syncing.
export const sharesFirstChange = fromHex(
  '856f4a8337571a9e014400107a377c803ec5b9f93a6c281eb3c765ad0101000000061514340142045604570170027d06736368656d61057065657273057465616d73037f0102007f140200010300',
);

export const sharesFirstChangeHash =
  '37571a9e9664c91328351c7b71f51ae3f811b5bebeab9b98d7240a18d8d1012c';

export const sharesSetsChange = fromHex(
  '856f4a836a56f857017a0137571a9e9664c91328351c7b71f51ae3f811b5bebeab9b98d7240a18d8d1012c10d511aa9f692b4c140704bbf54bb95ea0010400000005153134014202560270027b07646576696365730d636c6f73656444657669636573056d6f76656408706565724b656d730a7465616d466c6f6f727305050005000500',
);

export const sharesSetsChangeHash =
  '6a56f857b851449c2156d165f2beac58b16bc89a3a086fcc161dbac295036b30';
