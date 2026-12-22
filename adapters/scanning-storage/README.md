# Scanning storage decorator

Wraps whatever storage adapter Ghost is configured with -- local disk or S3 --
and refuses a known-bad upload before it ever reaches the wrapped adapter.
Design: `ghost-platform-docs/19-try-it-now-design/07-safety-toolbox.html`,
including its later amendments on the verdict-channel timeout/hold ruling
and on which storage backend the professional tier runs, and the
cross-document review that found the coverage gap an earlier,
inheritance-based draft of this component left.

`src/ScanningStorageAdapter.js` is copied by the root `Dockerfile` into
Ghost's internal storage adapters directory,
`core/server/adapters/storage/`, alongside the sibling files it requires and
alongside the built-in adapters (`LocalImagesStorage.js`,
`LocalMediaStorage.js`, `LocalFilesStorage.js`, `S3Storage.js`) it wraps by
name. It is never placed in the content directory, which a tenant can write
to. It is inert until a tenant's config selects it for a storage feature.

## Scope

This story builds the decorator, its `save()`/`saveRaw()` interception, the
`Check`/`Verdict`/`Policy` seams the rest of the safety toolbox plugs into,
an in-process `VerdictClient` test double, and the hold/promote mechanism,
ruled on by the platform owner, that accepts an upload with no verdict and
serves nothing until one arrives. It does **not** build:

- **The real verdict channel.** The safety service that checks a hash
  against a known-material database lives in a separate repo, built by a
  separate story, per the platform owner's own ruling that it should be
  extensible to other organisations later. `ScanningStorageAdapter.js`
  constructs a `FakeVerdictClient` from its own config only when
  `storage__<feature>__verdictSource=in-process-fake` is set outright, for
  demo, dev and test paths, and the production client only when it says
  `production` and names `verdictSocketPath` (`src/verdict-source.md`).
  With neither the adapter has no verdict source and refuses every new
  upload with a 503 (see "No verdict source" below).
  Because there is no real channel, "a later verdict arrives" can only
  mean one thing this decorator can observe: the same in-process
  `VerdictClient` answering differently on a later call (`src/hold.js`
  polls for that). `Policy.decide` can still return `'flag'`, for the
  advisory/text route, and the adapter fails loudly rather than guessing
  a behaviour if it ever sees one. The host's end of that channel, a
  local socket, a durable queue and an inbound end on a unix socket that the
  machine's listener reaches, is built in `verdict-host/` (`verdict-host/verdict-host.md`), with the
  decorator's transport in `src/socket-verdict-transport.js`
  (`src/verdict-socket.md`), which the entry file passes for `production`.
  Under `production` it asks about the picture's PDQ perceptual hash
  (`src/pdq.js`, `src/pdq.md`), never the SHA-256 digest of the bytes; bytes
  that are not a decodable picture have no hash and are held, never allowed.
- **An automated check for video, audio or arbitrary files.** PDQ is an
  image hash and no automated check for video or arbitrary files exists; it
  is not built here, and no frame sampling or fingerprinting is designed.
  What the decorator does with each kind of upload today is in "Kinds of
  upload and tiers" below.

## Kinds of upload and tiers

The decorator wraps all three storage features (`storage:images`,
`storage:media`, `storage:files`) identically, so it decides what an upload
is from its bytes, never from its file name or declared type, and applies
the same rule on every feature and through both `save()` and `saveRaw()`.
`src/media-kind.js` recognises video and audio by container signature
(`src/media-kind.md` lists the families and what is not recognised).
`src/image-kind.js` recognises the pictures the existing check decodes (JPEG,
PNG, GIF, WebP, TIFF and the AVIF and HEIF brands) by signature
(`src/image-kind.md` lists them and what is refused). One fact about the tier
decides the rest: `storage__<feature>__tier`.

| Upload | Demo | Essentials (entry) | Professional | Tier unknown or malformed |
|---|---|---|---|---|
| Image of an accepted kind, including a video's poster image | existing check | existing check | existing check | existing check |
| File that is not an image: PDF, SVG, ICO, archive, text, unrecognised bytes | refused, 415 | refused, 415 | accepted, stored, not scanned | refused, 415 |
| Video or audio, recognised by container signature | refused, 415 | refused, 415 | accepted, stored, not scanned | refused, 415 |

- **The existing check** is the blocking check, refusal records, policy and
  hold path described in the rest of this file, unchanged in what it asks.
  It looks up the PDQ hash of the picture (the digest of the bytes under the
  in-process fake); it is not a video or audio scanner.
  Nothing reaches the wrapped adapter except after an `allow`.
- **A refused video or audio upload** is declined before anything is hashed,
  looked up, checked, quarantined, held or written, so it asks no verdict
  and leaves nothing behind. It is counted as
  `scanning_storage_uploads_refused_total{reason="video-audio"}`
  (`src/metrics.md`).
- **A Professional video or audio upload** is stored as it arrived. Nothing
  in this adapter scans it, and no metric or log line counts it as scanned
  or clean. The control for that tier is the owner's own due diligence and
  manual check-ins, by his ruling of 24 September 2026 (recorded in the
  design document's amendment of that date), not anything in this code.
- **The tier key.** Only the exact string `professional` accepts video and
  audio (`src/tier-policy.md`). Unset, empty, a different case, a stray
  space, a boolean, `entry`, `demo`, `essentials`, `hobbyist` or a typo all
  refuse, so a
  mistake can only fail closed. `hobbyist` is the retired name for the entry
  tier, kept in this list so an old value still fails closed. It is read from
  boot config only.
- **A refused file that is not an image** is declined before anything is
  hashed, looked up, checked, quarantined, held or written, and is counted as
  `scanning_storage_uploads_refused_total{reason="not-image"}`. The image check
  gives a non-image no hash: with a real verdict source
  (`verdictSource=production`) such a file is held and the upload answers
  success; a site with no verdict source (the default, and every demo) answers
  every upload with a 503.
  SVG is the case to watch: Ghost lets a site owner upload an SVG logo or icon,
  and on a demo or Essentials site that upload is refused with a 415. Ghost's
  zip import stops on that 415; see `image-kind.md`. On Professional an SVG is
  stored unchecked, and `content-type.js`
  deliberately does not type SVG, so it is served as `application/octet-stream`.
- **Not yet reachable.** render-core renders no `tier` key for any tenant or
  demo, so every rendered configuration refuses video, audio and files that are
  not images on all three features today. Accepting them on a Professional
  tenant needs a tier field on the tenant descriptor and render-core rendering
  the key from it.
- **What this does not cover.** A video in a container the detector does not
  recognise is not recognised as video, and it is not an image either, so it
  is refused as a file that is not an image on demo and Essentials, and stored
  unchecked on Professional. Video is not checked by content on any tier. Theme files are screened by `screenTree()` as
  before and are not treated as media uploads, so the gate does not apply to
  them. Scanning non-image files for content is not done on any tier.

## Theme uploads

Ghost's theme upload (and its install from GitHub) never resolves a
`storage:*` adapter: `services/themes/storage.js` builds its own
`ThemeStorage`, which copies the extracted zip's whole tree into the themes
directory, and the active theme's files are then served from the site root
(everything but `.hbs`, `.md`, `.json`, `.lock` and `.log`). A theme zip can
therefore carry image bytes no `save()` or `saveRaw()` ever sees, and no
`storage__*` setting can change that.

So the gate is placed where Ghost writes: `ghost-core-overlay/` replaces
`theme-storage.js` in the image with a subclass (`src/theme-gate.js`) whose
`save()` first asks the `storage:images` decorator Ghost already built to
`screenTree()` the extracted directory, then lets Ghost copy it. The theme
meets the same verdict source, refusal records and policy as an editor upload:

| State | A theme upload |
|---|---|
| No verdict source | Typed 503, the same error and log line as an upload; nothing read. |
| A file matches | Typed 415, that file sealed in quarantine exactly as an upload's is. |
| A verdict is `unavailable` | Typed 503, nothing kept. A tree cannot be accepted and held: its files are served from where they land. |
| A link, device or socket in the tree | Typed 415: a copy would follow it, so the checks cannot vouch for it. |
| More than `treeMaxEntries` files and directories | Typed 415, before anything is read or asked. |
| The verdicts take longer than `treeDeadlineMs` in all | Typed 503, nothing kept. |
| `storage:images` is not this decorator | Typed 503: unchecked is declined. |
| Every file is clean | Saved by Ghost as before. |

Every file in the tree is checked, not only those named like images: the
served directory returns almost any extension, so the name proves nothing.
`saveRaw()` on the theme storage is declined outright; no Ghost code calls it.

**A refused re-upload leaves the installed theme alone, and that is Ghost's
flow, which the gate relies on.** Ghost's `setFromZip` copies the extracted
tree in under a staging name with `save()` first; only after that succeeds does
it move the installed theme aside to a backup directory and move the staging
copy into place, awaiting its own restore if a step fails. The gate screens
inside that first `save()`, so a refusal happens before anything has moved and
there is nothing to restore. Any other `rename` or `delete` passes straight
through. (Older Ghost moved the installed theme aside before calling `save()`,
and the gate held that move; re-read `setFromZip` before trusting this on a
Ghost upgrade, see the overlay README.)

This holds for one upload of a theme name at a time. Ghost does not serialise
uploads of one name, so two overlapping uploads of the same name can still
lose the installed theme or land one of them under a suffixed name (`<name>-1`).
A first upload of a name that fails part way leaves its partial directory, as
Ghost does.

What is still outside the gate: themes already on a tenant's disk before this
landed, which keep being served as stored; and the bundled default themes
shipped in the image. Text files Ghost parses and does not serve
(`routes.yaml`, redirects) are not media and are not scanned. Reads, theme
download and delete are untouched. With `BRANCHLEFT_ALLOW_LOCAL_STORAGE`
leaving the images feature unwrapped, theme upload is declined too.

## Replacing a same-name thumbnail

Ghost replaces a thumbnail by calling `exists`, then `delete`, then `save`
with the same name. The storage gateway refuses every delete, and a `save()`
that finds the name taken would pick a new one. So `delete()` is never
forwarded: it is remembered for `overwriteWindowMs` (default 60000), and the
next `save()` of that name writes the same key, scanned like any upload. The
previous version of the object stays recoverable through bucket versioning. A refused
replacement leaves the old thumbnail in place. The write goes through
`saveRaw`, which sets no content type on object storage.

## Upload names

`save()` stores every new upload as `<stem>-<22 random base32 characters>.<ext>`
(110 bits from `crypto.randomBytes`), so a URL a user's upload gets through
`save()` cannot be derived from a neighbouring one. The stem is cut to keep the
stored name within 240 bytes. Names Ghost chooses for media it writes through
`saveRaw()` are covered under "Limits of the names" below.
Three small tables, per adapter instance, make Ghost's own flows still find
what they wrote. None survives a restart. The first expires and drops its
oldest entry when full; the other two are bounded together and a lapse is
never dropped.

| Table | Remembers | Why | Window | Bound |
| --- | --- | --- | --- | --- |
| stored names (`storedNames`) | the basename each upload was stored under | Ghost saves an image's original as `<stored basename>_o<ext>` and looks for exactly that; an upload named so keeps that name, once | 60 s | 1000, oldest dropped |
| promised names (`reservedNames`) | the name `getUniqueFileName()` returned for a file, keyed by its temp path, directory and name | Ghost's content importer rewrites every reference it matches to that path, then calls `save()`; `save()` stores at exactly it, once | 1 hour | 100000 together with the lapses below, then `getUniqueFileName()` refuses with a 503 |
| lapsed promises (`lapsedReservations`) | the key of a promise that ran out before its `save()` | the importer has already written the promised path into its references, so a later `save()` of that file is refused rather than stored under another name | until the file is promised a fresh name | counted with the promised names; never evicted |

A promise that lapses moves from the promised table to the lapse table, so the
two together never exceed the bound. A `save()` of a lapsed file throws, every
time, and stores nothing. The lapse is cleared only when `getUniqueFileName()`
promises that same file a fresh name, which is how an import is run again.
When the two tables together reach the bound, `getUniqueFileName()` refuses
every new file (a file that already lapsed is still let through, since it
swaps its lapse for the new promise); lapses are never dropped to make room,
because a forgotten lapse would let that file store under a fresh name and
leave the importer's references dangling. Room returns as promises are saved
and as lapsed files are promised afresh; a table filled by lapses of files
that never come back is emptied only by a restart.

Known gap: the lapse table is in memory. A restart forgets it, so a file whose
promise lapsed before the restart, and is saved after it, is stored under a
fresh component and the importer's references to the promised path dangle.
The restart-surviving fix is not made here.

An upload whose own name ends `_o` and follows no remembered name is an
ordinary upload and gets its own component. A refused upload leaves no entry
in any table. When a verdict source is missing, nothing is promised. An
original that arrives after its window, after a restart, or after eviction is
stored under a fresh component: Ghost then falls back to the processed image.

### Limits of the names

- **Promises are per file object.** `getUniqueFileName()` called again for one
  file (same temp path, directory and name) returns the same path, and that
  holds when the calls overlap: a second ask while the first is still being
  worked out waits for it. Two different file objects of one name are two files
  and get two components.
- **No promise without a temp path.** Ghost's media inliner and oEmbed
  thumbnails call `getUniqueFileName()` with a name and a directory only, then
  write with `saveRaw()` to what came back; nothing ever spends a promise for
  such a file. So none is made: each ask returns a fresh component, and two
  inlined media of one name share none. The name is stored at the path Ghost
  was handed, and this adapter does not choose it again at `saveRaw()`.
- **An imported original is paired with its processed image.** Ghost's importer
  asks for every file's name at once, so neither of `photo.png` and
  `photo_o.png` is promised before the other asks. They are matched by the
  directory they will be stored in, the temp directory the zip was extracted to
  (one per import) and the processed image's name; whichever asks first picks
  the component and the other takes it, so the original is promised
  `<processed stem>_o<ext>`, the name Ghost looks for. Another import's
  `photo.png` never matches. The record is dropped once both have asked, or after
  an hour, and the table is bounded by the same limit as the promises: past
  it a file is simply not paired. A lone original is named
  `<stem>-<component>_o<ext>`, and a name that is only an extension is never an
  original. Pairing relies on Ghost extracting one import to one temp
  directory; a caller that passes no temp path is not paired at all.
- **Ghost's importer rewrites only the references its own pattern matches.** It
  builds that pattern from the file name without escaping it, so a name with
  regular-expression characters, such as `my photo (1).JPG`, is not rewritten
  in the posts on any store, this one or Ghost's own: the reference dangles the
  same on both. Nothing in this adapter can change that.
- **A full or lapsed name table answers 503.** Both refusals are typed (a
  `MaintenanceError`) and say to run the import again or try later.

## Configuration

Ghost config, normally set as environment variables on the tenant's
container, one block per storage feature (`images`, `media`, `files`):

| Env var | Meaning |
|---|---|
| `storage__images__adapter=ScanningStorageAdapter` | Selects this decorator for the `storage:images` feature. |
| `storage__images__wraps=LocalImagesStorage` | The adapter class this decorator wraps, resolved from the same directory Ghost's own adapter manager resolves any adapter from -- `LocalImagesStorage`, `LocalMediaStorage`, `LocalFilesStorage` or `S3Storage`. |
| `storage__images__wrappedConfig__*` | Passed straight through to the wrapped adapter's own constructor (e.g. `storage__images__wrappedConfig__bucket` for `S3Storage`). `LocalImagesStorage`/`LocalMediaStorage`/`LocalFilesStorage` ignore it; they always self-configure from Ghost's own `getContentPath`. |
| `storage__images__quarantinePath` | Where a refused upload's bytes are written, named by digest. Always local disk, regardless of which adapter is wrapped -- quarantine is never the served location. |
| `storage__images__verdictSource` | `in-process-fake` selects the in-process fake verdict client, which answers no-known-match for everything it was not seeded to refuse, so it scans nothing. For demo, dev and test paths only. Unset, empty or any other value means no verdict source: every upload is refused. Matched exactly. |
| `storage__images__refuse` | A JSON object of `digest -> {classification, matchType}`, seeding the in-process fake verdict client. Empty or unset refuses nothing. Has no effect without `verdictSource=in-process-fake`. |
| `storage__images__unavailable` | A JSON array of digests the fake verdict client answers `'unavailable'` for, until told otherwise -- proves the hold branch, with no real channel to simulate an outage or a timeout through. Empty or unset holds nothing. Has no effect without `verdictSource=in-process-fake`. |
| `storage__images__resolvePath` | A directory the fake verdict client polls for `<digest>.json` files, letting an image-test driver in a separate process "deliver" a verdict for a held digest by writing one. Never used outside the image-test harness, and needs `verdictSource=in-process-fake`. |
| `storage__images__metricsTextfilePath` | Absolute path, ending `.prom`, of the file the adapter writes its metrics to for the host's textfile collector. Off unless set together with `metricsTenant`. Details: `src/metrics.md`. |
| `storage__images__metricsTenant` | The `tenant` label on every exported series. |
| `storage__images__holdRetryMs` | How often a held digest is first re-asked. Incidental, like the verdict budget in `checks.js` -- defaults to 2 seconds. |
| `storage__images__holdMaxRetryMs` | The ceiling that interval backs off to on repeated non-answers -- a bound on the polling *rate* during a prolonged outage, never on how long a hold lives. Defaults to 60 seconds. |
| `storage__images__holdMaxFailures` | How many consecutive retries may *fail* (a throw from the filesystem or the wrapped adapter, not a verdict that is still pending) before the hold is stuck. Defaults to 8. |
| `storage__images__holdOrphanMinAgeMs` | How old quarantined bytes with no sidecar and no refusal record must be before they are logged and removed (see "The hold branch"). Defaults to 10 minutes; zero, negative or non-numeric values use the default. |
| `storage__images__holdOrphanSweepIntervalMs` | How often that sweep runs after start-up. Defaults to 5 minutes. |
| `storage__images__treeMaxEntries` | The most files and directories a theme tree may hold before it is declined unread (see "Theme uploads"). Read from the images feature only. Defaults to 5000. |
| `storage__images__treeDeadlineMs` | How long a theme tree's verdicts may take in all before the tree is declined. Checked between files, so it overruns by at most one verdict timeout. Read from the images feature only. Defaults to 30000. |

The same keys apply under `storage__media__*` and `storage__files__*`.

What is measured about the scanner, and the owner's service level targets,
are in `SLO.md`.
`storage__<feature>__tier` is the one key that is not a row above: it decides
whether video and audio are accepted (see "Kinds of upload and tiers").

## The seam

```text
Check       { kind: 'media' | 'text', blocking: boolean, run(subject): Verdict }
Verdict     { classification: string | 'unavailable', matchType?, confidence?, source, evidence }
Policy      { decide(Verdict, Context): 'allow' | 'refuse' | 'hold' | 'flag' }
```

The adapter runs only the checks whose `blocking` is `true`, on `save()` and
`saveRaw()`. An advisory check (`blocking: false`) is filtered out before it
is ever invoked by this adapter -- it can never acquire the power to refuse
a customer's upload by construction. `PdqKnownMaterialCheck` (`src/checks.js`)
ships `blocking: true`; its two primitives are injected: `digestBytes`
(SHA-256, which names the bytes: quarantine files and the evidence of every
verdict) and the verdict key (`src/pdq.js`'s `pdqHashOfImage`, the PDQ hash the
hash source is asked about; matching by distance is the verdict channel's job,
not this decorator's). Bytes with no hash are `unavailable` and held
(`src/pdq.md`).

### No verdict source

An adapter with no verdict source cannot vouch for any upload, so it
declines them all: `save()` and `saveRaw()` throw a typed 503 before the
file is read, hashed, sealed or written, and nothing is quarantined (a
refusal here is not a verdict on the bytes, so no digest is remembered as
refused). Reads, `exists()` and `serve()` are untouched, so what is already
stored, resized variants that already exist included, keeps being served,
and a hold left by an earlier process stays held. Every write goes through
the same two methods, so Ghost's own internal writes are refused too: an
on-demand resized image that does not exist yet (Ghost's resize middleware
passes the error on rather than falling back to the original), a bookmark
thumbnail, and an inlined external image. Two log lines on the error stream carry `SCANNER_UNCONFIGURED`: one at
construction, and `UPLOAD_REFUSED_SCANNER_UNCONFIGURED` on every refused
upload. This is distinct from an outage of a configured channel, which is
held, not refused (below). Details: `src/verdict-source.md`.

### The hold branch

A `'hold'` decision never throws: the upload is accepted and returns a URL,
and `src/hold.js` polls the same checks against the held digest until a
definitive answer arrives -- there being no real channel, that is the only
way "later" can mean anything here. `'allow'` promotes; `'refuse'` moves it
to quarantine permanently, exactly as a synchronous match would, with no one
left waiting to hear about it. A digest that never resolves stays held
forever; nothing here ever decides to serve on a stale or absent verdict.

**Both backends now write nothing to the wrapped adapter until promotion --
the design's own words for the local backend, "held outside the served
tree," rather than local-only advice.** An earlier version of this decorator wrote the
real bytes through the local wrapped adapter immediately and relied on
`exists()`/`read()`/`serve()` to withhold them from memory alone; review
cycle 1 found that a process restart while a digest was held -- this repo's
own CD queues a deploy on every merge to `main`, so this is the single most
ordinary event in the system's life, not a contrived one -- reconstructed
an empty `HoldRegistry` and served the file with no verdict at all. There is
no masking left to lose: `exists()`/`read()`/`serve()` are pure delegation
again, and withholding is simply that nothing has been written yet.

The target path is computed by this decorator itself on both backends, named
`<digest>-<random>.<ext>` rather than through the wrapped adapter's own
`getUniqueFileName` -- two different held uploads sharing an original
filename would otherwise both compute as free (nothing has been written for
either) and collide on promotion. The digest is known to anyone holding the
same bytes, so the 22-character random component (the same one a proceeding
upload gets) is what keeps the key unguessable; the hold sidecar records the
whole path, so a restart promotes to the key the author was given. An
original Ghost saves afterwards as `<that name>_o<ext>` keeps exactly that
name, so Ghost's lookup finds it. The URL
differs only in shape: a bucket config (`S3Storage`'s
shape) builds an absolute, CDN-hosted URL from `wrappedConfig.cdnUrl` (or
`.endpoint` + `.bucket`); anything else builds a local, site-relative one.

**Restart-safety.** The quarantine directory is the only source of truth,
never this process's memory. A hold's bytes are quarantined immediately
(exactly as a refusal's are), with a `<digest>.holds.json/` sidecar
directory recording which target path(s) are waiting on it -- the only way
to tell a still-pending hold apart from a permanently quarantined refusal,
since both live at `<quarantinePath>/<digest>`. `ScanningStorageAdapter`'s constructor calls
`HoldRegistry#resumeFromQuarantine` synchronously, before it returns, so a
restarted process resumes every pending hold before it can serve a single
request. Bytes are never held in memory for a hold's full (potentially
unbounded) lifetime either: `#retry` re-reads them from quarantine on every
poll rather than keeping a resident buffer, whether the hold is fresh or
resumed. Polling backs off (`holdMaxRetryMs` caps the interval) on repeated
non-answers -- bounding the resource cost of a prolonged outage without
ever bounding how long a hold itself is allowed to live.

**One quarantine, three features.** Ghost constructs one decorator per
storage feature (`images`, `media`, `files`) and never tells it which
feature it serves, while a deployment gives all three the same
`quarantinePath`. Each sidecar entry therefore names its owner --
`{"owner": "<wraps>:<storagePath>", "targets": [targetPaths]}`, the wrapped
adapter's `storagePath` being what differs between features on both
backends -- and a restarted decorator resumes only its own owner's
targets. Without that, whichever feature's decorator polled first would
promote another feature's hold into its own served tree and delete the
bytes the owning feature was still waiting on, so the upload would never
be served. When the same bytes are held by two features, each promotes
into its own tree and only the last to release the digest removes the
bytes. An entry with no owner, or a sidecar that is a file with no
`owners` map, is left held and unresumed, and logged, rather than guessed
at.

**A refusal by any feature is final for every feature.** A refusal --
synchronous, or a held digest's later match -- writes the bytes, then a
`<digest>.refused.json` record beside them. That record is the sealed
record's marker: every feature checks it before asking for a verdict on an
upload, and before each promotion of a held digest, so bytes one feature
refused are never served by another, whatever its own verdict says
(positive verdicts never expire). Bytes a refusal record names are never
deleted by this decorator; retention and release are the reporting
runbook's, not this code's. An upload is checked against the record both
before its verdict is asked for and again after a clean one, so a refusal
sealed by another feature while the verdict was in flight still wins.

**Sealing order, across processes.** More than one process shares a
quarantine directory: during a blue/green swap both colours mount the same
content volume, and the new colour resumes the old one's holds under the
same owner key. So the protocol relies only on atomic operations on one
filesystem (`rename`, and a record that appears by `rename`), never on the
event loop.

- `sealRefusal` has two steps. _Write record_: the record is renamed into
  place. _Ensure bytes_: only then are the bytes made present, kept if they
  match, else a `<digest>.releasing.*` copy is moved back, else they are
  rewritten from the buffer in hand.
- `releaseBytes`, the only code that removes quarantined bytes (a hold's
  last-owner promotion, and the orphan sweep below, which removes through
  it), has three. _Move aside_: rename `<digest>` to a
  unique `<digest>.releasing.<pid>.<random>`. _Check_: look for the record.
  _Finish_: if there is one, rename the copy back, otherwise unlink the
  copy. Only the aside name is ever unlinked.

If write record lands before check, the releaser sees the record and puts
the bytes back (if ensure bytes already restored or rewrote them, the
rename-back finds nothing or replaces them with identical bytes). If check
comes first, then move aside came before write record, which comes before
ensure bytes, so ensure bytes finds `<digest>` gone and restores or
rewrites it; finish unlinks only the aside name. Every interleaving ends
with the record and the bytes. A crash between write record and ensure
bytes leaves the digest refused, and its next refusal rewrites the bytes.
A refusal cannot leave bytes with no record. A crash between move aside
and finish leaves an aside copy. Each adapter sweeps them at start-up:
restored if the digest is refused or a hold sidecar names it, deleted
otherwise. A hold that lands its sidecar after the sweep looked puts the
bytes back itself, since it confirms them after the sidecar write. That is
safe against a live releaser for the same reason finish is. A record that cannot be read
for any reason but absence counts as present: a promotion fails (and is
retried, then stuck), a release puts the bytes back, and a sweep leaves the
copy. `test/unit/cross-process.test.mjs` runs a sealer and a releaser as
two real processes, pausing each between its steps, in all six orders.

**One entry per holder.** The sidecar is a directory with one entry file
per holder, a holder being one feature's decorator in one process, so the
three features of a Ghost and both colours of a swap never write the same
file, and no holder ever reads, rewrites or removes another's entry. A
release removes its own entry, then the directory with `rmdir`, which
fails while any entry is in it, and only then the bytes, through
`releaseBytes`, which looks for the directory again after moving them
aside. So a hold that lands in another process at any point of a release
keeps its entry, and its bytes: before the `rmdir`, it fails; after it,
`releaseBytes` puts the bytes back, or the hold's own check after writing
its entry does. A writer whose directory is removed between making it and
writing its entry makes it again. A restarted decorator takes over every
entry its owner's earlier processes left, claiming each by `rename` before
reading it, and writes them as one entry of its own; during a swap that
includes the live other colour's, which goes on rewriting and removing
only its own. A sidecar left by an older release as one file, `{"owners":
{...}, "stuck": {...}}`, is split into one entry per owner at start-up;
the bytes are read first and put back if a release or sweep removed them
while no sidecar stood. The old file is renamed to a dotfile aside copy
before the first entry is written, and removed after the last. A process
killed between leaves the aside copy, and the next start-up, and every
orphan sweep, finishes the split from it before it looks for orphaned
bytes; a split another process has begun is finished the same way before
an owner adopts its entries. Finishing a split can fail (a full disk, EIO,
EACCES): the failure is logged and the aside copy stays. While it stands it
is a hold on the digest it names, as a sidecar is, for every path that
removes bytes: the orphan sweep, `releaseBytes` with `keepIfHeld`, and the
sweep of releasing copies each keep them, on the same pass and on every
later one, until a split completes. `test/unit/hold-release-cross-process.test.mjs`
runs a releaser and a holder as two real processes, pausing the releaser
before it gives up its entry, before it moves the bytes aside and after.

A digest held in both colours during a swap is still promoted by both, and
a hold one colour promotes can fail its retries in the other and raise a
false "hold stuck" alert: safety-neutral, since a held digest is never
served unverified and never loses sealed bytes.

**Why the registry is shaped as it is.** There is no real verdict channel
yet, so "a later verdict arrives" means the same in-process `VerdictClient`
answering differently on a later call, and `HoldRegistry` polls for it at
its own cost rather than the upload's. It never keeps a held buffer
resident: every retry re-reads the bytes from quarantine. Resumption after
a restart is synchronous, from the adapter's constructor, and only
re-derives which digests are pending; the bytes are read on the first
retry.

**Quarantine reads are verified.** Every quarantine write (bytes, sidecar,
refusal record) goes to a temp file, is fsynced, then renamed into place, so
no reader ever sees a partial file. Every retry hashes the bytes it reads
back and compares them with the digest they are filed under before any
verdict is asked for; bytes that do not match are never judged or promoted.
A later upload of the real bytes replaces a copy that does not match.

**Stuck holds.** A hold whose quarantined bytes do not match their digest,
or whose retries fail `holdMaxFailures` times in a row (backing off
exponentially up to `holdMaxRetryMs` between failures), is *stuck*: its
retry loop stops, no further promotion is attempted, and its bytes and
targets stay on disk. A write already in flight when it timed out cannot be
cancelled and may still land at the hold's own target. A promotion write
that does not settle within `writeTimeoutMs` counts as a failed retry, and a
request-path write that does not settle is rejected after the same budget
(default 60000 ms, set through the adapter's `writeTimeoutMs` config). It is
logged once with the fixed prefix
`ScanningStorageAdapter: hold stuck` and recorded in its sidecar entry as
`"stuck": {"reason": "..."}`; a restart that finds it logs the same line
again rather than resuming it. To retry a stuck hold once its cause is
fixed, remove the `stuck` field from that owner's entry in
`<digest>.holds.json/` and restart Ghost.

**Why the write budget matters.** Ghost's `S3Storage` builds its S3 client with
only a region, endpoint, path-style flag and credentials, and its config schema
has no timeout field. There is no request timeout beneath `writeTimeoutMs`, so
that budget is the only bound on a write the object store never acknowledges.

**Orphaned bytes.** A hold writes the bytes, then the sidecar. A crash
between the two leaves bytes under `<digest>` with no sidecar and no
refusal record, or with a sidecar directory holding no entry, only the
crashed writer's temp file or nothing. Each sweep first removes such a
directory, with any temp file in it older than `holdOrphanMinAgeMs`; a live
writer whose empty directory is removed makes it again. They were never served, but nothing would ever resume or
remove them, and the sidecar was the only record of the target path they
were held for, so they cannot be resumed either. The registry therefore
sweeps them: once at start-up, right after the aside-copy sweep and before
the adapter's constructor returns, and then every
`holdOrphanSweepIntervalMs` on a timer that never keeps the process alive
and that `stopAll` ends. A file is an orphan when it is a regular file
whose name is not a dotfile (a live writer's temp file), an aside copy, a
sidecar or a refusal record; it is older than `holdOrphanMinAgeMs`; and no
sidecar of any owner, no unfinished split's aside copy and no refusal record sits
beside it. Each removal is
logged with the fixed prefix `ScanningStorageAdapter: orphaned quarantine
bytes`, then the digest and the age. Nothing about the digest's shape is
assumed: a name is classified by what it is not.

Removing bytes nobody got a verdict on is the intended behaviour: they are
unreachable, and a person who uploaded them has to upload again. A refusal's
bytes and record are never touched: a sealed refusal is bytes and a record
with no sidecar, so the record is what exempts them, and the sweep looks for
it twice. The removal is `releaseBytes`' own protocol (move aside, check,
then unlink the aside name) with one more thing checked after the move: if
a sidecar or a record exists by then, the bytes are put back. Only presence
counts, so a sidecar or record that cannot be read or stat-ed keeps the bytes
and is logged. A failed sweep, at start-up or from the timer, is logged and
never thrown.

`HoldRegistry#hold` leaves bytes that already match their digest alone, so
an old orphan could be swept between that check and the sidecar write, by
this process or another. After the sidecar is written, `hold` therefore
confirms the bytes are still there and matching, and writes them again if
not. Once the sidecar exists no sweep removes them, so the two orders both
end with the bytes and the sidecar. A sealer is covered by the same
argument as a releaser: it writes the record before the bytes, so a sweep
either sees the record and puts the bytes back, or moved them aside first
and the sealer restores or rewrites them. `test/unit/cross-process.test.mjs`
runs a sealer and a sweep as two real processes in all six orders, and
kills a real `hold` between its two writes, before its sidecar directory
exists and with only its temp file in it.

The default age is 10 minutes. It has to be far larger than the longest a
live writer can sit between its two writes: the write timeout is 60 seconds
and the gap is otherwise a few file operations, so a live upload is never
old enough to be swept, and the cost of a larger margin is only that a
crash's leftover lingers a little longer. The default interval is 5
minutes; a shorter one only finds an orphan sooner. Neither setting accepts
zero, a negative or a non-numeric value: such a value falls back to the
default, because an age of zero would sweep a live writer's bytes.

**Crash-residue temp files.** Every quarantine write goes to a dotfile temp
file named `.<name>.<pid>.<12 hex digits>.tmp` and is then renamed into
place, so a crash between the write and the rename leaves the temp file
behind. The orphan sweep skips dotfiles, so the same sweep, at the same
moments, has a rule of its own for these: it removes a file that is a regular
file, whose name is exactly that shape, and that is older than
`holdOrphanMinAgeMs` (10 minutes by default) and never younger than 60
seconds, the default write timeout, however small that setting is. A younger
file may belong to a live writer and is left alone. Each removal is logged
with the fixed prefix `ScanningStorageAdapter: crash-residue quarantine temp
file`, then the name and the age. A temp file holds no verdict and is never
served, so nothing else is checked. Every other dotfile, and every byte,
sidecar, refusal record and aside copy, is untouched by this rule.

## What a match does

A match has two tiers, and only exact + csam is irreversible: it is sealed and
reported, where every other match is a freeze. The freeze reaches every copy
Ghost made of the upload and stops further generation, and a tier-one freeze
can be lifted from the digest alone. `src/policy.md` has the table, the refusal
record, the copy ledger and what happens when a bucket will not let a copy go.
What happens to a demo slot on a tier-two match is the control plane's
(`services/broker/src/matchAction.md`).

## Icon size variants (size-variants)

On object storage Ghost core rewrites a stored image's absolute bucket URL
to `<bucket>/content/images/size/w256h256/<file>` in two places: the settings
output serializer (Ghost admin and the Content API, for the Publication Icon)
and `blog-icon.js` (the site's favicon link, with `/format/<type>/` added when
the icon's own type is not served as it is). The browser fetches that URL from
the bucket, so Ghost's resize middleware, the only thing that writes a
variant, never runs, and the bucket answers 403 for the key nobody wrote.
Saving the Publication Icon in Ghost admin fails on it.

The decorator writes those variants itself, when it stores an image
(`#writeIconVariants` in `src/scanning-storage.js`): after `save()`, after a
same-name overwrite, and after a held upload is promoted. Why this and not the
other two ways out:

- **Size URLs through Ghost** needs Ghost core patched in both places (the
  serializer and `blog-icon.js`), each pinned by hash like the other overlays,
  and re-derived on every Ghost bump. The adapter API is the stable seam.
- **Resize hooks** do not exist: `handle-image-sizes.js` calls `exists`,
  `read` and `saveRaw` on the adapter and nothing else, and it only runs for
  requests that reach Ghost.

Rules, each mirroring `handle-image-sizes.js` so a variant is made only where
the middleware would make one:

- Only the images feature on a bucket config. The local adapters serve the
  size path through Ghost itself.
- The size is 256x256 (Ghost's `icon` internal size). A plain variant is
  written when `shouldResizeFileExtension` says so (png, jpg, jpeg, webp); a
  format variant when `blog-icon.js` would ask for one (jpg as jpeg; webp and
  svg as png). A type Ghost cannot transform, an `.ico` for one, gets none.
- Never for a `size/` key (a variant is not resized again) and never for a
  `_o` original.
- The variants go through this decorator's own `saveRaw`, so they are scanned,
  held and typed like every other byte served from the bucket. A held upload
  gets its variants when it is promoted, never before.
- Best effort. A failed resize or refused variant is logged
  (`ICON_VARIANT_FAILED`) and the upload still succeeds. Without
  `@tryghost/image-transform` the object-storage images tier logs
  `ICON_VARIANTS_UNAVAILABLE` at boot.

Not covered: a plain `size/w256h256/` URL for an `.svg` or `.ico` icon, which
Ghost's middleware answers with a redirect to the original and the bucket has
no object for. Images uploaded before this shipped have no variants either,
until they are asked for through Ghost or re-uploaded.

## What Ghost's extension point does, and the traps in it

Ghost 6.55.0's `handle-image-sizes.js` (`frontend/web/middleware`) reads,
checks and writes through `storage:images` for on-demand responsive
derivatives; `S3Storage.ts`/`LocalStorageBase.ts` implement `save`,
`saveRaw`, `exists`, `read`, `delete`, `urlToPath` and `serve`.

1. **The adapter manager's `getAdapter` checks `instanceof` the registered
   base class (`ghost-storage-base`'s `StorageBase`) and that every name in
   `requiredFns` (`exists`, `save`, `serve`, `delete`, `read` -- not
   `saveRaw`) is a function.** This decorator extends `StorageBase` itself
   and composes with the wrapped adapter instance, so both checks pass
   regardless of which adapter it wraps.
2. **`requiredFns` does not name `saveRaw`, but `handle-image-sizes.js`
   feature-detects it with a plain `typeof` check and silently disables
   responsive images for every tenant if it is missing.** The adapter
   manager's own validation would not catch a decorator that dropped
   `saveRaw` -- only a real upload-and-resize round trip does.
3. **A decorator that subclassed one concrete adapter instead of composing
   with it would leave every other adapter type unwrapped, silently, with
   every test for the adapter it did subclass green.** The professional
   tier runs `S3Storage`; a subclass of the local adapter is not in
   its path at all.
4. **`ScanningStorageAdapter.js` never requires `ghost-storage-base` or
   `@tryghost/errors` unconditionally at the top of the testable module.**
   Both are Ghost core's own dependencies, already installed in the built
   image; the entry file injects them, and the factory (`src/scanning-storage.js`)
   takes the base class and the errors module as parameters, so the decorator's
   own logic is unit-tested without installing Ghost's package tree.

## Tests

```sh
pnpm install --frozen-lockfile && pnpm run coverage                       # unit, 90% threshold on every metric
docker build -t ghost-platform:ci ../..
IMAGE=ghost-platform:ci pnpm run test:image       # real Ghost 6.78.0 in Docker
```

The image test (`test/image/`) drives a real Ghost 6.78.0 container through
the real adapter manager: a refused upload (415, typed error, quarantined by
digest, nothing in the served tree), a clean upload, post creation, the
public site, the admin API and an on-demand resize -- all still working
after a refusal -- and the same refusal proven again with the decorator
wrapping `S3Storage` against a local S3-compatible double
(`adobe/s3mock`, chosen over `minio/minio` because the latter is not
pullable from this environment without registry authentication). Upload-time
resize is disabled in the test containers (`imageOptimization__resize=false`)
so each upload hashes exactly one set of bytes, rather than the processed
and untouched-original copies Ghost otherwise saves separately with
different bytes -- a real property of Ghost's own upload path, not of this
decorator, and orthogonal to what these tests prove. One test turns it on to
prove exactly that path: the original lands at `<stored name>_o<ext>`, where
Ghost's lookup asks for it.

The same file also proves the hold branch on both tiers, with the
verdict client configured to never answer (`storage__images__unavailable`):
an upload still returns 201 and a URL; that URL, an on-demand size request
for it, and -- on the object-storage tier -- a direct read of the bucket key
all return nothing; and a held object that never clears is never served (the
control case). Delivering a clean verdict from the test driver, a separate
process from the container, uses `storage__images__resolvePath` (see
`src/verdict-client.js`'s own comment) rather than anything that guesses the
real channel's wire format.

**The tenant tier's refusal and hold gates** are written once in
`test/helpers/tenant-tier-gates.ts` (`test/helpers/tenant-tier-gates.md`) and run by
`test/unit/tenant-tier-gates.test.ts` through the real entry file, decorator,
socket transport and verdict host end, with the decorator wrapping an adapter
in `S3Storage`'s shape over a bucket the gates read directly. On both paid tiers
a refused upload leaves the bucket empty, and a held upload is absent from the
bucket (never written, not merely unlinked) until a clean verdict promotes it.
Each assertion has a control that must go red at its own id, and the same
test-hash upload through the demo tier's adapter is a paired case. What a run on
a live tenant slot needs is in that file's "Running it on a live slot".

**Restart-safety is proven against a real container restart, not simulated:**
upload while held, `docker restart` the same container (same writable layer,
entrypoint killed and started again -- what a deploy, a crash, an OOM kill or
a health-check restart all look like from the adapter's own side), assert
the upload is still withheld immediately afterward and that both the
quarantine bytes and the `.holds.json` sidecar survived, then deliver a
clean verdict only after the restart and assert it still promotes and
serves.

**A refusal in one feature is proven against a real Ghost too:** the files
feature refuses the bytes the images feature is holding, the images
verdict then comes back clean, and the image must stay unserved with the
sealed bytes and `.refused.json` still in quarantine.

**Ghost's own content importer is proven through the decorator.**
`test/image/importer-handlers.image.test.mjs` runs
`test/helpers/importer-in-image.cjs` inside the built image, where Ghost's real
import manager is available (its handlers need Ghost core, which this package
does not carry). An image, a media file and a file go through Ghost's real
`handlers/image.js` and `importer-content-file-handler.js` and its content-file
importers, with the decorator as each feature's store. Every reference must
resolve to a stored key: the name the handler promised is the URL `save`
returns, the file is in the store with the imported bytes, and the post's
reference was rewritten to it. Without the decorator's `staticFileURLPrefix`
the handler throws `reading 'split'` on its first file.

**Bind-mount ownership.** The base image's entrypoint chowns everything
under the content directory to `node` on every boot, including the
`resolvePath` mount the hold tests write verdicts into. A `mkdtemp`
directory (mode 0700) would then deny the test runner both its mid-test
verdict writes and its teardown. So the test chmods the directory 0777
before the container starts, and `reclaimHostOwnership` chowns it back
from a throwaway root container before teardown as a second line of
defence.
The storage contract test needs the same: its teardown calls
`reclaimHostOwnership` before it removes the directory. Without it the
removal failed with `EPERM` on the CI runner, where `/tmp` is sticky and the
directory had become the container user's.

**Teardown is proven, and a failed teardown fails the step.** Every container
and network the image tests make carries `branchleft.component=<test>` and
`branchleft.run=<pid>` labels, and every container is removed with
`docker rm -f -v` through `removeContainerProven`
(`test-support/image-harness.mjs`): it reads the container's anonymous volumes
first, removes it, then asks Docker for the container and each volume and
fails naming any that remain. The last test of each file fails if anything
labelled for the run is left. The storage contract test runs its teardown as
its last test, not only in `after`: `node:test` on Node 22 reports a failing
`after` hook as `not ok` but exits 0, so the step stayed green.
`test/unit/image-teardown.test.ts` proves the helpers against a fake `docker`.

## Storage request contract

`test/image/storage-contract.image.test.mjs` runs the built image (the base
image is pinned by digest in the root `Dockerfile`) behind this decorator,
against a recording S3 double (`test/helpers/recording-s3-double.cjs`), and
asserts the exact set of request shapes Ghost 6.55.0 sends to storage. The
signing gateway in front of the object store allows these shapes and no
others, so a Ghost version that adds or changes one must fail here, before it
reaches a tenant. `build.yml` already runs every `test/image/*.image.test.mjs`
file against each pull request's image, which is where a Ghost bump lands, so
the contract needs no workflow of its own.

The set is seven shapes: `PutObject`, `CreateMultipartUpload`, `UploadPart`,
`CompleteMultipartUpload`, `AbortMultipartUpload`, `HeadObject` and
`GetObject`. No delete and no list call is ever sent. Each is produced by a named
caller, asserted per scenario in the test:

| Caller | Shapes |
| --- | --- |
| image upload (`save`, under the multipart threshold) | `HeadObject`, `PutObject` |
| file upload at or over the threshold (`save`) | `HeadObject`, `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload` |
| file upload whose part fails (`save`) | `HeadObject`, `CreateMultipartUpload`, `UploadPart`, `AbortMultipartUpload` |
| on-demand resized image (`saveRaw`) | `HeadObject`, `GetObject`, `PutObject` |
| hold release (`saveRaw` from this decorator) | `PutObject` |
| admin media inliner (`saveRaw`) | `HeadObject`, `PutObject` |
| oEmbed thumbnail and icon (`saveRaw`) | `PutObject` |
| same-name media thumbnail (`delete`, then `save`) | `HeadObject`, `PutObject` |

Every request is also checked for the properties the gateway relies on:
header-signed SigV4 with a signed payload hash, no presigned URL, no chunked
transfer or `aws-chunked` body, no trailing checksum, a content length on
every body, and a CRC32 checksum header on `PutObject` and `UploadPart`. The
AWS SDK adds an `x-id=<Operation>` query parameter to every request; it is
recorded but not used to classify, because a gateway judges method, path and
query alone.

No `DeleteObject` reaches the store: this decorator never forwards `delete()`,
and turns the same-name thumbnail's delete-then-save into an overwrite. A
gateway that allows only these seven shapes therefore fits.

When Ghost is bumped, the version check (`PINNED_GHOST_VERSION`) fails on
purpose. Read the shape tests' result first: if they pass the new version
still fits the gateway, and the constant and the docs that name the version
move together.
