'use strict';
// Install/manage herdr-web as a real Windows service (WinSW wrapper). Windows only.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ws = require('../lib/winservice');

const repoRoot = path.resolve(__dirname, '..');
const opts = ws.parseArgs(process.argv.slice(2), process.env);
const log = (msg) => process.stdout.write(`${msg}\n`);

function fail(msg, code = 1) {
  process.stderr.write(`herdr-web service: ${msg}\n`);
  process.exit(code);
}

function sc(...args) {
  return spawnSync('sc.exe', args, { encoding: 'utf8' });
}

function isInstalled() {
  return sc('query', opts.name).status === 0;
}

function isRunning() {
  return /STATE\s*:\s*4\s+RUNNING/.test(sc('query', opts.name).stdout || '');
}

function isElevated() {
  return spawnSync('net.exe', ['session'], { stdio: 'ignore' }).status === 0;
}

function relaunchElevated() {
  const quote = (s) => `'${s.replace(/'/g, "''")}'`;
  const args = [path.join(__dirname, 'service.js'), ...process.argv.slice(2).filter((a) => a !== '--elevate')];
  const script = `Start-Process -Verb RunAs -Wait -FilePath ${quote(process.execPath)} -ArgumentList ${args.map(quote).join(',')}`;
  process.exit(spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { stdio: 'inherit' }).status ?? 1);
}

function promptPassword() {
  if (process.env.SERVICE_PASSWORD_EMPTY === '1') return Promise.resolve('');
  if (process.env.SERVICE_PASSWORD !== undefined) return Promise.resolve(process.env.SERVICE_PASSWORD);
  if (!process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    process.stdout.write(`Password for ${currentAccount()} (not echoed): `);
    let value = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\b' || ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    });
  });
}

function currentAccount() {
  return `.\\${os.userInfo().username}`;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function ensureWrapper(paths) {
  if (fs.existsSync(paths.exe) && sha256(fs.readFileSync(paths.exe)) === ws.WINSW_SHA256) return;
  const cache = path.join(os.tmpdir(), 'WinSW-x64-2.12.0.exe');
  let buf = fs.existsSync(cache) ? fs.readFileSync(cache) : null;
  if (!buf || sha256(buf) !== ws.WINSW_SHA256) {
    log(`downloading ${ws.WINSW_URL}`);
    const res = await fetch(ws.WINSW_URL);
    if (!res.ok) fail(`download failed: HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
    if (sha256(buf) !== ws.WINSW_SHA256) fail('WinSW checksum mismatch, refusing to install it');
    fs.writeFileSync(cache, buf);
  }
  fs.copyFileSync(cache, paths.exe);
}

function buildXml(paths) {
  const env = process.env;
  const herdrBin = ws.resolveHerdrBinary({ env });
  if (!herdrBin && opts.target === 'herdr-server' && !opts.dryRun) fail('herdr.exe not found, set HERDR_BIN_PATH');
  if (!herdrBin) process.stderr.write('warning: herdr.exe not found, HERDR_BIN_PATH not set\n');
  const extra = {
    HERDR_PLUGIN_CONFIG_DIR: opts.dataDir || env.HERDR_PLUGIN_CONFIG_DIR || path.join(os.homedir(), '.config', 'herdr-web'),
    ...(opts.port ? { HERDR_WEB_PORT: opts.port } : {}),
    ...(opts.host ? { HERDR_WEB_HOST: opts.host } : {}),
    ...opts.extraEnv,
  };
  if (herdrBin) extra.HERDR_BIN_PATH = herdrBin;
  return ws.buildServiceXml({
    nodePath: ws.resolveNodePath({ execPath: process.execPath, env }),
    name: opts.name,
    repoRoot,
    logDir: paths.logDir,
    target: opts.target,
    herdrBin: herdrBin || 'herdr.exe',
    disabled: opts.disabled,
    env: ws.buildEnv(opts.port || opts.host ? { ...env, HERDR_WEB_PORT: '', HERDR_WEB_HOST: '' } : env, extra),
  });
}

function removeScheduledTask() {
  const q = spawnSync('schtasks.exe', ['/Query', '/TN', opts.name], { stdio: 'ignore' });
  if (q.status !== 0) return;
  log(`removing scheduled task ${opts.name}`);
  spawnSync('schtasks.exe', ['/End', '/TN', opts.name], { stdio: 'ignore' });
  spawnSync('schtasks.exe', ['/Delete', '/TN', opts.name, '/F'], { stdio: 'inherit' });
}

async function main() {
  if (opts.errors.length) fail(`${opts.errors.join('; ')}\nusage: node scripts/service.js <${ws.COMMANDS.join('|')}> [--name N] [--port P] [--host H] [--data-dir D] [--env K=V] [--dry-run] [--system] [--elevate]`, 2);
  const paths = ws.wrapperPaths(process.env.ProgramData || 'C:\\ProgramData', path.win32, opts.name);

  if (opts.dryRun) {
    const installed = process.platform === 'win32' ? isInstalled() : false;
    log(`# dry run: ${opts.command}${opts.system ? ' --system' : ''} (nothing is changed)`);
    log(`wrapper: ${paths.exe}\nconfig:  ${paths.xml}`);
    for (const action of ws.planActions(opts.command, { installed, system: opts.system, disabled: opts.disabled })) log(`action: ${JSON.stringify(action)}`);
    if (opts.command === 'install') {
      log(opts.system ? 'account: LocalSystem (herdr client access will likely fail)' : `account: ${currentAccount()} (password from SERVICE_PASSWORD or prompt)`);
      log(buildXml(paths));
    }
    return;
  }

  if (process.platform !== 'win32') fail('Windows only');
  if (!isElevated()) {
    if (opts.elevate) return relaunchElevated();
    fail('administrator rights required: run from an elevated terminal, or add --elevate', 3);
  }

  const wrapper = (arg) => spawnSync(paths.exe, [arg], { stdio: 'inherit' });
  if (opts.command === 'status') {
    if (!isInstalled()) return log(`${opts.name} service: not installed`);
    return process.stdout.write(sc('query', opts.name).stdout);
  }
  const installed = isInstalled();
  if (opts.command !== 'install' && !installed && opts.command !== 'uninstall') fail('service is not installed (run install first)');

  let password = null;
  if (opts.command === 'install' && !opts.system) password = await promptPassword();

  for (const action of ws.planActions(opts.command, { installed, system: opts.system, disabled: opts.disabled })) {
    if (action.type === 'verify-running') {
      if (!isRunning()) fail(`service ${opts.name} is not running; keeping the scheduled task`);
    } else if (action.type === 'remove-scheduled-task') removeScheduledTask();
    else if (action.type === 'write-files') {
      fs.mkdirSync(paths.logDir, { recursive: true });
      await ensureWrapper(paths);
      fs.writeFileSync(paths.xml, buildXml(paths));
    } else if (action.type === 'wrapper') {
      const res = wrapper(action.arg);
      if (res.status !== 0 && !action.ignoreFail) fail(`wrapper ${action.arg} failed (exit ${res.status})`);
    } else if (action.type === 'set-account') {
      const res = spawnSync('sc.exe', ['config', opts.name, 'obj=', currentAccount(), 'password=', password], { encoding: 'utf8' });
      if (res.status !== 0) fail('could not set the service account (wrong password?)');
    }
  }
  log(`${opts.name} service: ${opts.command} done`);
}

main();

