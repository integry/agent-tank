const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// Grok 2's background service outlives a killed `grok` for a moment and writes
// cache files back into the temporary home Agent Tank already removed. The
// next Agent Tank run must clear what an exited run left behind.
const posix = process.platform === 'win32' ? it.skip : it;

posix('clears a temporary home recreated after its Agent Tank process exited', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-late-'));
  const scratch = path.join(root, 'at-g-' + process.getuid());
  const auth = JSON.stringify({ 'cursor::session': { key: 'synthetic-session' } });
  const run = async late => {
    await fs.writeFile(path.join(root, 'late'), late ? '1' : '');
    const child = spawn(process.execPath, ['bin/agent-tank.js', '--agent', 'grok:work=' + root, '--once', '--json', '--no-history'], {
      cwd: path.resolve(__dirname, '../..'), stdio: 'ignore',
      env: { HOME: root, TMPDIR: root, PATH: root },
    });
    return once(child, 'exit', { signal: AbortSignal.timeout(8000) });
  };
  const homes = () => fs.readdir(scratch).then(names => names.filter(name => name.startsWith('g-')));
  try {
    await fs.writeFile(path.join(root, 'auth.json'), auth);
    await fs.symlink(process.execPath, path.join(root, 'node'));
    // The detached "service" rewrites the home after grok exits and after
    // Agent Tank has deleted it, as the real background service does.
    await fs.writeFile(path.join(root, 'grok'), `#!/usr/bin/env node
// Agent Tank gives grok a fixed environment, so the mode is a file beside the home.
const { spawn } = require('node:child_process');
const path = require('node:path');
if (require('node:fs').readFileSync(path.join(process.env.HOME, '..', '..', 'late'), 'utf8')) {
  const script = "setTimeout(() => require('node:fs').mkdirSync(process.argv[1] + '/.grok/agent-host', { recursive: true }), 400)";
  spawn(process.execPath, ['-e', script, process.env.HOME], { detached: true, stdio: 'ignore' }).unref();
}
process.stdout.write(JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: 3 }));
`, { mode: 0o700 });

    expect((await run(true))[0]).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 800));
    const [left] = await homes();
    expect(left).toMatch(/^g-\d+-/);
    await expect(fs.stat(path.join(scratch, left, '.grok', 'auth.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    expect((await run(false))[0]).toBe(0);
    expect(await homes()).toEqual([]);
    expect(await fs.readFile(path.join(root, 'auth.json'), 'utf8')).toBe(auth);
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
}, 20000);
