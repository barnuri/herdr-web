'use strict';

const fs = require('fs');
const path = require('path');

const SERVICE_NAME = 'herdr-web';
const WINSW_VERSION = '2.12.0';
const WINSW_URL = `https://github.com/winsw/winsw/releases/download/v${WINSW_VERSION}/WinSW-x64.exe`;
const WINSW_SHA256 = '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da';
const TARGETS = ['herdr-web', 'herdr-server'];
const COMMANDS = ['install', 'uninstall', 'start', 'stop', 'restart', 'status', 'retire-task'];
const VALUE_FLAGS = { '--name': 'name', '--target': 'target', '--port': 'port', '--host': 'host', '--data-dir': 'dataDir' };

function parseArgs(argv, env = {}) {
  const opts = {
    command: null, dryRun: false, system: false, elevate: false, errors: [], extraEnv: {},
    name: null, target: SERVICE_NAME, disabled: false,
    port: null, host: null, dataDir: env.HERDR_WEB_DATA_DIR || null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--system') opts.system = true;
    else if (arg === '--disabled') opts.disabled = true;
    else if (arg === '--elevate') opts.elevate = true;
    else if (VALUE_FLAGS[flag] || flag === '--env') {
      const value = eq > 0 ? arg.slice(eq + 1) : argv[(i += 1)];
      if (value === undefined || value === '') opts.errors.push(`${flag} needs a value`);
      else if (flag === '--env') {
        const at = value.indexOf('=');
        if (at < 1) opts.errors.push('--env needs KEY=VALUE');
        else opts.extraEnv[value.slice(0, at)] = value.slice(at + 1);
      } else opts[VALUE_FLAGS[flag]] = value;
    } else if (arg.startsWith('--')) opts.errors.push(`unknown option ${arg}`);
    else if (!opts.command && COMMANDS.includes(arg)) opts.command = arg;
    else opts.errors.push(`unknown argument ${arg}`);
  }
  if (!TARGETS.includes(opts.target)) opts.errors.push(`unknown target ${opts.target} (${TARGETS.join('|')})`);
  opts.name ??= opts.target === SERVICE_NAME ? env.HERDR_WEB_SERVICE_NAME || SERVICE_NAME : opts.target;
  if (!opts.command && !opts.errors.length) opts.errors.push(`missing command (${COMMANDS.join('|')})`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.name)) opts.errors.push(`invalid service name ${opts.name}`);
  if (opts.port !== null && !(/^\d+$/.test(opts.port) && Number(opts.port) >= 1 && Number(opts.port) <= 65535)) {
    opts.errors.push(`invalid port ${opts.port}`);
  }
  return opts;
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const DEFAULT_SERVICE_HOST = '0.0.0.0';
const DEFAULT_SERVICE_PORT = '2222';

function buildEnv(env, extra) {
  const out = { HERDR_WEB_HOST: DEFAULT_SERVICE_HOST, HERDR_WEB_PORT: DEFAULT_SERVICE_PORT, ...extra };
  for (const key of ['HERDR_WEB_HOST', 'HERDR_WEB_PORT', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'PATH']) {
    if (env[key] && !extra?.[key]) out[key] = env[key];
  }
  if (!out.HOME && env.USERPROFILE) out.HOME = env.USERPROFILE;
  return out;
}

// target 'herdr-server' wraps `herdr.exe server` (needs herdrBin) instead of `node server.js`.
function buildServiceXml({ nodePath, repoRoot, logDir, env, target = SERVICE_NAME, name = target, herdrBin, disabled = false }) {
  const isServer = target === 'herdr-server';
  const lines = ['<service>'];
  const add = (line) => lines.push(`  ${line}`);
  add(`<id>${xmlEscape(name)}</id>`);
  const title = isServer ? 'herdr server' : 'Herdr Web';
  add(`<name>${name === target ? title : `${title} (${xmlEscape(name)})`}</name>`);
  add(isServer ? '<description>Headless herdr server (herdr server)</description>' : '<description>Mobile-first web UI for herdr (node server.js)</description>');
  add(`<executable>${xmlEscape(isServer ? herdrBin : nodePath)}</executable>`);
  add(isServer ? '<arguments>server</arguments>' : '<arguments>server.js</arguments>');
  if (!isServer) add(`<workingdirectory>${xmlEscape(repoRoot)}</workingdirectory>`);
  add(`<startmode>${disabled ? 'Disabled' : 'Automatic'}</startmode>`);
  add('<stoptimeout>15 sec</stoptimeout>');
  for (const [key, value] of Object.entries(env)) {
    add(`<env name="${xmlEscape(key)}" value="${xmlEscape(value)}"/>`);
  }
  for (let i = 0; i < 3; i += 1) add('<onfailure action="restart" delay="10 sec"/>');
  add('<onfailure action="restart" delay="60 sec"/>');
  add('<resetfailure>1 hour</resetfailure>');
  add(`<logpath>${xmlEscape(logDir)}</logpath>`);
  add('<log mode="roll-by-size">');
  add('  <sizeThreshold>10240</sizeThreshold>');
  add('  <keepFiles>8</keepFiles>');
  add('</log>');
  lines.push('</service>');
  return `${lines.join('\n')}\n`;
}

function resolveHerdrBinary({ env, fsImpl = fs, pathImpl = path }) {
  const isFile = (p) => {
    try {
      return fsImpl.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (env.HERDR_BIN_PATH && isFile(env.HERDR_BIN_PATH)) return env.HERDR_BIN_PATH;
  for (const dir of (env.PATH || '').split(pathImpl.delimiter).filter(Boolean)) {
    const candidate = pathImpl.join(dir, 'herdr.exe');
    if (isFile(candidate)) return candidate;
  }
  const home = env.USERPROFILE || env.HOME;
  if (!home) return null;
  const releases = pathImpl.join(home, '.herdr', 'packages', 'standalone', 'releases');
  let names = [];
  try {
    names = fsImpl.readdirSync(releases).sort().reverse();
  } catch {
    names = [];
  }
  for (const name of names) {
    const candidate = pathImpl.join(releases, name, 'herdr.exe');
    if (isFile(candidate)) return candidate;
  }
  const shim = pathImpl.join(home, '.herdr', 'herdr.exe');
  return isFile(shim) ? shim : null;
}

// fnm/nvm multishell dirs are per-session and vanish; a service needs a durable node.exe.
function resolveNodePath({ execPath, env, fsImpl = fs, pathImpl = path, version = process.version }) {
  if (env.NODE_EXE) return env.NODE_EXE;
  if (!/fnm_multishells/i.test(execPath)) return execPath;
  for (const dir of (env.PATH || '').split(pathImpl.delimiter).filter(Boolean)) {
    if (/fnm_multishells/i.test(dir)) continue;
    const candidate = pathImpl.join(dir, 'node.exe');
    try {
      if (fsImpl.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  const fnmRoot = env.FNM_DIR || (env.APPDATA ? pathImpl.join(env.APPDATA, 'fnm') : '');
  if (fnmRoot) {
    const versionsDir = pathImpl.join(fnmRoot, 'node-versions');
    let names = [];
    try {
      names = fsImpl.readdirSync(versionsDir);
    } catch {}
    const ordered = [version, ...names.filter((n) => n !== version)].filter((n) => /^v\d/.test(n));
    for (const name of ordered) {
      const candidate = pathImpl.join(versionsDir, name, 'installation', 'node.exe');
      try {
        if (fsImpl.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return execPath;
}

function wrapperPaths(programData, pathImpl = path.win32, name = SERVICE_NAME) {
  const dir = pathImpl.join(programData, name);
  return {
    dir,
    exe: pathImpl.join(dir, `${name}.exe`),
    xml: pathImpl.join(dir, `${name}.xml`),
    logDir: pathImpl.join(dir, 'logs'),
  };
}

// Returns the ordered action list for a command; each action is data so --dry-run can print it.
function planActions(command, { installed, system, disabled = false }) {
  switch (command) {
    case 'install':
      return [
        { type: 'write-files' },
        ...(installed ? [{ type: 'wrapper', arg: 'stop', ignoreFail: true }, { type: 'wrapper', arg: 'uninstall', ignoreFail: true }] : []),
        { type: 'wrapper', arg: 'install' },
        ...(system ? [] : [{ type: 'set-account' }]),
        ...(disabled ? [] : [{ type: 'wrapper', arg: 'start' }]),
      ];
    case 'uninstall':
      return installed
        ? [{ type: 'wrapper', arg: 'stop', ignoreFail: true }, { type: 'wrapper', arg: 'uninstall' }, { type: 'remove-scheduled-task' }]
        : [{ type: 'remove-scheduled-task' }];
    case 'retire-task':
      return [{ type: 'verify-running' }, { type: 'remove-scheduled-task' }];
    default:
      return [{ type: 'wrapper', arg: command }];
  }
}

module.exports = {
  SERVICE_NAME, TARGETS, WINSW_URL, WINSW_SHA256, COMMANDS,
  parseArgs, xmlEscape, buildEnv, buildServiceXml, resolveHerdrBinary, resolveNodePath, wrapperPaths, planActions,
};

