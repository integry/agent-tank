const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { createUsageHome, disposeUsageHome } = require('../../src/agents/grok-scratch.js');

const posix = process.getuid ? it : it.skip;

posix('simultaneous first probes can both allocate and clean up their own home', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'grok-first-')));
  const scratch = path.join(root, 'at-g-' + process.getuid());
  const paused = path.join(root, 'paused');
  const release = path.join(root, 'release');
  const observed = path.join(root, 'observed');
  const helper = require.resolve('../../src/agents/grok-scratch.js');
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const [helper, root, paused, release, observed] = process.argv.slice(1);
    const write = fs.writeFileSync;
    fs.writeFileSync = (filename, ...args) => {
      if (path.basename(filename) === '.agent-tank-grok-v1') {
        write(paused, '');
        const state = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(release)) {
          if (Date.now() > deadline) throw new Error('Fixture did not release first probe');
          Atomics.wait(state, 0, 0, 15);
        }
      }
      return write(filename, ...args);
    };
    const { createUsageHome, disposeUsageHome } = require(helper);
    const record = createUsageHome(root);
    write(observed, path.dirname(record.home));
    disposeUsageHome(record);
  `;
  let first, exited;
  try {
    first = spawn(process.execPath, ['-e', script, helper, root, paused, release, observed], {
      env: { HOME: root, TMPDIR: root, PATH: process.env.PATH },
      stdio: 'ignore'
    });
    exited = once(first, 'exit');
    const deadline = Date.now() + 3500;
    for (;;) {
      if (await fs.stat(paused).then(() => true, () => false)) break;
      if (first.exitCode !== null || Date.now() > deadline) throw new Error('First probe did not pause after mkdir');
      await sleep(15);
    }
    expect(await fs.readdir(scratch)).toEqual([]);
    const second = createUsageHome(root);
    try {
      expect(path.dirname(second.home)).toBe(root);
      expect(await fs.readdir(scratch)).toEqual([]);
    } finally {
      disposeUsageHome(second);
    }
    await expect(fs.lstat(second.home)).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.writeFile(release, '');
    expect(await exited).toEqual([0, null]);
    expect(await fs.readFile(observed, 'utf8')).toBe(scratch);
    expect((await fs.readdir(scratch)).filter(name => name.startsWith('g-'))).toEqual([]);
  } finally {
    if (first && first.exitCode === null) first.kill('SIGKILL');
    await exited;
    await fs.rm(root, { recursive: true, force: true });
  }
}, 10000);
