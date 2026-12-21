'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ws = require('../lib/winservice');

test('parseArgs reads command and flags', () => {
  const o = ws.parseArgs(['install', '--dry-run', '--system', '--elevate']);
  assert.deepStrictEqual([o.command, o.dryRun, o.system, o.elevate, o.errors], ['install', true, true, true, []]);
});

test('parseArgs reports bad input', () => {
  assert.ok(ws.parseArgs([]).errors.length);
  assert.ok(ws.parseArgs(['bogus']).errors.length);
  assert.ok(ws.parseArgs(['start', '--nope']).errors.length);
});

test('buildServiceXml has restart policy, logging, escaped values', () => {
  const xml = ws.buildServiceXml({
    nodePath: 'C:\\Program Files\\node.exe', repoRoot: 'D:\\r&d', logDir: 'C:\\PD\\logs', env: { A: 'x"y' },
  });
  assert.match(xml, /<startmode>Automatic<\/startmode>/);
  assert.strictEqual((xml.match(/delay="10 sec"/g) || []).length, 3);
  assert.match(xml, /<onfailure action="restart" delay="60 sec"\/>/);
  assert.match(xml, /<resetfailure>1 hour<\/resetfailure>/);
  assert.match(xml, /<log mode="roll-by-size">/);
  assert.match(xml, /D:\\r&amp;d/);
  assert.match(xml, /value="x&quot;y"/);
  assert.match(xml, /<arguments>server.js<\/arguments>/);
});

test('buildEnv defaults the service to 0.0.0.0:2222 and lets the caller env override it', () => {
  const base = ws.buildEnv({ PATH: 'p' }, {});
  assert.strictEqual(base.HERDR_WEB_HOST, '0.0.0.0');
  assert.strictEqual(base.HERDR_WEB_PORT, '2222');
  const custom = ws.buildEnv({ HERDR_WEB_HOST: '127.0.0.1', HERDR_WEB_PORT: '9000' }, {});
  assert.strictEqual(custom.HERDR_WEB_HOST, '127.0.0.1');
  assert.strictEqual(custom.HERDR_WEB_PORT, '9000');
});

test('buildEnv passes through user env', () => {
  const env = ws.buildEnv({ USERPROFILE: 'C:\\u', HERDR_WEB_PORT: '2222', PATH: 'p' }, { X: '1' });
  assert.strictEqual(env.HERDR_WEB_PORT, '2222');
  assert.strictEqual(env.HOME, 'C:\\u');
  assert.strictEqual(env.X, '1');
});

function fakeFs(files, dirs = {}) {
  return {
    statSync: (p) => {
      if (!files.has(p)) throw new Error('ENOENT');
      return { isFile: () => true };
    },
    readdirSync: (p) => {
      if (!dirs[p]) throw new Error('ENOENT');
      return dirs[p];
    },
  };
}

test('resolveHerdrBinary prefers env, then PATH, then releases, then shim', () => {
  const p = path.win32;
  const base = { USERPROFILE: 'C:\\u' };
  assert.strictEqual(ws.resolveHerdrBinary({ env: { ...base, HERDR_BIN_PATH: 'C:\\h.exe' }, fsImpl: fakeFs(new Set(['C:\\h.exe'])), pathImpl: p }), 'C:\\h.exe');
  assert.strictEqual(ws.resolveHerdrBinary({ env: { ...base, PATH: 'C:\\a;C:\\b' }, fsImpl: fakeFs(new Set(['C:\\b\\herdr.exe'])), pathImpl: p }), 'C:\\b\\herdr.exe');
  const rel = 'C:\\u\\.herdr\\packages\\standalone\\releases';
  assert.strictEqual(
    ws.resolveHerdrBinary({ env: base, fsImpl: fakeFs(new Set([`${rel}\\0.9.5\\herdr.exe`]), { [rel]: ['0.9.4', '0.9.5'] }), pathImpl: p }),
    `${rel}\\0.9.5\\herdr.exe`,
  );
  assert.strictEqual(ws.resolveHerdrBinary({ env: base, fsImpl: fakeFs(new Set(['C:\\u\\.herdr\\herdr.exe'])), pathImpl: p }), 'C:\\u\\.herdr\\herdr.exe');
  assert.strictEqual(ws.resolveHerdrBinary({ env: base, fsImpl: fakeFs(new Set()), pathImpl: p }), null);
});

test('planActions is idempotent: reinstall removes the old service first', () => {
  const fresh = ws.planActions('install', { installed: false, system: false }).map((a) => a.arg || a.type);
  const again = ws.planActions('install', { installed: true, system: false }).map((a) => a.arg || a.type);
  assert.deepStrictEqual(fresh, ['remove-scheduled-task', 'write-files', 'install', 'set-account', 'start']);
  assert.deepStrictEqual(again, ['remove-scheduled-task', 'write-files', 'stop', 'uninstall', 'install', 'set-account', 'start']);
  assert.ok(!ws.planActions('install', { installed: false, system: true }).some((a) => a.type === 'set-account'));
  assert.deepStrictEqual(ws.planActions('uninstall', { installed: false, system: false }).map((a) => a.type), ['remove-scheduled-task']);
});

test('resolveNodePath avoids per-session fnm shims', () => {
  const p = path.win32;
  const fsImpl = fakeFs(new Set(['C:\\Program Files\\nodejs\\node.exe']));
  const shim = 'C:\\x\\fnm_multishells\\1\\node.exe';
  assert.strictEqual(ws.resolveNodePath({ execPath: shim, env: { PATH: 'C:\\x\\fnm_multishells\\1;C:\\Program Files\\nodejs' }, fsImpl, pathImpl: p }), 'C:\\Program Files\\nodejs\\node.exe');
  assert.strictEqual(ws.resolveNodePath({ execPath: 'C:\\n\\node.exe', env: {}, fsImpl, pathImpl: p }), 'C:\\n\\node.exe');
  assert.strictEqual(ws.resolveNodePath({ execPath: shim, env: { NODE_EXE: 'D:\\node.exe' }, fsImpl, pathImpl: p }), 'D:\\node.exe');
});

test('resolveNodePath falls back to the durable fnm install dir', () => {
  const p = path.win32;
  const shim = 'C:\\x\\fnm_multishells\\1\\node.exe';
  const root = 'C:\\u\\AppData\\Roaming\\fnm\\node-versions';
  const fsImpl = fakeFs(
    new Set([`${root}\\v20.1.0\\installation\\node.exe`, `${root}\\v22.5.1\\installation\\node.exe`]),
    { [root]: ['.downloads', 'v20.1.0', 'v22.5.1'] },
  );
  const env = { PATH: 'C:\\x\\fnm_multishells\\1', APPDATA: 'C:\\u\\AppData\\Roaming' };
  assert.strictEqual(
    ws.resolveNodePath({ execPath: shim, env, fsImpl, pathImpl: p, version: 'v22.5.1' }),
    `${root}\\v22.5.1\\installation\\node.exe`,
  );
  assert.strictEqual(
    ws.resolveNodePath({ execPath: shim, env, fsImpl, pathImpl: p, version: 'v18.0.0' }),
    `${root}\\v20.1.0\\installation\\node.exe`,
  );
  assert.strictEqual(
    ws.resolveNodePath({ execPath: shim, env: { PATH: '' }, fsImpl: fakeFs(new Set()), pathImpl: p }),
    shim,
  );
});

test('herdr-server target wraps herdr.exe server, optionally disabled', () => {
  const o = ws.parseArgs(['install', '--target=herdr-server', '--disabled']);
  assert.deepStrictEqual([o.target, o.disabled, o.errors], ['herdr-server', true, []]);
  assert.ok(ws.parseArgs(['install', '--target=nope']).errors.length);
  const xml = ws.buildServiceXml({ target: 'herdr-server', herdrBin: 'C:\\h\\herdr.exe', logDir: 'C:\\PD\\logs', env: {}, disabled: true });
  assert.match(xml, /<id>herdr-server<\/id>/);
  assert.match(xml, /<executable>C:\\h\\herdr.exe<\/executable>/);
  assert.match(xml, /<arguments>server<\/arguments>/);
  assert.match(xml, /<startmode>Disabled<\/startmode>/);
  assert.doesNotMatch(xml, /workingdirectory/);
  assert.match(ws.wrapperPaths('C:\\PD', undefined, 'herdr-server').xml, /herdr-server[\\/]herdr-server\.xml$/);
  const plan = ws.planActions('install', { installed: false, system: false, disabled: true });
  assert.ok(!plan.some((a) => a.arg === 'start'));
});
