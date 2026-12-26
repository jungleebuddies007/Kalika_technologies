import asyncio, base64, hashlib, hmac, json, os, secrets, sqlite3, time
from contextlib import asynccontextmanager
from pathlib import Path
import httpx
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).parent
IMG = ROOT / "data/garments"
IMG.mkdir(parents=True, exist_ok=True)
db = sqlite3.connect(ROOT / "data/shop.db", check_same_thread=False)
db.executescript("""create table if not exists admin(id integer primary key, salt blob, hash blob, must_change int);
create table if not exists product(id integer primary key, data text, images text);""")
IDLE, MAX_AGE = 300, 3600
sessions, admins, fails = {}, {}, {}  # customer photos live only here, in RAM

def hashed(pw, salt):
    return hashlib.scrypt(pw.encode(), salt=salt, n=2**14, r=8, p=1)

def set_password(pw, must_change):
    salt = secrets.token_bytes(16)
    db.execute("insert or replace into admin values(1,?,?,?)", (salt, hashed(pw, salt), must_change))
    db.commit()

def check(pw):
    salt, h = db.execute("select salt,hash from admin").fetchone()
    return hmac.compare_digest(h, hashed(pw, salt))

if not db.execute("select 1 from admin").fetchone():
    if not os.environ.get("ADMIN_INITIAL_PASSWORD"):
        raise SystemExit("Set ADMIN_INITIAL_PASSWORD for the first run")
    set_password(os.environ["ADMIN_INITIAL_PASSWORD"], 1)

def expired(s):
    now = time.time()
    return now - s["seen"] > IDLE or (s["taken"] and now - s["taken"] > MAX_AGE)

async def sweep():
    while True:
        for k, s in list(sessions.items()):
            if expired(s):
                sessions.pop(k, None)
        await asyncio.sleep(10)

@asynccontextmanager
async def life(_):
    task = asyncio.create_task(sweep())
    yield
    task.cancel()
    sessions.clear()

app = FastAPI(lifespan=life, docs_url=None, redoc_url=None, openapi_url=None)
app.mount("/garments", StaticFiles(directory=IMG))

@app.middleware("http")
async def no_store(req, call_next):
    res = await call_next(req)
    res.headers["Cache-Control"] = "no-store"
    return res

@app.get("/")
async def home():
    return FileResponse(ROOT / "index.html")

@app.get("/admin")
async def admin_page():
    return FileResponse(ROOT / "admin.html")

# ---------- admin ----------
def signed_in(req: Request):
    if admins.get(req.cookies.get("admin"), 0) < time.time():
        raise HTTPException(401, "Please sign in")

def admin(_=Depends(signed_in)):
    if db.execute("select must_change from admin").fetchone()[0]:
        raise HTTPException(403, "Change the initial password first")

@app.post("/api/admin/login")
async def login(body: dict, req: Request, res: Response):
    ip = req.client.host
    recent = [t for t in fails.get(ip, []) if time.time() - t < 900]
    if len(recent) >= 5:
        raise HTTPException(429, "Too many attempts. Try again in 15 minutes")
    if body.get("username") != "admin" or not check(str(body.get("password", ""))):
        fails[ip] = recent + [time.time()]
        raise HTTPException(401, "Wrong username or password")
    token = secrets.token_urlsafe(32)
    admins[token] = time.time() + 1800
    res.set_cookie("admin", token, httponly=True, samesite="strict",
                   secure=os.environ.get("COOKIE_SECURE") == "1", max_age=1800)
    return {"must_change": bool(db.execute("select must_change from admin").fetchone()[0])}

@app.post("/api/admin/password")
async def password(body: dict, _=Depends(signed_in)):
    old, new = str(body.get("old", "")), str(body.get("new", ""))
    if not check(old) or len(new) < 12 or new == old:
        raise HTTPException(400, "Check the current password; the new one needs 12+ characters")
    set_password(new, 0)
    admins.clear()
    return {}

def catalogue():
    return [{**json.loads(d), "id": i, "images": json.loads(m)}
            for i, d, m in db.execute("select * from product order by id desc")]

@app.get("/api/products")
async def products():
    return [p for p in catalogue() if p.get("available")]

@app.get("/api/admin/products", dependencies=[Depends(admin)])
async def all_products():
    return catalogue()

@app.post("/api/admin/products", dependencies=[Depends(admin)])
async def save(data: str = Form(), id: int | None = Form(None), photos: list[UploadFile] = File([])):
    names = []
    for f in photos:
        b = await f.read(8_000_001)
        if len(b) > 8_000_000 or not b.startswith((b"\xff\xd8\xff", b"\x89PNG")):
            raise HTTPException(400, "Photos must be JPEG or PNG under 8 MB")
        name = secrets.token_hex(8) + (".jpg" if b[0] == 0xFF else ".png")
        (IMG / name).write_bytes(b)
        names.append(name)
    old = db.execute("select images from product where id=?", (id,)).fetchone()
    images = names or (json.loads(old[0]) if old else [])
    if not images:
        raise HTTPException(400, "Add at least one photo")
    db.execute("insert or replace into product values(?,?,?)", (id, data, json.dumps(images)))
    db.commit()
    return {}

@app.delete("/api/admin/products/{pid}", dependencies=[Depends(admin)])
async def delete(pid: int):
    row = db.execute("select images from product where id=?", (pid,)).fetchone()
    for name in json.loads(row[0]) if row else []:
        (IMG / name).unlink(missing_ok=True)
    db.execute("delete from product where id=?", (pid,))
    db.commit()
    return {}

# ---------- customer ----------
def session(req: Request):
    s = sessions.get(req.headers.get("x-session"))
    if not s or expired(s):
        raise HTTPException(404, "Session ended")
    s["seen"] = time.time()
    return s

@app.post("/api/session")
async def start():
    sid = secrets.token_urlsafe(32)
    sessions[sid] = dict(photo=None, result=None, own=None, taken=None, busy=False, seen=time.time())
    return {"id": sid}

@app.delete("/api/session")
async def end(req: Request):
    sessions.pop(req.headers.get("x-session"), None)
    return {}

@app.post("/api/session/ping")
async def ping(s=Depends(session)):
    return {}

async def jpeg(req: Request):
    # raw body, so multipart parsing never spools a customer image to disk
    b = bytearray()
    async for chunk in req.stream():
        b += chunk
        if len(b) > 8_000_000:
            raise HTTPException(413, "Image is too large")
    if not b.startswith(b"\xff\xd8\xff"):
        raise HTTPException(400, "Could not read that image")
    return "data:image/jpeg;base64," + base64.b64encode(b).decode()

@app.put("/api/session/photo")
async def photo(req: Request, s=Depends(session)):
    s.update(photo=await jpeg(req), result=None, taken=time.time())
    return {}

@app.put("/api/session/garment")
async def garment(req: Request, s=Depends(session)):
    s["own"] = await jpeg(req)
    return {}

@app.post("/api/session/reset")
async def reset(s=Depends(session)):
    s["result"] = None
    return {}

async def fashn(model, inputs):
    key = os.environ.get("FASHN_API_KEY")
    if not key:
        raise HTTPException(503, "Try-on is not set up yet. Please ask store staff.")
    try:
        async with httpx.AsyncClient(base_url="https://api.fashn.ai/v1", timeout=60,
                                     headers={"Authorization": f"Bearer {key}"}) as c:
            r = await c.post("/run", json={"model_name": model, "inputs": inputs})
            r.raise_for_status()
            job = r.json()["id"]
            for _ in range(90):
                await asyncio.sleep(2)
                r = await c.get(f"/status/{job}")
                r.raise_for_status()
                out = r.json()
                if out["status"] == "completed":
                    return out["output"][0]
                if out["status"] == "failed":
                    break
    except (httpx.HTTPError, KeyError, ValueError):
        raise HTTPException(502, "The try-on service is unavailable. Please try again.")
    raise HTTPException(422, "We couldn't render this garment accurately. Please try another design or photo.")

@app.post("/api/tryon")
async def tryon(body: dict, s=Depends(session)):
    if not s["photo"] or s["busy"]:
        raise HTTPException(409, "Add your photo first, or wait for the current preview")
    p = next((p for p in await products() if p["id"] == body.get("product_id")), None)
    if body.get("product_id") and not p or not p and not s["own"]:
        raise HTTPException(404, "That garment is not available")
    s["busy"] = True
    try:
        base = s["result"] if p and p["category"] == "Footwear" and s["result"] else s["photo"]
        if not p:  # customer upload: use the model that offers strict moderation
            out = await fashn("tryon-v1.6", dict(model_image=base, garment_image=s["own"],
                              moderation_level="conservative", return_base64=True))
        else:
            path = IMG / p["images"][0]
            kind = "png" if path.suffix == ".png" else "jpeg"
            prompt = "Keep the face, skin tone and body shape unchanged. Fully clothed, modest."
            if "saree" in p["category"].lower():
                # only allow-listed blouse choices reach the prompt
                style = body.get("blouse") if body.get("blouse") in ("simple", "embroidered", "maggam work", "mirror work", "high-neck", "boat-neck", "full-sleeve") else "simple"
                colour = body.get("colour") if body.get("colour") in ("matching", "red", "green", "gold", "navy blue", "maroon") else "matching"
                prompt += f" Drape as a saree with neat pleats and pallu, with a {colour} {style} blouse."
            out = await fashn("tryon-max", dict(model_image=base, prompt=prompt, return_base64=True,
                product_image=f"data:image/{kind};base64," + base64.b64encode(path.read_bytes()).decode()))
        if expired(s) or s not in sessions.values():
            raise HTTPException(404, "Session ended")
        s["result"] = out
        return {"image": out}
    finally:
        s["busy"] = False
