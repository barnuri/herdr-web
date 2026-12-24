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
  assert.deepStrictEqual(fresh, ['write-files', 'install', 'set-account', 'start']);
  assert.deepStrictEqual(again, ['write-files', 'stop', 'uninstall', 'install', 'set-account', 'start']);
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
  assert.strictEqual(o.name, 'herdr-server');
  assert.strictEqual(ws.parseArgs(['install', '--target=herdr-server', '--name', 'custom']).name, 'custom');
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

test('parseArgs reads name, port, host, data dir and env flags (both forms) and env defaults', () => {
  const o = ws.parseArgs(['install', '--name', 'herdr-web-7936', '--port=7936', '--host', '127.0.0.1', '--data-dir', 'D:\\d', '--env', 'A=b=c']);
  assert.deepStrictEqual([o.name, o.port, o.host, o.dataDir, o.extraEnv, o.errors], ['herdr-web-7936', '7936', '127.0.0.1', 'D:\\d', { A: 'b=c' }, []]);
  const d = ws.parseArgs(['status'], { HERDR_WEB_SERVICE_NAME: 'x1', HERDR_WEB_DATA_DIR: 'E:\\q' });
  assert.deepStrictEqual([d.name, d.dataDir], ['x1', 'E:\\q']);
  assert.strictEqual(ws.parseArgs(['status']).name, 'herdr-web');
});

test('parseArgs rejects bad name, port and missing values', () => {
  assert.ok(ws.parseArgs(['status', '--name', 'a b']).errors.length);
  assert.ok(ws.parseArgs(['status', '--port', '70000']).errors.length);
  assert.ok(ws.parseArgs(['status', '--port']).errors.length);
  assert.ok(ws.parseArgs(['status', '--env', 'novalue']).errors.length);
});

test('wrapperPaths and XML use the service name', () => {
  const p = ws.wrapperPaths('C:\\PD', path.win32, 'herdr-web-7936');
  assert.strictEqual(p.xml, 'C:\\PD\\herdr-web-7936\\herdr-web-7936.xml');
  assert.strictEqual(ws.wrapperPaths('C:\\PD').dir, 'C:\\PD\\herdr-web');
  const xml = ws.buildServiceXml({ nodePath: 'n', repoRoot: 'r', logDir: 'l', env: {}, name: 'herdr-web-7936' });
  assert.match(xml, /<id>herdr-web-7936<\/id>/);
  assert.match(ws.buildServiceXml({ nodePath: 'n', repoRoot: 'r', logDir: 'l', env: {} }), /<id>herdr-web<\/id>/);
});

test('retire-task verifies the service runs before removing the task; install never removes it', () => {
  assert.deepStrictEqual(ws.planActions('retire-task', { installed: true, system: false }).map((a) => a.type), ['verify-running', 'remove-scheduled-task']);
  assert.ok(!ws.planActions('install', { installed: true, system: false }).some((a) => a.type === 'remove-scheduled-task'));
});
