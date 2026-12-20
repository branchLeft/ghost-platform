// The broker's floor read, as the broker runs it: fs.promises.statfs on a path, as the broker user.
// It also reads the directory, as a control, to show what the mode allows.
import { statfs, readdir } from 'node:fs/promises';

for (const path of process.argv.slice(2)) {
  const out = { path, uid: process.getuid() };
  try {
    const s = await statfs(path);
    out.statfs = 'ok';
    out.freeBytes = Number(s.bavail) * Number(s.bsize);
  } catch (err) {
    out.statfs = err.code;
  }
  try {
    await readdir(path);
    out.readdir = 'ok';
  } catch (err) {
    out.readdir = err.code;
  }
  console.log(JSON.stringify(out));
}
