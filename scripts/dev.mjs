#!/usr/bin/env node
// npm run dev: start SpatialIQ for this network, and keep it working when the network changes.
//
//   1. find this PC's LAN IPv4 (Wi-Fi / Ethernet; WSL, Docker, VPN and link-local adapters are skipped)
//   2. write it to .env as CLOVEAR_HOST_IP (phones and QR codes use it)
//   3. if the HTTPS certificate does not cover that IP, move it aside: the server makes a new one on start
//   4. docker compose up -d --build, wait for /api/health, print the links
//   5. keep watching: when the IP changes, repeat 2-4 (Ctrl+C stops watching; the server keeps running)
//
// Options (after `npm run dev --`):
//   --ip 192.168.1.20   use this address instead of detecting one
//   --no-build          start without rebuilding the image (faster when only the network changed)
//   --once              start, then exit instead of watching
//   --interval 10       seconds between network checks (default 10)

import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, '.env');
const CERT_DIR = path.join(ROOT, 'data', 'certs');
const PORT = 8443;

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? null : args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true;
};
const FIXED_IP = typeof opt('ip') === 'string' ? opt('ip') : null;
const BUILD = !opt('no-build');
const ONCE = !!opt('once');
const INTERVAL_S = Number(opt('interval')) || 10;

const log = (msg) => console.log(`[dev ${new Date().toLocaleTimeString()}] ${msg}`);

// ---------------------------------------------------------------- network

/** Adapters that are never the phone-facing LAN. */
const VIRTUAL = /vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback|Bluetooth|Tailscale|ZeroTier|Hamachi|TAP|TUN|WireGuard|OpenVPN|Npcap/i;

/** The LAN IPv4 to use: Wi-Fi/Ethernet first, private ranges first. */
export function detectIp() {
  const found = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const isPrivate = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);
      const physical = /wi-?fi|wlan|wireless|ethernet|^eth|^en/i.test(name);
      // "Local Area Connection* N" is Windows' Wi-Fi Direct / Mobile Hotspot adapter: only if nothing else is up.
      const hotspot = /Local Area Connection\*|Wi-?Fi Direct|Hotspot/i.test(name);
      found.push({ name, ip: a.address, score: (isPrivate ? 2 : 0) + (physical ? 1 : 0) - (hotspot ? 4 : 0) });
    }
  }
  found.sort((a, b) => b.score - a.score);
  return found[0] ?? null;
}

// ---------------------------------------------------------------- .env

function writeEnvIp(ip) {
  let text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  if (/^CLOVEAR_HOST_IP=.*$/m.test(text)) {
    if (new RegExp(`^CLOVEAR_HOST_IP=${ip.replace(/\./g, '\\.')}\\s*$`, 'm').test(text)) return false;
    text = text.replace(/^CLOVEAR_HOST_IP=.*$/m, `CLOVEAR_HOST_IP=${ip}`);
  } else {
    text = `${text}${text && !text.endsWith('\n') ? '\n' : ''}CLOVEAR_HOST_IP=${ip}\n`;
  }
  writeFileSync(ENV_FILE, text);
  return true;
}

// ---------------------------------------------------------------- certificate

/** Whether data/certs/cert.pem lists this IP (the server only creates a certificate when none exists). */
function certCovers(ip) {
  const pem = path.join(CERT_DIR, 'cert.pem');
  if (!existsSync(pem)) return false;
  try {
    const san = new X509Certificate(readFileSync(pem)).subjectAltName ?? '';
    return san.split(/,\s*/).includes(`IP Address:${ip}`);
  } catch {
    return false;
  }
}

function retireCert() {
  if (!existsSync(CERT_DIR)) return;
  const old = path.join(ROOT, 'data', 'certs_old');
  mkdirSync(old, { recursive: true });
  const dest = path.join(old, `certs_${new Date().toISOString().replace(/[:.]/g, '-')}`);
  renameSync(CERT_DIR, dest);
  log(`Certificate did not cover the new IP: moved to ${path.relative(ROOT, dest)} (a new one is created on start)`);
}

// ---------------------------------------------------------------- docker

/** The Docker engine answers (not only the CLI). `docker info` can exit 0 while the engine returns errors;
 *  `docker version` fails then. */
function dockerReady() {
  const r = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 20000 });
  return r.status === 0 && !!r.stdout.trim();
}

const DOCKER_HELP = `Docker Desktop's engine is not responding (often after a network change or sleep).
  Fix: right-click the Docker whale in the taskbar > Restart (or Quit Docker Desktop and open it again).
  If it stays stuck: run  wsl --shutdown  in PowerShell, then open Docker Desktop.
  Waiting for Docker…`;

class DockerDown extends Error {}

/** Wait until the engine answers; tell the user once how to fix it. */
async function waitForDocker(maxS = Infinity) {
  if (dockerReady()) return true;
  log(DOCKER_HELP);
  const end = Date.now() + maxS * 1000;
  let n = 0;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 5000));
    if (dockerReady()) {
      log('Docker is back.');
      return true;
    }
    if (++n % 12 === 0) log('Still waiting for Docker Desktop…');
  }
  return false;
}

function compose(ip, build, restart) {
  const env = { ...process.env, CLOVEAR_HOST_IP: ip, COMPOSE_BAKE: 'false' };
  const a = ['compose', 'up', '-d', ...(build ? ['--build'] : []), ...(restart ? ['--force-recreate'] : [])];
  log(`docker ${a.join(' ')}${build ? ' (first build takes 10-20 min; later ones are cached)' : ''}`);
  const r = spawnSync('docker', a, { cwd: ROOT, env, stdio: 'inherit' });
  if (r.status !== 0) {
    if (!dockerReady()) throw new DockerDown('Docker engine stopped responding');
    throw new Error(`docker compose failed (exit ${r.status})`);
  }
}

function health(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = https.get({ host: '127.0.0.1', port: PORT, path: '/api/health', rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitHealthy(maxS = 180) {
  const end = Date.now() + maxS * 1000;
  while (Date.now() < end) {
    if (await health()) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

// ---------------------------------------------------------------- run

async function start(ip, build) {
  if (!(await waitForDocker())) throw new DockerDown('Docker is not running');
  const changed = writeEnvIp(ip);
  if (changed) log(`.env: CLOVEAR_HOST_IP=${ip}`);
  // A new certificate is only made when the container starts: restart it after retiring the old one.
  const newCert = !certCovers(ip);
  if (newCert) retireCert();
  compose(ip, build, newCert);
  log('Waiting for the server…');
  if (!(await waitHealthy())) {
    log('Server did not answer within 3 minutes. Check: docker compose logs --tail 50');
    return false;
  }
  console.log(`
  SpatialIQ is running
    PC portal   https://localhost:${PORT}
    Phone (AR)  https://${ip}:${PORT}/ar      (same Wi-Fi; accept the certificate once if asked)
    Live data   https://${ip}:${PORT}/ar?map=<map id>&collect=1
`);
  return true;
}

/** Start, and if Docker goes down on the way, wait for it and try again (up to `tries` times). */
async function startWithRetry(ip, build, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await start(ip, build);
    } catch (e) {
      if (!(e instanceof DockerDown) || i >= tries) throw e;
      log(`${e.message}. Will retry once Docker is back (attempt ${i + 1} of ${tries}).`);
    }
  }
}

async function main() {
  const pick = () => (FIXED_IP ? { name: 'from --ip', ip: FIXED_IP } : detectIp());
  let cur = pick();
  if (!cur) {
    console.error('No LAN address found. Connect to Wi-Fi or Ethernet (or pass --ip <address>).');
    process.exit(1);
  }
  log(`Network: ${cur.ip} (${cur.name})`);
  let served = (await startWithRetry(cur.ip, BUILD)) ? cur.ip : null;
  if (ONCE || FIXED_IP) {
    if (!served) process.exitCode = 1;
    return;
  }

  log(`Watching for network changes every ${INTERVAL_S} s. Ctrl+C stops watching; the server keeps running.`);
  let busy = false;
  let pending = null; // a new address must be seen twice in a row (Wi-Fi handovers flap for a few seconds)
  setInterval(async () => {
    if (busy) return;
    const next = detectIp();
    if (!next) return;
    const needs = next.ip !== served; // also true after a failed start: keep retrying until it works
    if (!needs) {
      pending = null;
      return;
    }
    if (served && next.ip !== pending?.ip) {
      pending = next;
      return;
    }
    busy = true;
    try {
      log(served ? `Network changed: ${served} -> ${next.ip} (${next.name}). Restarting for the new address…` : `Starting for ${next.ip} (${next.name})…`);
      cur = next;
      served = null;
      if (await start(cur.ip, false)) served = cur.ip; // same code, new address: no rebuild needed
    } catch (e) {
      log(`Restart failed: ${e.message}. Retrying on the next check.`);
    } finally {
      pending = null;
      busy = false;
    }
  }, INTERVAL_S * 1000);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
