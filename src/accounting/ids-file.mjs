import fs from 'node:fs';

// The uncut list of sessions behind a count, one JSON line each, ids and times
// only, at the path the caller names. It must not exist yet (so never through a
// link). A failed write is reported and costs the answer nothing.
export function writeIds(file, entries) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    fs.closeSync(fd);
    return { written: true, lines: entries.length };
  } catch {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(file); } catch {}
    }
    return { written: false, lines: 0 };
  }
}
