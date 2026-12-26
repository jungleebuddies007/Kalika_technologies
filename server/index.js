import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import mongoose from 'mongoose';
import * as sessions from './sessions.js';

const { MONGO_URL = 'mongodb://127.0.0.1:27017/kiosk', ADMIN_PASSWORD, HOST = '127.0.0.1', PORT = 8000 } = process.env;
const Item = mongoose.model('Item', new mongoose.Schema({
  sku: { type: String, unique: true }, name: String, price: Number, stock: Number,
  image: Buffer, type: String,
}));
const Admin = mongoose.model('Admin', new mongoose.Schema({ salt: Buffer, hash: Buffer }));
const scrypt = (password, salt) => crypto.scryptSync(password, salt, 32);
const tokens = new Map();
let failures = 0, lockedUntil = 0;

const imageType = b => {
  if (!Buffer.isBuffer(b)) return;
  if (b.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
};
const raw = express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '10mb' });
const app = express();

app.use('/api', (req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  // Blocks other websites from sending changes on a visitor's behalf.
  if (req.method !== 'GET' && req.get('X-Kiosk') !== '1') return res.sendStatus(403);
  next();
});
app.use(express.json({ limit: '1kb' }));

const sid = req => req.get('X-Session');
app.post('/api/session', (req, res) => {
  if (req.body?.consent !== true) return res.sendStatus(400);
  res.json({ sid: sessions.start() });
});
app.post('/api/session/ping', (req, res) => {
  sessions.ping(sid(req), req.query.active === '1');
  res.sendStatus(204);
});
app.put('/api/session/photo', raw, (req, res) => {
  const type = imageType(req.body);
  if (!type) return res.status(400).json({ error: 'Choose a JPG, PNG or WEBP photo' });
  sessions.save(sid(req), req.body, type);
  res.sendStatus(204);
});
app.get('/api/session/photo', (req, res) => {
  const photo = sessions.load(sid(req));
  if (!photo) return res.sendStatus(404);
  res.type(photo.type).send(photo.data);
});
app.delete('/api/session', (req, res) => {
  sessions.end(sid(req), req.query.reason === 'finish_exit' ? 'finish_exit' : 'end_button');
  res.sendStatus(204);
});

app.get('/api/items', async (req, res) => res.json(await Item.find().select('-image').sort('name')));
app.get('/api/items/:id/image', async (req, res) => {
  const item = await Item.findById(req.params.id);
  if (!item) return res.sendStatus(404);
  res.type(item.type).send(item.image);
});

app.post('/api/admin/login', async (req, res) => {
  if (Date.now() < lockedUntil) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });
  const admin = await Admin.findOne();
  const ok = crypto.timingSafeEqual(scrypt(String(req.body?.password ?? ''), admin.salt), admin.hash);
  if (!ok) {
    if (++failures >= 5) { failures = 0; lockedUntil = Date.now() + 60_000; }
    return res.status(401).json({ error: 'Wrong password' });
  }
  failures = 0;
  const token = crypto.randomBytes(32).toString('hex');
  tokens.set(token, Date.now() + 1_800_000);
  res.cookie('admin', token, { httpOnly: true, sameSite: 'strict', path: '/api', maxAge: 1_800_000 }).sendStatus(204);
});

app.use('/api/admin', (req, res, next) => {
  req.token = /(?:^|; )admin=([a-f0-9]{64})/.exec(req.get('Cookie') ?? '')?.[1];
  if (!(tokens.get(req.token) > Date.now())) return res.status(401).json({ error: 'Please log in' });
  next();
});
app.get('/api/admin/me', (req, res) => res.sendStatus(204));
app.post('/api/admin/logout', (req, res) => { tokens.delete(req.token); res.sendStatus(204); });
app.post('/api/admin/end-sessions', (req, res) => { sessions.endAll('admin'); res.sendStatus(204); });
app.put('/api/admin/items', raw, async (req, res) => {
  const q = req.query;
  const sku = String(q.sku ?? '').trim(), name = String(q.name ?? '').trim();
  const price = q.price ? Number(q.price) : NaN, stock = q.stock ? Number(q.stock) : NaN;
  const type = imageType(req.body);
  if (!(sku && name && type && price >= 0 && Number.isFinite(price) && Number.isInteger(stock) && stock >= 0))
    return res.status(400).json({ error: 'Each item needs a photo, price and whole-number stock' });
  await Item.updateOne({ sku }, { name, price, stock, type, image: req.body }, { upsert: true });
  res.sendStatus(204);
});
app.delete('/api/admin/items/:id', async (req, res) => {
  await Item.findByIdAndDelete(req.params.id);
  res.sendStatus(204);
});

const dist = path.resolve('client/dist');
app.use(express.static(dist));
app.get('/admin', (req, res) => res.sendFile(path.join(dist, 'index.html')));
app.use((err, req, res, next) => {
  if (err instanceof sessions.Ended) return res.status(410).json({ ended: err.reason });
  const status = err.status ?? (err.name === 'CastError' ? 400 : 500);
  if (status === 500) console.error(err.message);
  res.status(status).json({ error: status === 413 ? 'Photo must be under 10 MB' : 'Request failed' });
});

await mongoose.connect(MONGO_URL);
if (!(await Admin.exists({}))) {
  if (!(ADMIN_PASSWORD?.length >= 8)) throw new Error('Set ADMIN_PASSWORD (8+ characters) for the first run');
  const salt = crypto.randomBytes(16);
  await Admin.create({ salt, hash: scrypt(ADMIN_PASSWORD, salt) });
}
app.listen(PORT, HOST, error => {
  if (error) throw error; // a second copy must not wipe the first one's sessions
  sessions.init();
  console.log(`Open http://localhost:${PORT}`);
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => { sessions.endAll('shutdown'); process.exit(0); });
