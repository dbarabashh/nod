# 0005: Post-quantum key exchange for shared vaults

- Status: proposed
- Scope: `packages/core/src/crypto`, `packages/core/src/sharing`, `apps/relay`, `apps/desktop/src/main/sharing`, `apps/desktop/src/main/sync`, `apps/mobile/src/lib/sync`

## Context

A large enough quantum computer breaks X25519 and Ed25519 (Shor's
algorithm). It does not break AES-256-GCM, SHA-256, HMAC or HKDF: Grover's
algorithm halves their strength, and 128 bits stay out of reach. Nobody can
say when such a computer exists, but ciphertext copied today can be opened
then. A relay keeps ciphertext and access lists for years, and anyone who
copies a relay's disk, or reads the hosted one later, keeps them too. So the
question is whether what sits on a relay now stays closed in ten years.

What 0001 and 0003 put on a relay, by what protects it:

- **Personal vaults and pairing are already safe.** The root key is 256
  random bits from the recovery phrase; every key derived from it is HKDF,
  every file AES-256-GCM, the relay token and the vault id HMAC and SHA-256.
  A phone gets the root key sealed under a secret that travels only in the QR
  code. No public key is involved.
- **One-to-one vaults are the weakest.** Their root key is X25519 between two
  static wrapping keys whose public halves are in identity cards, which are
  public. Someone with a quantum computer and the two cards has the root key
  and from it the relay token, so they can fetch the files themselves;
  nothing had to be recorded in advance.
- **Team vaults are next.** The root key is wrapped for each member under
  their static wrapping key, and for no-approval invites under the invite's
  wrapping key, and the wraps sit in the access list on the relay. Breaking
  one person's wrapping key opens every wrap ever made for them, in every
  team, and each key change wraps the old key under the new one, so one
  opened generation opens every one before it.
- **Signatures can wait.** Forging an Ed25519 signature needs the quantum
  computer at the time of the attack; there is nothing to record now and
  forge later.

TLS in every major browser, Signal, iMessage and OpenSSH have moved key
exchange to hybrids of ML-KEM (FIPS 203) and X25519 and kept classical
signatures, for the same reasons.

## Options considered

1. **ML-KEM alone.** It is young, and implementations have already had
   timing bugs. A hybrid stays as strong as X25519 if ML-KEM falls.
2. **ML-KEM and X25519 joined by our own combiner.** It works, but it is a
   construction of our own, and 0003 keeps the app to composing audited
   primitives.
3. **X-Wing** (`draft-connolly-cfrg-xwing-kem-10`): ML-KEM-768 and X25519
   with a fixed SHA3 combiner, specified and analysed as one KEM, implemented
   as `ml_kem768_x25519` in `@noble/post-quantum`.
4. **Also sign with ML-DSA now.** An ML-DSA-65 signature is 3,309 bytes and
   its public key 1,952: every sealed file would carry 3.3 KB more and every
   relay request a header of over 4 KB, against nothing that can be recorded
   today.
5. **A switch the user turns on.** A build that can't read the new format
   breaks in a team that turned it on exactly as in one that didn't, and
   keeping a classical wrap beside the hybrid one, so old builds still read
   the key, leaves the key as open as before. A vault moves on its own once
   every person in it can read the new format, which is the same choice made
   by the code instead of by a person.

## Decision

X-Wing for every key wrapped for or agreed with another person, signatures
unchanged, and no new format written into a vault until every person in it
has said that all their devices read it.

### Primitive

`ml_kem768_x25519` from `@noble/post-quantum`, which implements X-Wing as of
draft 10: a 32-byte seed, a public key of 1,216 bytes (the ML-KEM key, then
the X25519 key), a ciphertext of 1,120, a shared secret of 32, and
encapsulation with optional caller randomness of 64 bytes. The package is
MIT, depends on exactly the `@noble/curves`, `@noble/hashes` and
`@noble/ciphers` 2.4.0 core already pins, runs no install scripts, and is
plain JavaScript, so it runs on Hermes and in Electron. It is pinned to an
exact version and checked against the draft's three test vectors
(`src/crypto/kem.ts`).

Wraps encapsulate with fresh randomness from the library, since their AES-GCM
nonce is fixed; only the one-to-one derivation passes its own. ML-KEM rejects
implicitly: a wrong ciphertext decapsulates to a random secret, not an error,
so everything derived from a shared secret is authenticated before use (the
wrap by its GCM tag, the one-to-one move by its confirmation tag).

A KEM public key is usable only if its X25519 half is spelled canonically
(top bit clear, below 2^255 - 19) and an encapsulation to it succeeds. X25519
reads other spellings as the same point, but X-Wing hashes the bytes as
given, so a key spelled another way takes encapsulations its owner can never
open; and a key whose X25519 half is of small order or whose ML-KEM half isn't
reduced makes every encapsulation throw, so a card naming one would stop
every key change that wraps for it. Cards with such a key are refused, by
clients and relays, as 0003 refuses small-order wrapping keys.

### Identity, version 2

A person's identity gains a **KEM key**: an X-Wing key pair from the seed
HKDF-SHA256(root key, salt `nod:vault`, info `identity-kem`, 32 bytes). It is
derived from the root key like the other identity keys, so there is nothing
new to back up.

A **version 2 card** extends the version 1 card rather than replacing it:
`nod-id:v2:<base64url>` over the 128 bytes of the version 1 card (signing
public key, wrapping public key, their `nod:sig:card:v1` signature), then the
KEM public key, then the signing key's signature over all of it under
`nod:sig:card:v2`. That is 1,408 bytes, 1,888 characters. The version 1 card
is its first 128 bytes, so a device that learns a person from a version 2
card can still store a version 1 card where older builds read one. The
identity is still the signing public key and the identity code doesn't
change, so two people who compared codes don't compare again.

A version 2 card is accepted only if both its signatures verify and its KEM
key is usable. A card's version only goes up, and an identity's KEM key never
changes, since it is derived from the root key: a device that has seen an
identity's version 2 card refuses a version 1 card for it, and stops a share
with an error when a second, different version 2 card appears for the same
identity, which only a stolen signing key can make. The validator does the
same for teams (below).

### Saying what a device reads

Each feature has a name: `card:v2` covers version 2 cards and `cardChange`,
`wrap:v2` covers hybrid wraps and `hybridOnly`, `one-to-one:v2` covers the
one-to-one move. A device knows the names its build reads.

**In the personal vault**, every device publishes
`devices/<device>/features.bin`, sealed under the vault's file key with
context `features:<vault id>:<device>`, holding `{ schema: 1, reads: string[], floors: string[], at: number }`, and writes it again at least once a week. The time
is inside the sealed file, so a relay can't make an old device look active.

A person's devices are kept in the `shares` document as flat sets that are
only added to. `devices` holds, keyed by device id, when each device folder
of the personal vault was first seen (the seven-day wait below counts from
the newest of these, so it survives a restart); it lists every folder
that has held a file which opens under the vault's file key with a context
naming that folder's device, so a relay can neither invent a device nor copy
a real file into a made-up folder. `closedDevices` holds
`<device>:<time>` for every time the person forgot a device (0001); a
closing notice closes the whole vault, so its devices move to another one. A device counts while it is in `devices` and its features file's sealed time
is later than its latest entry in `closedDevices`, allowing five minutes for
clocks, so a device that
left can't come back by a concurrent write, which Automerge would otherwise
let win over a delete, and one reinstalled under the same id counts again
once it writes. Forgetting is cleanup, not revocation (0001), so a forgotten
device also counts again once a file in its folder that only the vault's
key could have sealed changes after the forgetting, as the place reports it:
a place that lies about that time only holds the person back. A phone has no
way to forget a device yet, so a person with only phones keeps a lost
device until one of their computers forgets it. A device that leaves the vault doesn't delete its features
file, since a missing file is one a relay may be hiding: it writes a last one
that says it left, and stops counting; a relay can hide that file, which only
keeps counting what the device read. A features time more than five minutes ahead of the reading device's clock
is ignored, and each `closedDevices` entry takes the later of the time the
device was forgotten and the closed device's last features time, so a clock running ahead
can't keep a closed device counted. A counted device whose features file is
missing, or older
than 30 days, reads nothing, so a device on a build from before release A,
which never writes a features file, holds its person back. What a person
reads is the intersection of what all their devices read.

A device the vault has never shown a release A device doesn't count yet. A
device states nothing in a shared vault until it has read its own person's
vault once after starting. A statement that reads less than the last one
is published at once. One that reads more waits until no new device folder
has appeared in the personal vault for seven days (a first-seen time more
than five minutes ahead of the device's clock is left out), which gives a newly paired
phone or a folder transport time to show up. The wait is `newDeviceQuietMs`
in `packages/core/src/sharing/release.ts`: 0 while Nod is a prototype with
no release an older build could be running, so a new person is post-quantum
from their first rounds, and `featuresQuietMs` (seven days) once releases
begin. A relay
that hides a device from the day release A is installed, and keeps hiding
it, can still make a person look as if they read more than they do; that
device then fails visibly in a team and stops receiving a one-to-one peer's
new notes until it updates. That is the one place where hiding is not merely
holding a vault back, and it needs a relay that serves both the personal and
the shared vault and hides a device for weeks.

**In a shared vault**, every device of the person that syncs it publishes
`devices/<blinded device>/features.bin`, a version 2 file holding that
intersection and the time it was made. A person's statement covers devices
that never write to the shared vault, such as a phone that only reads.
Readers in a team can't write files today; a release A relay lets them write
this one file in their own folder, up to 1 KiB, and nothing else. What a
person reads in a shared vault is the intersection of all their files there
that are less than 8 days old (a device restates itself weekly); a file
whose time is more than five minutes ahead of the reading device's clock is
ignored, so one written on a wrong clock can't stand forever. A relay can
serve an older file again, which may read more than the newer one: a device
keeps the newest time it has seen for each person's device and ignores an
older file, and the 8 days bound the replay for a device that never saw the
newer one.

A device writes a new format into a shared vault only when every member the
list names (in a team, not counting pending invites and requests) or both
people (one to one) read it. The app shows who a vault is waiting for. A
relay can hide a features file, which only keeps the vault on the old
format; it can't make one up. A device that has been away longer than 30
days shows that a newer Nod is needed for the vault and loses nothing it
holds.

### Hybrid wrap

Wrapping for a recipient whose card is version 2 encapsulates to their KEM
public key, derives the wrapping key as HKDF-SHA256(shared secret, salt
`nod:vault`, info `wrap:v2` followed by the SHA-256 of the ciphertext, 32 bytes; HKDF as
most libraries implement it takes at most 1,024 bytes of info, and the
combiner already binds the ciphertext), and seals
with AES-256-GCM under an all-zero nonce, since the key is fresh each time,
with associated data

```
nod:wrap:v2:<vault id>:<record type>:<key id>:<recipient wrapping public key, hex>:<SHA-256 of recipient KEM public key, hex>
```

with the vault id empty in the root record, as in 0003. A wrap is the
ciphertext followed by the sealed key: 1,168 bytes, 1,558 characters, still
keyed by the recipient's wrapping public key in a record's `wraps`. The same
seal, with the context of 0003 for names, carries the display name a joiner
sends an inviter whose card is version 2.

The validator requires the wrap that matches the card a member has in the
list, 80 bytes for version 1 and 1,168 for version 2. So every build from
release A on writes hybrid wraps for version 2 recipients; otherwise an admin
on release A couldn't add or remove anyone once one member moved.

### Upgrading a team

- **`cardChange`** replaces a member's own card with their version 2 card:
  same identity, same wrapping key, signed by that identity, for themselves
  only, and once: the validator refuses a second one, since a KEM key never
  changes. The list's state keeps the highest card version it has seen for each
  identity, and keeps it after the identity is removed; the validator refuses
  a lower one in `cardChange`, `accountsAdd`, `requestJoin`, `inviteJoin` and
  `requestAccept`. It also keeps the SHA-256 of each identity's KEM key and
  refuses a card with a different one on every path, including an identity
  removed and added again.
- **Invites** made once the team reads `card:v2` carry `kemPublicKey`
  (base64url) in the `invite` record and its seed in the invite file, and are
  shared as `nod-join:v2:` links with invite file schema 2. The schema 2
  file adds `kemSeed`, the 32-byte seed of the invite's X-Wing key in hex,
  names the inviter by their version 2 card, and is signed under
  `nod:sig:invite:v2` over the schema 1 fields and the seed; a device refuses
  a file whose schema doesn't match its link's version. A joiner on release
  B joins through a schema 2 invite with its version 2 card. A KEM public key need not be unique in a list: a card can't prove it holds
  one, so refusing a second use would let anyone in the list block its owner's
  `cardChange`, and a wrap to a borrowed key opens only for the key's owner, who
  can read the vault anyway. A no-approval invite with one
  gets a hybrid wrap.
- **The post-quantum rotation** is any key change with `hybridOnly: true` in
  its `keyChange` object, so a `keyChange`, `accountsRemove`,
  `permissionChanges` or `inviteRevoke` may carry it. An owner or admin
  device adds it once every member's card is version 2 and no no-approval
  invite with a classical wrap is younger than seven days; older ones can't
  be opened anyway, since their invite files are gone (0003), and the
  rotation retires them like any other. The invite's age is the time in its
  record. Several devices may try at once; the
  list takes one (compare-and-append, 0003), and a device whose append lost
  re-reads the list and appends nothing if the condition no longer holds.
- **After it**, the validator refuses every version 1 card and every
  classical wrap in that list, in every record, so nobody brings the team
  back to classical wraps, and someone on an older build is told to update
  Nod to join.

Every device that has read from the relay a list with the post-quantum rotation
records its id in the person's `shares` document, in a map
`teamFloors`, a flat set of `<vault id>:<record id>` keys that is only added
to, so two devices that saw different lists both keep what they saw; every
device of that person refuses a list of that team that doesn't contain every
rotation recorded for it, keeping the list it had and showing the team's
error instead. The floors it holds a list to are those in its own
`teamFloors`, those in the features files of its person's other devices
(which it also adds to its own `teamFloors`, so a relay that later hides
those files can't make it forget them) and the prefixes its pairing offer
carried. Every device also copies the floors into its
personal features file, whose time is sealed inside it. A device paired by QR code gets
the floors in the sealed pairing offer (0001), which never passes through the
relay. Builds before release A read at most 4 KiB of offer and only its `key`
and `relayUrl`, so floors are sent as 16-byte vault ids and 16-byte record id
prefixes, about 70 characters a team; the size counted is the sealed offer, nonce, tag and
`relayUrl` included, with a test at the boundary; an offer that would still
be too large leaves them out, and the phone then waits as a restored device does.
The floors go after `key` and `relayUrl` as `floors`, an array of 64 hex
characters each (vault id, then record id prefix), at most 64 of them; an
offer from a computer with no floors to give carries an empty array, which
is not the same as leaving them out. A computer that is itself still waiting
as a restored device leaves them out. A list must contain a record whose id
starts with each prefix of its vault. What holds a device back is not how
it arrived but that it has no team state of its own: a device restored from
the phrase, and a phone whose offer left the floors out. The app tells the
session when a vault is restored: the desktop app when words entered on it
are first loaded with a folder or relay to sync through (it keeps a
`restorePending` flag in its sync settings from entering the words until
sharing has loaded them that way, so entering them before choosing a place,
or a load that fails, still counts), and the phone
app when it pairs with a phrase it didn't already sync with and the offer
carries no floors. A device that only updated to release A, or that made a
new phrase, never waits. One the app loads with no folder or relay of its
own has no other device's file to wait for, so the wait doesn't hold while
it has none, but its start stays stored for when a place comes back; a
restored load starts the wait even where an older local file says it isn't
waiting. A phone
reinstalled on iOS, whose Keychain keeps the key and the device id (0001),
loads like one that only updated and doesn't wait either: telling the two
apart would mean inferring a restore from missing local files, which would
hold back every device that updates without having shared anything. The
reinstalled phone holds the person's floors again once it syncs their
shares list, so only a rotation it never synced is open to it, the same
window this section leaves open for any new device. Such a device
records when it started in its local data, which an uninstall wipes, never in
secure storage (a file beside the shares list, sealed with the same local key,
that never syncs; on the desktop it sits in the app's data folder, which a
system backup may copy, though it holds only times, floors and team ids,
sealed), and appends nothing to a team until it has merged floors from
the features file of another device in `devices` whose sealed time is no
earlier than that start, less five minutes. The start is the later of its
clock and the newest sealed time it has read, so a clock running behind
doesn't let an older file through; since nothing has been read when the
start is recorded, at the first load, that is its clock. Devices that are
forgotten (later than their last features file) or that left don't hold it
back, and forgetting every other device ends the wait for good: that is
the person saying the others are gone, recorded in their shares list. A
farewell file alone never does: a relay could replay an old one, so a
device whose others all left counts as having none in sight. A file that itself carries `waiting` doesn't
count either, since a device that is waiting has no team state to hand on;
two restored devices never release each other. When no device that could
answer is in sight, not even a forgotten one, it trusts the list the relay
serves, like a person restoring from paper, but only if no team it knows
lists its identity (or is still unread), and only for as long as that
holds: a relay that hid every folder at first and shows one later puts it
back to waiting. If a team does list its identity, a relay hiding all of
the person's folders would otherwise release it, so the device waits for
the person: the desktop app shows, under Settings → Teams, that none of
their other devices can be seen, with a button that ends the wait after a
dialog main draws asks them to confirm they lost the others (the session's
`stopWaiting`, which refuses unless the device still waits for the person,
checked again after the dialog). The phone app has no such button; a phone in that state
waits until the person confirms on a computer of theirs, whose fresh
features file, no longer waiting, then releases it. A person whose only
device is that phone stays held back until the phone app gains the same
question. A device in `devices` that
never writes a features file (a build from before release A, or one lost
and not forgotten) keeps it waiting until it is forgotten. The wait guards
every record a device appends to a list it holds, except in a team it made
or joined itself while waiting; creating a team and joining one are not
appends to a list it holds. The app shows why a change it was asked for
waits. A floor a pairing offer carried as a prefix stops holding a list
once the record it names is dropped as a fork, as any other floor does.
Every device rewrites its features file the first time it proves a device
folder in its own vault (opening a file there with the vault's key, so a
folder name nothing opens in costs no write), and whenever another device's
features file says it has waited, as a restored device, since after this
device last wrote: the waiting device writes that start as `waiting` in its
own features file, an optional field older builds ignore. So a device that
comes online after the restore provides a fresh file, even when its folder
was seen before, and a relay can't feed the restored device a genuine but
older file from before the rotation; a file from a clock more than five
minutes ahead is read again once this device's clock catches up; a relay
that hides every such file
only keeps it waiting.

This covers the rotations another device had recorded when it wrote that
file. A rotation that lands after it, and that the relay keeps from the new
device, is the same withholding 0003 can't prevent for any device: the new
device may append to the list from before it. When it later learns a floor
its list lacks, it drops that list, takes the relay's refusal as 0003 does,
and seals again under the key after the rotation every note it wrote in the
meantime. In practice: when the relay serves a list that holds every floor
but doesn't extend the one this device kept, and the kept one lacks a floor,
the device takes the served list as a new joiner would, reads every file of
the vault again, and publishes once more every note and member document it
holds, sealed under the current key; which teams still need that is kept in
its local data, so a restart doesn't skip it. Records it appended to the
dropped list are gone with it. A rotation of its own on the dropped list
became a floor once it read that list back from the relay; the device marks
it dropped in `teamFloors` (the key followed by `:dropped`, which older
builds don't parse), and no device of the person holds a list to it again.
A floor that the kept list itself holds doesn't stop the drop, and a device
records the floors of a list it reads even when that list then lacks
another floor, so the device on the fork learns which list to drop. Its classical wraps on the dropped list stay as exposed as any
written before the rotation. That window, between a rotation and the
moment a new device first hears of it, is the risk this design leaves open. A person who lost every device and restores
from paper has no such file, and trusts the list the relay serves, like a
new joiner. So
a relay can't hand a new device of a member a list cut off before the
rotation and have it append classical wraps to a fork. Someone joining the
team for the first time has no such record and trusts the list the relay
serves, as 0003 has them do.

Generations before the post-quantum rotation keep their classical wraps in
the list, and the files sealed under them stay as safe as they are today.
Until it happens, the team's details show which members haven't moved.

### One-to-one vaults, version 2

The vault of 0003 stays and becomes the place the two sides meet. Each
person publishes their version 2 card there (`devices/<blinded
device>/card.bin`, a version 2 file under the context `card:<vault
id>:<identity>`, up to 4 KiB), and a device that reads
the peer's card checks that it names the identity the share was made with.
Neither side ever deletes `card.bin` or `kem.bin` while the share lives: a
device that leaves keeps them in its folder, and only stopping the share
removes them.

Once both people's features files list `one-to-one:v2`, every device of the
lower identity L derives

```
coins     = HKDF-SHA256(L's root key, salt `nod:vault`,
                        info `one-to-one-kem:<H identity>:<SHA-256 of H's KEM public key, hex>`,
                        64 bytes)
(ct, ss)  = X-Wing encapsulation to H's KEM public key with coins
root key2 = HKDF-SHA256(X25519 secret of 0003 || ss, salt `nod:vault`,
                        info `one-to-one:v2:<L identity>:<H identity>`, 32 bytes)
confirm   = HMAC-SHA256(root key2, `nod:one-to-one:confirm`)
```

with identities in base64url as in 0003, and HKDF called for 64 bytes
directly, since `deriveKey` gives 32. L publishes `devices/<blinded
device>/kem.bin`, a version 2 file under the context
`kem:<vault id>:<L identity>:<H identity>`, holding `ct`, the SHA-256 of H's
KEM public key and `confirm`. The context and the signature tie it to this
vault and these two people, so a relay can't move L's `kem.bin` from another
share into this one.

Every device of L gets the same `ct` and `ss` from its own root key, so
nothing is stored or handed between them, as long as they all derive from the
same card of H: the first version 2 card of H a device of L verifies is
pinned in L's `shares` document, in `peerKems`, a flat set of
`<identity>:<SHA-256 of the KEM public key>` keys that is only added to. Two
keys for one identity, from a different card or from two devices pinning
different ones at once, stop the share with an error rather than derive a
second vault. H's devices take `kem.bin`, check
that L signed it and that it names H's KEM key, decapsulate, and move only if
`confirm` matches the key they derived; a mismatch stops the share and says
so. The X25519 secret is in the derivation because only L and H can compute
it: anyone can encapsulate to H.

The second vault takes its file key, relay token and id from root key2 as
0001 does. The move:

1. a device of L publishes `kem.bin`, and publishes it again whenever no
   `kem.bin` in the vault holds exactly what it derives, so H's devices can
   still find one after the publishing device left. Every device of L, on
   any build from release A, reads the second vault as soon as it can derive
   it from the one pinned card, but keeps writing to the first until H's
   statement (its signed `features.bin`) shows up in the second vault, then
   writes new copies only there; so a `kem.bin` the relay withholds or
   spoils leaves both sides on the first vault, and no device of L depends
   on the one that published `kem.bin` to move;
2. a device of H that confirms `kem.bin` writes new copies only to the
   second vault;
3. each person's devices record the move in their `shares` document, in a
   map `moved: { [identity]: <time> }` beside `peers`, the time this person
   first moved (builds before it wrote `true`, still read as moved with no
   time), which is only added to,
   so older builds that rewrite a `peers` entry can't drop it; a stopped
   share stays stopped whatever `moved` says;
4. at the move, each side publishes every live note it holds into the second
   vault, and removes a note's copy from the first vault only once the
   peer's copy of that note in the second vault includes every change of its
   own.

The sets `devices`, `closedDevices`, `moved`, `peerKems` and `teamFloors`
come into every `shares` document through one second fixed change. Its bytes are a constant committed in core, as are
the bytes of the first change `createSharesDocument` makes today, which then
applies that constant instead of building it: the second change is built
once from `Automerge.init` and that first change, under its own fixed actor
(`shares:1:sets`), at time 0, depending only on that first change, making
the five maps empty. `createSharesDocument` applies it with
`Automerge.applyChanges`, and so does loading or merging any `shares`
document, so documents made before release A get it too and every device
holds the same bytes, whatever Automerge version later builds it with. It is
never built on a device, where a future Automerge could encode it with
another hash under the same actor and sequence number, which would stop the
document syncing or leave two competing maps. The schema stays 1, since
older builds read only `schema`, `peers` and `teams` and ignore other keys. After applying them a device checks that no dependency is missing and that
the second change is among the document's heads or their ancestors, and
stops syncing the document with an error otherwise, rather than go on
without the sets. A test checks the first change's exact hash, and that both constants still
match a fresh build under the pinned Automerge, and that two documents with different histories each take it and
merge to one set of maps.

A device follows the move before it syncs the first vault's notes, so one
that moved before a restart never writes there again. Once it moves, it
keeps the second vault's root key in the person's shares list, in the
`moved` set under `<peer identity>:<key hex>` (older builds parse only
identity keys there and skip it); the list is sealed with the person's vault
key like their notes. Every device of the person then opens the second vault
from that key, without `kem.bin` or the peer's card, so neither a relay that
withholds them nor a peer that took them away can hold a moved device back
or keep it from removing its copies. A device that finds `moved` for a peer
but has no kept key and can't open the second vault writes nothing to the
first vault either: it only reads and merges there, shares nothing new with
that peer, and says so, since sending notes that existed only under hybrid
keys to the classical vault would hand them to an attacker that stores them
now and breaks them later. Devices that have moved
keep reading the first vault for as long as the share lives and merge what
they find there with the ordinary per-note merge of 0003. The share shows a
warning when something new arrives there more than a day after this device
moved, since it was written by a build that hasn't moved; what arrives
sooner is the move itself (L writes there until it sees H in the second
vault). The grace counts from the time in `moved`, and the time of the last
warning is kept in the device's local data, so neither starts again at a
restart. The warning clears after a week without another such arrival. A
relay that withholds `kem.bin` keeps both sides on the first vault, the same
withholding 0003 already can't prevent. A `kem.bin` that opens and verifies
as L's for this vault and pair but doesn't confirm stops the share and says
so; one that doesn't open or isn't L's is ignored. Stopping a share, or
changing the phrase, which stops it as in 0003, removes this device's copies
from the first vault and from every second vault it may have used, which for
a share stopped over two pinned keys means each one a pinned card derives,
and each kept key. In the first vault it leaves `stopped.bin` in their place:
`{ stoppedAt, epoch }`, signed by the identity with the vault's file key
under the context `stopped:<vault id>:<device folder>:<identity>`, so a relay
can neither forge a stop nor move one to another share or folder. `epoch`
counts the person's stops and re-adds of that peer, which their shares list
keeps as keys of its `moved` set (`<identity>:<epoch>:stop` with the time,
`<identity>:<epoch>:add`), where older builds don't parse them, so edits
made at once on two devices merge into one set instead of one peer entry
replacing the other. The newest event decides, a stop winning a tie, and
stopping a share already stopped changes nothing. The peer entry is still
written whole for older builds, with the epoch alongside. An entry without
it was written by an older build: with no events it decides alone, at
epoch 0, and where it says otherwise than the newest event, that build
stopped or added the peer after it, which counts as one epoch later. An event
of the person's in the vault of a later epoch than their shares list knows
comes from a device whose list hasn't arrived, or never will: a device that
reads it while the share is live takes it into its list as it is (a stop
of the list's own epoch too, since a stop wins a tie). Such an event
was made by a device that had seen the list's epoch, so it is the newer:
a stop the device only carries over (held while no place was connected,
or brought by its list) gives way to it, and a stop the person clicks now
takes its epoch, where a stop wins the tie, recording it in the list
first, so the latest click stands and the list and the vault agree. Every
stop a device says goes into its list, also one the list only counts from
an older build's entry, and so does a device's own resume, before it is
written, so that build's next re-add or stop counts as newer. An event
that leaves the share stopped or live as the list has it adds only its
key and leaves the peer entry as it was, so an older build's change made
at the same time isn't overwritten in the merge by bookkeeping. A shares list that is lost and started again counts
from epoch 1, so a stop of a later epoch left in the vault stops the share
again once it is added back; adding it back once more passes it. A stop that a full vault or a write limit refuses
is said again later; only an older relay's refusal loses it. A stop still
to be said waits until the shares list has been read, which may have
brought a re-add. The epoch orders the events of a person's devices whatever their
clocks say; the time is only shown. The other side takes the person's event with the highest epoch, a stop winning
a tie. If it is a stop, it shows that the person stopped sharing and when,
sends nothing more to them in either vault, keeps the notes it got
read-only, and offers to remove the share, which takes its own copies out of
both vaults. The stop is recorded in the shares list first and then written,
before the copies are removed; until a place has taken it, the device keeps
it in its local data and tries again each round, across restarts. A place
that refuses the file (an older relay) still has the copies removed, and
only the notice is lost. A device whose shares list has the share live, at an
epoch above its person's newest stop, writes `{ resumedAt, epoch }` in its
own folder. A device whose list hasn't yet brought a stop over holds an
older epoch, so it writes nothing that outranks the stop; a stop left by a
device that never comes back loses to a resume of a later epoch, and one of
a later epoch than the list knows is taken into the list; and an old stop the relay
puts back in place of a resume holds only until that device syncs again.
The other way round, a relay that puts an old resume back in place of a stop
from a device that has since stopped syncing the share keeps the share
looking live, as withholding the stop would; the shares list's `moved` still
keeps every device off the first vault. A re-add and a stop made at the
same time on two devices of the person share an epoch, and both sides then
see the share stopped until the person adds the peer again; a re-add made
by a build without these keys leaves the share looking stopped to the other
side.
Where a device's derived second-vault key differs from a
kept one, the derived key wins, since it is the one its `kem.bin` hands the
peer; the kept one is used only to remove copies.
It looks into a derived second vault only once this person has `moved`
there, since opening a vault registers it on a relay, and one it can't reach
is taken as holding nothing of this device's.

### Relays

The validator ships in `@nod/core/sharing`, and both relays bundle it, so a
relay accepts the new records only once it runs release A. Its limits are not
in core: they are set in `apps/relay/server.ts` and
`apps/relay/vercel/relay.ts`, and both change.

A relay from release A on answers `GET /v1/features` with the names it
accepts. A client writes new records and files through a relay only after
that answer names them; a relay that has said it accepts them and then
refuses one is an error the app shows, not a reason to go back to classical
wraps. Against a relay that doesn't answer, a client from release B creates
and joins teams with version 1 cards and classical wraps, as today, and the
team's details say the relay doesn't support post-quantum protection.

**Lists are read in pages.** The hosted relay answers from a function whose
response can't exceed 4.5 MB, and a list may already be 8 MiB, so a large list
can't be read from it today. From release A,
`GET /v1/vaults/<id>/acl?after=<record id>` returns the records after the
one named, at most 2 MiB at a time, with a header naming the last record
returned and whether more follow. An empty `after` starts at the root, so a device that holds no list yet reads it in pages too. Clients keep the list they last validated
(0003) and ask only for what follows it, so a change in a large team costs
its devices the new records, not the whole list again. Relays cache pages,
not whole lists.

A page's first record must name the record asked after as its previous one, and every later record the one before it, except a join record, which follows nothing (0003). A relay that doesn't know the
record asked after answers 404, which the client takes as a list that went
back, not as a reason to fetch it all again, and shows it as 0003 shows a
list that doesn't extend the last one. So the list a device keeps grows only
by records it has read back from the relay, never by one it appended and
hasn't seen confirmed. A `GET` without `after` still returns the whole list,
as today, for builds from before release A, and a client sends `after` only
to a relay whose `/v1/features` names list pages. A device decides nothing on a list
it has read only part of: no gate, no rotation and no wrap until a page says
nothing more follows.

Hybrid records are larger, and the limits grow with them:

| limit                                                         | where                                | now                              | release A                                                                  |
| ------------------------------------------------------------- | ------------------------------------ | -------------------------------- | -------------------------------------------------------------------------- |
| record body (`maxRecordBytes`)                                | `sharing/team-place.ts`, relay rules | 256 KiB                          | 1 MiB                                                                      |
| list size (`listBytes`, `maxListBytes`)                       | both relays, `sharing/team-place.ts` | 8 MiB                            | 32 MiB                                                                     |
| `listReserveBytes`                                            | both relays                          | 1 MiB                            | 2 MiB                                                                      |
| `listOwnerReserveBytes`                                       | both relays                          | 512 KiB                          | 1 MiB                                                                      |
| list response                                                 | both relays                          | whole                            | 2 MiB pages                                                                |
| card length (now `maxNameLength`)                             | `sharing/access-list.ts`             | 400                              | 1,888, its own limit                                                       |
| sealed name length (`maxNameLength`)                          | `sharing/access-list.ts`             | 400                              | 2,048                                                                      |
| `isWrap`                                                      | `sharing/access-list.ts`             | 80 bytes                         | 80 or 1,168 bytes                                                          |
| `isBase64Url`                                                 | `sharing/access-list.ts`             | 4,096                            | unchanged; the largest new field is 1,888                                  |
| `maxInviteFileBytes`                                          | `sharing/team-place.ts`              | 8 KiB                            | unchanged; a version 2 file adds about 3.1 KB                              |
| `features.bin` (`maxDeviceFeaturesBytes`, `maxFeaturesBytes`) | `sharing/relay/rules.ts`             | none                             | 64 KiB in a personal vault (it carries team floors), 1 KiB in a shared one |
| file paths                                                    | `sharing/relay/rules.ts`             | notes, members, meetings, shares | also `features.bin`, `card.bin`, `kem.bin`                                 |

A `keyChange` for 500 members, the relay's limit, is about 830 KB: the owner
reserve holds one and the repair reserve two, so the guarantee of 0003 that a
list someone filled can still lose them and rotate still holds. A list of
32 MiB takes about 35 such rotations; a team that large and that busy will
need its list compacted, which is a decision of its own.

### Rollout

**Release A reads, and writes only what a list requires.** Core and both
relays get the validator rules, the limits, list pages, the file paths and
`/v1/features`. Devices publish features files and write hybrid wraps for
version 2 recipients. A release A device follows a one-to-one move a
release B peer or one of its own release B devices started: it reads the
second vault, writes its copies and statements there once moved, and records
`moved` and `peerKems`. They don't write a version 2 card, `cardChange`, an
invite KEM key, `hybridOnly` or anything of the one-to-one move. A list,
invite link or invite file that uses a record type, a field or a version the
device doesn't know says that a newer Nod is needed, checked before the list
is parsed as a whole, so the next format change fails visibly too.

**Release B writes** the rest, no sooner than six weeks after A, and only
where the features files allow: in a team, only while every member the list
names reads the feature, the team's relay names it in `/v1/features`, and
the device isn't waiting as a restored one. A member then writes its own
`cardChange` once its card in the list is version 1, invites carry KEM keys,
people added by card go in with their version 2 card, and an owner's or
admin's device adds the rotation when it is due. Owners' devices encapsulate for up to 500
members in one rotation; on mobile that runs off the JS thread (`expo.md`),
and is measured on a low-end phone before release B.

A person still on a build from before release A holds back every vault they
share until they update or leave it, since they never publish a features
file. A person on such a build whose join request is accepted after a member's
`cardChange` can't read the list they joined, and is told a newer Nod is
needed only from release A on. Such a build can't read a list larger than
8 MiB from any relay, or larger than 4.5 MB from the hosted one, which is
true today already, and hybrid wraps make a list reach that size about
fourteen times sooner; it says the list could not be read. The hosted relay answers a whole-list request it can't serve with a 413 and
a body saying a newer Nod is needed; those builds don't read the body and show
their message for a 413, that the item is too large to sync through the
relay, which is visible but misleading, and can't be changed in them.
Someone on such a build who opens a `nod-join:v2:` link is told the
link isn't valid rather than to update; that is the one place the old build
can't be taught a better message.

## Consequences

- New dependency that ships in both apps: `@noble/post-quantum`.
- Features files in a person's own vault are sealed with the vault's key, so
  anyone holding the phrase, a lost device that was forgotten but never
  moved to a new phrase included, can write one for any device id and make
  that person look as if they read more. A relay can't; changing the phrase
  is the answer to a lost device, as it is for its meetings.
- Wrapped keys grow from 80 to 1,168 bytes and cards from 181 to 1,888
  characters. A card is still pasted as text; one in a QR code would be
  dense.
- Lists can hold 32 MiB and are read in pages; each rotation of a large team
  adds close to 1 MB.
- Every vault gains features files, teams gain `cardChange`, `hybridOnly` and
  invite KEM keys, one-to-one vaults gain `card.bin` and `kem.bin`, the
  `shares` document gains the `devices`, `closedDevices`, `moved`,
  `peerKems` and `teamFloors` maps, and relays gain `/v1/features` and list pages, each with tests
  that can fail.
- What was sealed before a team's post-quantum rotation, or in a one-to-one
  vault before it moved, stays as safe as it is today.
- One person who doesn't update holds a shared vault on classical wraps, and
  the app says who.
- The relay can't enforce the features gate. A member who writes
  `cardChange` before everyone reads `card:v2`, on a build that ignores the
  gate, leaves members on builds from before release A unable to read the
  list; they see that a newer Nod is needed. Their admins can't remove that
  member until they update.
- A reader can now write one small file per device folder, in at most four
  folders, so the relay limits what a reader can store.
- Signatures stay Ed25519, and every signed format already carries a version
  or a versioned purpose, so moving them to a hybrid with ML-DSA is a later
  decision of its own.
