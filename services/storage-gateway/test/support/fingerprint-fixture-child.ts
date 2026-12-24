// A stand-in for the fingerprint child, for the pool tests. The mode comes from
// argv[2]: answer, refuse, garbage, hang, crash, selfend, or memory. Speaks the same
// frame protocol as fingerprint-child.ts. Not the real child, and never shipped.
const mode = process.argv[2] ?? 'answer';
const CLEAN = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';

if (mode === 'memory') {
  // Touched, so it counts as resident memory.
  (globalThis as { hog?: Buffer }).hog = Buffer.alloc(400 * 1024 * 1024, 1);
}

let pending = Buffer.alloc(0);
process.stdin.on('data', (chunk: Buffer) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4) {
    const length = pending.readUInt32BE(0);
    if (pending.length < 4 + length) return;
    pending = pending.subarray(4 + length);
    respond();
  }
});

function respond(): void {
  switch (mode) {
    case 'probe':
      probe();
      return;
    case 'answer':
      process.stdout.write(
        `${JSON.stringify({ ok: true, frames: [{ hash: CLEAN, quality: 1 }] })}\n`
      );
      return;
    case 'refuse':
      process.stdout.write('{"ok":false,"reason":"not-an-image"}\n');
      return;
    case 'garbage':
      process.stdout.write('this is not json\n');
      return;
    case 'crash':
      process.exit(1);
      return;
    case 'selfend':
      // A child that ends itself after its answer, as a child the pool must never reuse.
      process.stdout.write(
        `${JSON.stringify({ ok: true, frames: [{ hash: CLEAN, quality: 1 }] })}\n`,
        () => process.exit(0)
      );
      return;
    default:
      // hang, and memory after its allocation: never answers.
      return;
  }
}

// What the lock gives, reported back as the refusal's reason: the number of
// environment variables, whether a file outside the package can be read, and
// whether a child process can be started.
function probe(): void {
  void (async () => {
    const { readFileSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    let outside = 'read';
    try {
      readFileSync('/etc/hosts');
    } catch {
      outside = 'denied';
    }
    let spawn = 'started';
    try {
      execFileSync('/bin/echo', ['x']);
    } catch {
      spawn = 'denied';
    }
    // macOS adds __CF_USER_TEXT_ENCODING to every process; it is not passed in, so it is not counted.
    const env = Object.keys(process.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').length;
    process.stdout.write(
      `${JSON.stringify({ ok: false, reason: `probe env=${env} outside=${outside} spawn=${spawn}` })}\n`
    );
  })();
}
