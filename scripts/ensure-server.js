'use strict';
// Node equivalent of ensure-server.sh. Windows: no-op when the service exists or the server answers.
// Other platforms: delegate to the unchanged bash script.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PLUGIN_ID = 'barnuri.herdr-web';
const pluginDir = process.env.HERDR_PLUGIN_ROOT || path.resolve(__dirname, '..');

if (process.platform !== 'win32') {
  const res = spawnSync('bash', [path.join(__dirname, 'ensure-server.sh')], { stdio: 'inherit' });
  process.exit(res.status ?? 0);
}

const configDir = process.env.HERDR_PLUGIN_CONFIG_DIR || path.join(os.homedir(), '.config', 'herdr-web');
const stateDir = process.env.HERDR_WEB_STATE_DIR || path.join(os.homedir(), '.config', 'herdr', 'plugins', 'state', PLUGIN_ID);

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

const config = readConfig();
const port = Number.parseInt(process.env.HERDR_WEB_PORT || config.port, 10) || 7936;
let host = process.env.HERDR_WEB_HOST || config.host || '127.0.0.1';
if (['0.0.0.0', '::', '[::]'].includes(host)) host = '127.0.0.1';

function isUp() {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/', timeout: 2000 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

async function main() {
  if (await isUp()) return;
  // a service owns restarts (WinSW onfailure), so never start a twin
  if (spawnSync('sc.exe', ['query', 'herdr-web'], { stdio: 'ignore' }).status === 0) return;
  if (!fs.existsSync(path.join(pluginDir, 'server.js'))) return;
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = path.join(stateDir, 'ensure.lock');
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > 60000) fs.rmdirSync(lock);
  } catch {}
  try {
    fs.mkdirSync(lock);
  } catch {
    return;
  }
  try {
    const out = fs.openSync(path.join(stateDir, 'server.log'), 'a');
    fs.writeSync(out, `${new Date().toISOString()} herdr-web: not answering on ${host}:${port}, starting server.js\n`);
    spawn(process.execPath, ['server.js'], {
      cwd: pluginDir,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, HERDR_ENV: '1', HERDR_PLUGIN_ID: PLUGIN_ID, HERDR_PLUGIN_ROOT: pluginDir, HERDR_PLUGIN_CONFIG_DIR: configDir, HERDR_PLUGIN_STATE_DIR: stateDir, HERDR_PLUGIN_EVENT: 'startup' },
    }).unref();
    for (let i = 0; i < 40 && !(await isUp()); i += 1) await new Promise((r) => setTimeout(r, 250));
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {}
  }
}

main();
