const { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, lutimesSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const UID = process.getuid?.();
const ROOT_MARK = '.agent-tank-grok-v1';
const HOME_NAME = /^g-(\d+)-[A-Za-z0-9]{6}$/u;
const LATE_WRITE_MS = 60_000;
// Entries disposed by this process can be re-created briefly by Grok's service.
const disposedHomes = new Map();

function sameEntry(a, b) { return a.dev === b.dev && a.ino === b.ino; }
function privateMode(stat, mode) { return (stat.mode & 0o7777) === mode; }

function checkTempAncestors(directory) {
  // Permit the usual root-owned sticky /tmp and private per-user temp trees.
  // A nonsticky directory writable by other users cannot protect our entry.
  for (let ancestor = directory;; ancestor = path.dirname(ancestor)) {
    const stat = lstatSync(ancestor);
    if (!stat.isDirectory() || (stat.uid !== UID && stat.uid !== 0) ||
        ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) {
      throw new Error('Unsafe Grok temporary path');
    }
    if (path.dirname(ancestor) === ancestor) return;
  }
}

function marker(root, name) {
  const stat = lstatSync(path.join(root, name));
  return stat.isFile() && stat.uid === UID && stat.nlink === 1 && stat.size === 0 &&
    privateMode(stat, 0o600) ? stat : null;
}

function checkScratchDirectory(root) {
  checkTempAncestors(path.dirname(root));
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== UID || !privateMode(stat, 0o700)) {
    throw new Error('Unverified Grok scratch root');
  }
  return stat;
}

function checkScratch(root) {
  const stat = checkScratchDirectory(root);
  if (!marker(root, ROOT_MARK)) throw new Error('Unverified Grok scratch marker');
  return stat;
}

function openScratch(temp) {
  checkTempAncestors(temp);
  // Keep the new component short: macOS already gives TMPDIR a long prefix,
  // and the Grok leader's Unix socket has a small kernel path limit.
  const root = path.join(temp, 'at-g-' + UID);
  let created = false;
  try {
    mkdirSync(root, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  checkScratchDirectory(root);
  if (created) writeFileSync(path.join(root, ROOT_MARK), '', { flag: 'wx', mode: 0o600 });
  // Another launch can be between mkdir and its exclusive marker write, or
  // a previous launch can have died in that interval. Keep the unmarked
  // directory exactly as found; one fresh home outside it can still run.
  if (!lstatSync(path.join(root, ROOT_MARK), { throwIfNoEntry: false }) &&
      readdirSync(root).length === 0) return null;
  return { root, stat: checkScratch(root) };
}

function processExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

// A per-home marker is outside the home so a late CLI mkdir cannot erase
// ownership evidence. Marker names contain only the generated name, no login.
function removeMarkedHome(scratch, name) {
  const root = scratch.root;
  if (!HOME_NAME.test(name) || !sameEntry(scratch.stat, checkScratch(root))) return false;
  if (!marker(root, '.' + name)) return false;
  const home = path.join(root, name);
  try {
    const stat = lstatSync(home);
    if (!stat.isDirectory() || stat.uid !== UID) return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  // Leave ownership proof briefly even after successful deletion, so the next
  // process can erase a directory the service is still about to re-create.
  const now = new Date();
  lutimesSync(path.join(root, '.' + name), now, now);
  return true;
}

function sweepScratch(scratch) {
  const now = Date.now();
  for (const [home, { record, disposedAt }] of disposedHomes) {
    const expired = now - disposedAt > LATE_WRITE_MS;
    try {
      if (record.scratch.root === scratch.root && sameEntry(record.scratch.stat, scratch.stat) &&
          removeMarkedHome(scratch, record.name) && expired) {
        unlinkSync(path.join(scratch.root, '.' + record.name));
      }
    } catch { /* Leave unverified paths alone. */ }
    if (expired) disposedHomes.delete(home);
  }
  for (const entry of readdirSync(scratch.root)) {
    if (!entry.startsWith('.')) continue;
    const name = entry.slice(1);
    const pid = Number(HOME_NAME.exec(name)?.[1]);
    // Even an old mark for this PID can belong to a long-running probe.
    if (!pid || pid === process.pid || !processExited(pid)) continue;
    try {
      if (removeMarkedHome(scratch, name) && now - marker(scratch.root, entry).mtimeMs > LATE_WRITE_MS) {
        unlinkSync(path.join(scratch.root, entry));
      }
    } catch { /* Another sweep may have finished it, or verification failed. */ }
  }
}

function createTransientHome(temp) {
  const prefix = UID === undefined ? 'tank-grok-' : 'g-';
  const home = mkdtempSync(path.join(temp, prefix + process.pid + '-'));
  const stat = lstatSync(home);
  if (!stat.isDirectory() || (UID !== undefined && (stat.uid !== UID || !privateMode(stat, 0o700)))) {
    throw new Error('Unverified Grok temporary home');
  }
  return { home, stat };
}

function createUsageHome(tempDir) {
  // Without POSIX owner/mode information, never persist a reaper namespace.
  if (UID === undefined) return createTransientHome(tempDir);
  const temp = realpathSync(tempDir);
  const scratch = openScratch(temp);
  if (!scratch) return createTransientHome(temp);
  sweepScratch(scratch);
  const home = mkdtempSync(path.join(scratch.root, 'g-' + process.pid + '-'));
  const name = path.basename(home);
  try {
    writeFileSync(path.join(scratch.root, '.' + name), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    // No credentials have been staged yet. Remove only this empty allocation.
    if (sameEntry(scratch.stat, checkScratch(scratch.root))) {
      try { rmdirSync(home); } catch { /* Retain anything we cannot verify. */ }
    }
    throw error;
  }
  return { home, name, scratch };
}

function disposeUsageHome(record) {
  if (record.scratch) {
    disposedHomes.set(record.home, { record, disposedAt: Date.now() });
    removeMarkedHome(record.scratch, record.name);
  } else {
    if (UID !== undefined) checkTempAncestors(path.dirname(record.home));
    const stat = lstatSync(record.home, { throwIfNoEntry: false });
    if (stat?.isDirectory() && (UID === undefined || stat.uid === UID) && sameEntry(record.stat, stat)) {
      rmSync(record.home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  }
}

module.exports = { createUsageHome, disposeUsageHome };
