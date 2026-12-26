import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

const NOTICE = 'Your privacy is important to us. Your photographs are used exclusively for your virtual trial experience. They are temporarily processed during your session and automatically deleted when you finish. If your session remains active, all photographs and associated temporary data will be deleted within a maximum of 60 minutes.';
const api = (url, { headers, ...options } = {}) =>
  fetch('/api' + url, { cache: 'no-store', ...options, headers: { 'X-Kiosk': '1', ...headers } });
const json = data => ({ method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } });

function useItems() {
  const [items, setItems] = useState([]);
  const load = async () => { const res = await api('/items'); if (res.ok) setItems(await res.json()); };
  return [items, load];
}

function Clothes({ items, onDelete }) {
  if (!items.length) return <p>No clothes added yet.</p>;
  return <div className="rail">{items.map(i => (
    <figure key={i._id}>
      <img src={`/api/items/${i._id}/image`} alt={i.name} />
      <figcaption><b>{i.name}</b><br />₹{i.price}{i.stock ? '' : ', out of stock'}</figcaption>
      {onDelete && <button onClick={() => onDelete(i._id)}>Delete</button>}
    </figure>))}</div>;
}

function Camera({ onPhoto, onClose }) {
  const video = useRef(null);
  const [ready, setReady] = useState(false);
  const [count, setCount] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    let stream, closed = false;
    const stop = () => stream?.getTracks().forEach(t => t.stop());
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } } });
        if (closed) stop(); else video.current.srcObject = stream;
      } catch { setError('Camera not available. Allow camera access, or upload a photo instead.'); }
    })();
    return () => { closed = true; stop(); }; // the camera never stays on
  }, []);

  useEffect(() => {
    if (!count) return;
    const timer = setTimeout(() => {
      setCount(count - 1);
      if (count > 1) return;
      const v = video.current, canvas = document.createElement('canvas');
      canvas.width = v.videoWidth; canvas.height = v.videoHeight;
      canvas.getContext('2d').drawImage(v, 0, 0);
      canvas.toBlob(blob => blob && onPhoto(blob), 'image/jpeg', 0.9);
    }, 1000);
    return () => clearTimeout(timer);
  }, [count]);

  return <>
    <div className="mirror">
      {error ? <span>{error}</span> : <video ref={video} autoPlay playsInline muted onLoadedMetadata={() => setReady(true)} />}
      {count > 0 && <strong className="count">{count}</strong>}
    </div>
    <div>
      {!error && <button className="primary" disabled={!ready || count > 0} onClick={() => setCount(3)}>Capture photo</button>}
      <button onClick={onClose}>Close camera</button>
    </div>
  </>;
}

function Kiosk() {
  const [camera, setCamera] = useState(false);
  const [sid, setSid] = useState(null);
  const [photo, setPhoto] = useState(null);
  const [message, setMessage] = useState('');
  const [items, loadItems] = useItems();
  const current = useRef(null);

  const reset = (why = '') => {
    current.current = null;
    setCamera(false);
    setSid(null); setPhoto(null); setMessage(why && `Session ended: ${why}`);
  };
  useEffect(() => () => { if (photo) URL.revokeObjectURL(photo); }, [photo]);

  // Every session request goes through here so a dead session clears the screen.
  const call = async (id, url, options = {}) => {
    try {
      const res = await api(url, { ...options, headers: { ...options.headers, 'X-Session': id } });
      if (current.current !== id) return null;
      if (res.status === 410) { reset((await res.json()).ended); return null; }
      return res;
    } catch { reset('server unavailable'); return null; }
  };

  useEffect(() => {
    if (!sid) return;
    let last = 0;
    const beat = setInterval(() => call(sid, '/session/ping', { method: 'POST' }), 3000);
    const touch = () => {
      if (Date.now() - last < 2000) return;
      last = Date.now();
      call(sid, '/session/ping?active=1', { method: 'POST' });
    };
    const events = ['pointerdown', 'pointermove', 'keydown', 'scroll'];
    events.forEach(e => addEventListener(e, touch));
    return () => { clearInterval(beat); events.forEach(e => removeEventListener(e, touch)); };
  }, [sid]);

  const start = async () => {
    const res = await api('/session', json({ consent: true }));
    if (!res.ok) return setMessage('Could not start. Please try again.');
    current.current = (await res.json()).sid;
    setSid(current.current); setMessage(''); loadItems();
  };
  const send = async f => {
    setCamera(false);
    const sent = await call(sid, '/session/photo', { method: 'PUT', body: f, headers: { 'Content-Type': f.type } });
    if (!sent) return;
    if (!sent.ok) return setMessage((await sent.json()).error);
    const res = await call(sid, '/session/photo');
    if (!res?.ok) return;
    const blob = await res.blob();
    if (current.current === sid) { setPhoto(URL.createObjectURL(blob)); setMessage(''); }
  };
  const upload = e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) send(f);
  };
  const end = async reason => { await call(sid, `/session?reason=${reason}`, { method: 'DELETE' }); reset(reason); };

  if (!sid) return (
    <main className="welcome">
      <h1>Kalika Technologies</h1><h2>Virtual trial room</h2><p>{NOTICE}</p>
      <button className="primary" onClick={start}>Start Virtual Trial</button>
      <button onClick={() => reset()}>Cancel</button>
      <p role="status">{message}</p>
    </main>);
  return (
    <main>
      <header>
        <h1>Kalika Technologies</h1>
        <div>
          <button onClick={() => end('end_button')}>End Session</button>
          <button className="primary" onClick={() => end('finish_exit')}>Finish &amp; Exit</button>
        </div>
      </header>
      <section className="stage">
        {camera ? <Camera onPhoto={send} onClose={() => setCamera(false)} /> : <>
          <div className="mirror">{photo ? <img src={photo} alt="Your photo" /> : <span>Take or upload your photo</span>}</div>
          <div>
            <button className="primary" onClick={() => setCamera(true)}>Take a photo</button>
            <label className="file">Upload a photo<input type="file" accept="image/jpeg,image/png,image/webp" onChange={upload} /></label>
          </div>
        </>}
        <p role="status">{message}</p>
      </section>
      <h2>Collection</h2><Clothes items={items} />
    </main>);
}

function Admin() {
  const [inside, setInside] = useState(false);
  const [message, setMessage] = useState('');
  const [items, loadItems] = useItems();
  const enter = () => { setInside(true); setMessage(''); loadItems(); };
  useEffect(() => { api('/admin/me').then(r => r.ok && enter()); }, []);

  const call = async (url, options) => {
    const res = await api(url, options);
    if (res.status === 401) setInside(false);
    if (!res.ok) setMessage((await res.json().catch(() => ({}))).error ?? 'Request failed');
    return res.ok;
  };
  const login = async e => {
    e.preventDefault();
    const password = e.target.password.value;
    e.target.reset();
    if (await call('/admin/login', json({ password }))) enter();
  };
  const upload = async e => {
    e.preventDefault();
    const form = e.target, files = [...form.photos.files], one = files.length === 1;
    let done = 0;
    for (const f of files) {
      const stem = f.name.replace(/\.[^.]+$/, '');
      const query = new URLSearchParams({
        sku: (one && form.sku.value) || stem, name: (one && form.title_.value) || stem,
        price: form.price.value, stock: form.stock.value,
      });
      if (await call(`/admin/items?${query}`, { method: 'PUT', body: f, headers: { 'Content-Type': f.type } })) done++;
    }
    if (done === files.length) { form.reset(); setMessage(`Uploaded ${done}`); }
    loadItems();
  };

  if (!inside) return (
    <main className="welcome"><h1>Kalika Technologies</h1><h2>Admin</h2>
      <form onSubmit={login}><input name="password" type="password" placeholder="Password" required />
        <button className="primary">Log in</button></form>
      <p role="status">{message}</p></main>);
  return (
    <main><h1>Kalika Technologies</h1><h2>Admin</h2>
      <button onClick={async () => { await call('/admin/logout', { method: 'POST' }); setInside(false); }}>Log out</button>
      <button onClick={async () => { if (await call('/admin/end-sessions', { method: 'POST' })) setMessage('Customer session ended'); }}>End customer session</button>
      <h2>Upload clothes</h2>
      <form onSubmit={upload}>
        <input name="photos" type="file" accept="image/jpeg,image/png,image/webp" multiple required />
        <input name="sku" placeholder="SKU (one photo only)" />
        <input name="title_" placeholder="Name (one photo only)" />
        <input name="price" type="number" min="0" step="0.01" placeholder="Price" required />
        <input name="stock" type="number" min="0" placeholder="Stock" required />
        <button className="primary">Upload</button>
      </form>
      <p role="status">{message}</p>
      <Clothes items={items} onDelete={async id => { await call(`/admin/items/${id}`, { method: 'DELETE' }); loadItems(); }} />
    </main>);
}

createRoot(document.getElementById('root')).render(location.pathname === '/admin' ? <Admin /> : <Kiosk />);
