import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// Credentials live in the user's config directory. The encryption key exists
// only on paired devices, so it must survive reinstalls and `npx` cache
// cleanups; older versions kept it inside the package directory.
const CONFIG_DIR = process.env.STUF_CONFIG_DIR
  || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'stuf-mcp');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const PENDING_PATH = path.join(CONFIG_DIR, 'pending.json');
const LEGACY_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '.stuf-mcp.json');

function read(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function write(file, data) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function getConfigPath() { return CONFIG_PATH; }

export function loadConfig() {
  const { STUF_SERVER_URL, STUF_DEVICE_TOKEN, STUF_ENCRYPTION_KEY } = process.env;
  if (STUF_SERVER_URL && STUF_DEVICE_TOKEN && STUF_ENCRYPTION_KEY) {
    return { serverUrl: STUF_SERVER_URL, deviceToken: STUF_DEVICE_TOKEN, encryptionKey: STUF_ENCRYPTION_KEY };
  }
  const config = read(CONFIG_PATH);
  if (config) return config;
  const legacy = read(LEGACY_PATH);
  if (legacy) {
    try {
      write(CONFIG_PATH, legacy);
    } catch (err) {
      console.error(`Could not copy credentials to ${CONFIG_PATH}: ${err.message}`);
    }
  }
  return legacy;
}

export function saveConfig(config) { write(CONFIG_PATH, config); }

// Credentials for a redemption whose outcome is not known yet.
export function loadPending() { return read(PENDING_PATH); }
export function savePending(pending) { write(PENDING_PATH, pending); }
export function clearPending() { fs.rmSync(PENDING_PATH, { force: true }); }
