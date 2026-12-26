// Customer photos: encrypted files, keys in memory only. Never stored in MongoDB.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = path.resolve('kiosk_store');
const IDLE = 120, BEAT = 15, MAX = 3600; // seconds
const sessions = new Map(), reasons = new Map();
const wipe = p => fs.rmSync(p, { recursive: true, force: true });
const file = id => path.join(DIR, id, 'photo');

export class Ended extends Error {
  constructor(reason) { super('Session ended'); this.reason = reason; }
}

// os.uptime() is unaffected by someone changing the clock.
function expired(s, now = os.uptime()) {
  if (now - s.started >= MAX) return 'max_retention';
  if (now - s.active >= IDLE) return 'inactivity';
  if (now - s.beat >= BEAT) return 'interrupted';
}

export function end(id, reason) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  s.key.fill(0);
  if (reasons.size > 100) reasons.clear();
  reasons.set(id, reason);
  try { wipe(path.join(DIR, id)); } catch (e) { console.error('Delete will be retried', e.code); }
}
export const endAll = reason => [...sessions.keys()].forEach(id => end(id, reason));

function live(id) {
  const s = sessions.get(id);
  const why = s && expired(s);
  if (why) end(id, why);
  if (!s || why) throw new Ended(reasons.get(id));
  return s;
}

export function start() {
  endAll('replaced');
  const id = crypto.randomBytes(16).toString('hex'), now = os.uptime();
  fs.mkdirSync(path.join(DIR, id), { mode: 0o700 });
  sessions.set(id, { started: now, active: now, beat: now, key: crypto.randomBytes(32) });
  return id;
}

export function ping(id, active) {
  const s = live(id);
  s.beat = os.uptime();
  if (active) s.active = s.beat; // never moves the 60-minute deadline
}

export function save(id, data, type) {
  const s = live(id), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', s.key, iv).setAAD(Buffer.from(id));
  const body = Buffer.concat([c.update(data), c.final()]);
  fs.writeFileSync(file(id), Buffer.concat([iv, c.getAuthTag(), body]), { mode: 0o600 });
  s.type = type;
}

export function load(id) {
  const s = live(id);
  if (!s.type) return null;
  const f = fs.readFileSync(file(id));
  const d = crypto.createDecipheriv('aes-256-gcm', s.key, f.subarray(0, 12))
    .setAAD(Buffer.from(id)).setAuthTag(f.subarray(12, 28));
  return { type: s.type, data: Buffer.concat([d.update(f.subarray(28)), d.final()]) };
}

export function init() {
  wipe(DIR); // crash recovery
  fs.mkdirSync(DIR, { mode: 0o700 });
  setInterval(() => {
    try {
      for (const [id, s] of sessions) { const why = expired(s); if (why) end(id, why); }
      for (const name of fs.readdirSync(DIR)) if (!sessions.has(name)) wipe(path.join(DIR, name));
    } catch (e) { console.error('Cleanup failed', e.code); }
  }, 1000);
}
