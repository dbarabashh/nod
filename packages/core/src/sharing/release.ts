// Release B's writes of 0005 (version 2 cards, `card.bin`, `kem.bin`, the
// one-to-one move and the post-quantum rotation of a team). On while Nod is
// a prototype with no release that an older build could be running; once
// releases begin, they wait at least six weeks after release A, until few
// devices are on builds that can't read what they write.
export const writesVersion2 = true;

// How long a statement waits after a new device of the person appears
// before it reads more (0005). The week covers a device on a build that
// can't read the new formats; a prototype has no such builds, so a new
// person is post-quantum from their first rounds. Set it to
// `featuresQuietMs` once releases begin.
export const newDeviceQuietMs = 0;
