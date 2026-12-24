'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('node:child_process');

const HERDR_CONFIG_PATH_ENV = 'HERDR_CONFIG_PATH';
const BIDI_TRANSFORM = 'bidi';
const TABLE_HEADER = /^\[([^\]]+)\]$/;
const UI_KEY = /^(bidi|pane_transforms)\s*=\s*(.*)$/;
const DOTTED_KEY = /^ui\.(bidi|pane_transforms)\s*=\s*(.*)$/;

// The fork shares its version with upstream and omits bidi from --default-config.
function nativeBidiDefault(binary = process.env.HERDR_BIN_PATH || 'herdr') {
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-web-probe-'));
    const file = path.join(dir, 'config.toml');
    fs.writeFileSync(file, '[ui]\nbidi = true\n');
    const result = childProcess.spawnSync(binary, ['config', 'check'], {
      env: { ...process.env, HERDR_CONFIG_PATH: file }, timeout: 2000, windowsHide: true,
    });
    if (result.error) {
      process.stderr.write(`herdr-web: native BiDi probe failed: ${result.error.message}\n`);
    }
    return result.status === 0;
  } catch (error) {
    process.stderr.write(`herdr-web: cannot prepare native BiDi probe: ${error.message}\n`);
    return false;
  } finally {
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function herdrConfigPath() {
  return process.env[HERDR_CONFIG_PATH_ENV] || path.join(os.homedir(), '.config', 'herdr', 'config.toml');
}

function stripComment(line) {
  return line.replace(/\s+#.*$/, '').replace(/^#.*$/, '').trim();
}

// the array value may span lines, so gather until its closing bracket
function readArrayValue(lines, start, firstPart) {
  let value = firstPart;
  for (let index = start + 1; !value.includes(']') && index < lines.length; index++) {
    value += ` ${stripComment(lines[index])}`;
  }
  return value;
}

function keyPatternFor(table) {
  if (table === 'ui') {
    return UI_KEY;
  }
  if (table === '') {
    return DOTTED_KEY;
  }
  return null;
}

function configuredBidi(toml, nativeDefault) {
  const lines = toml.split(/\r?\n/);
  let table = '';
  for (let index = 0; index < lines.length; index++) {
    const line = stripComment(lines[index]);
    const header = TABLE_HEADER.exec(line);
    if (header) {
      table = header[1].trim();
      continue;
    }
    const match = keyPatternFor(table)?.exec(line);
    if (match?.[1] === 'bidi' && /^(true|false)\s*(?:#.*)?$/.test(match[2])) {
      return match[2].startsWith('true');
    }
    if (match?.[1] === 'pane_transforms' && !nativeDefault) {
      return new RegExp(`["']${BIDI_TRANSFORM}["']`).test(readArrayValue(lines, index, match[2]));
    }
  }
  return nativeDefault;
}

/** True when herdr's own config turns on its BiDi row transform, so herdr already sends visual order. */
function herdrBidiEnabled(configPath = herdrConfigPath(), nativeDefault = false) {
  let toml;
  try {
    toml = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      process.stderr.write(`herdr-web: cannot read herdr config at ${configPath}: ${error.message}\n`);
    }
    return nativeDefault;
  }
  return configuredBidi(toml, nativeDefault);
}

/** Whether the browser should reorder RTL text: `auto` defers to herdr's own BiDi setting. */
function resolveClientBidi(setting, configPath = herdrConfigPath(), nativeDefault = false) {
  if (setting === 'auto') {
    return !herdrBidiEnabled(configPath, nativeDefault);
  }
  return setting;
}

module.exports = { herdrBidiEnabled, herdrConfigPath, resolveClientBidi, nativeBidiDefault };
