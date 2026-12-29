import fs from 'node:fs';
import path from 'node:path';
import { hmacIdentity, identifierOrUndefined } from '../privacy.mjs';

// One project per repository: a linked worktree's `.git` is a file that points
// into the main checkout's `.git/worktrees/`, so every worktree hashes to the
// main checkout. Only hashes and a branch name leave this module.
function checkoutOf(cwd) {
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 64; depth += 1) {
    const marker = path.join(dir, '.git');
    let stat;
    try { stat = fs.statSync(marker); } catch { stat = undefined; }
    if (stat?.isDirectory()) return { root: dir, repository: dir, gitDir: marker };
    if (stat?.isFile()) {
      let gitDir;
      try { gitDir = path.resolve(dir, /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(marker, 'utf8'))[1]); } catch { return undefined; }
      const parts = gitDir.split(path.sep);
      const at = parts.lastIndexOf('worktrees');
      const repository = at > 0 && parts[at - 1] === '.git' ? parts.slice(0, at - 1).join(path.sep) || path.sep : dir;
      return { root: dir, repository, gitDir };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

export function branchName(value, salt) {
  if (typeof value !== 'string' || !value || value === 'HEAD') return undefined;
  return identifierOrUndefined(value) ?? hmacIdentity(`/branch/${value}`, salt, 'b');
}

// `project_how` says what the project id was made from: the repository, or only
// the folder because no checkout is there (any more).
export function repositoryIdentity(cwd, salt, cache) {
  if (typeof cwd !== 'string' || !cwd) return {};
  const cached = cache?.get(cwd);
  if (cached) return cached;
  const found = checkoutOf(cwd);
  let identity;
  if (!found) identity = { project_id: hmacIdentity(cwd, salt, 'project'), project_how: 'directory' };
  else {
    identity = { project_id: hmacIdentity(found.repository, salt, 'project'), project_how: 'repository', worktree: hmacIdentity(found.root, salt, 'w') };
    try {
      const head = /^ref: refs\/heads\/(.+?)\s*$/m.exec(fs.readFileSync(path.join(found.gitDir, 'HEAD'), 'utf8'))?.[1];
      const branch = branchName(head, salt);
      if (branch) identity.head_branch = branch;
    } catch {}
  }
  cache?.set(cwd, identity);
  return identity;
}
