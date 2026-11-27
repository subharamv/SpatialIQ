# CloveAR / SpatialIQ: set up on a new PC

This sets the project up for development on another Windows PC. Feature overview and workflow: README.md.

## 1. Install

| Tool | Version | Used for |
| --- | --- | --- |
| Docker Desktop (WSL 2 backend) | 4.30+ | Server, processing, tests (everything Python runs in the container) |
| Node.js | 20 LTS | Web client development, web tests |
| Git (optional) | any | Version control (the project is not a Git repository yet) |
| VS Code (optional) | any | Editor |

Give Docker Desktop at least 8 GB of memory (Settings › Resources): large scans need it during processing.
Local Python is not needed.

## 2. Unpack

1. Unzip `CloveAR_app_*.zip` to a folder without spaces in its path, for example `C:\dev\CloveAR`.
2. Optional, to keep your existing maps, POIs, routes, ads and live snaps: unzip `CloveAR_data_*.zip` into the same folder. That creates `data\clovear.db`, `data\maps\…` and `data\ads\…`. Without it, the app starts empty.

## 3. Configure

```powershell
cd C:\dev\CloveAR
copy .env.example .env
ipconfig            # note this PC's Wi-Fi/LAN IPv4 address
notepad .env        # set CLOVEAR_HOST_IP to that address (and MultiSet keys if you use them)
```

The phone and the PC must be on the same network. Allow port 8443 through Windows Firewall when Docker asks (or: Windows Security › Firewall › Allow an app › Docker Desktop Backend, Private).

## 4. Build and run

**Easiest: one command that also survives network changes**

```powershell
npm run dev            # detect this PC's LAN IP -> .env, fix the certificate if needed, build + start, print links,
                       # then keep watching: a new Wi-Fi / IP restarts the server for the new address by itself
npm run dev:fast       # same without rebuilding the image (when only the network changed)
npm run dev -- --once  # start and exit instead of watching
npm run dev -- --ip 192.168.1.20   # use a fixed address
npm run logs           # server logs;  npm run stop  stops it
```

Ctrl+C stops the watching only; the server keeps running in Docker. After a network change, phones need the new
address the script prints, and accept the new certificate once.

**Manual alternative**

```powershell
$env:COMPOSE_BAKE = "false"     # avoids the "--allow=fs.read" bake error on some Docker versions
docker compose up -d --build    # first build takes 10-20 min (Open3D, USD, Node tools)
docker compose logs -f          # "Created self-signed certificate…" then "Uvicorn running on https://0.0.0.0:8443"
```

- PC portal: https://localhost:8443
- Phone (Android Chrome with Google Play Services for AR): `https://<CLOVEAR_HOST_IP>:8443/ar`. Accept the certificate warning once.

A self-signed HTTPS certificate is created in `data\certs` on first start; WebXR and the camera need HTTPS.
**If the PC's IP changes**, update `.env`, delete `data\certs`, and run `docker compose up -d` again. Otherwise phones get "This site can't be reached" or certificate errors.

Redeploy after code changes:

```powershell
$env:COMPOSE_BAKE = "false"; docker compose up -d --build
```

## 5. Web client with hot reload (optional)

```powershell
cd web
npm install
npm run dev          # https://<pc-ip>:5173, proxies /api to the Docker server on 8443
```

## 6. Tests

```powershell
cd web; npm test; cd ..                                     # web: routing, nav guide, scan coverage, geo/visual sync, quad maths
docker run --rm -v "${PWD}\server:/app/server" -w /app/server --entrypoint python clovear-clovear -m pytest -q tests
```

The server test command mounts the current source into the built image, so it tests your edits without a rebuild.
`docker compose run --rm --entrypoint pytest clovear -q tests` also works but tests the code baked into the image.

## 7. Object detection / auto-labelling (optional)

Live snaps captured in AR (`/ar?map=<id>&collect=1`) are reviewed at `/maps/<id>/review`.
OWLv2 auto-labelling runs in a separate experiment image (about 5 GB, CPU only):

```powershell
docker build -t clovear-exp -f tools/autolabel/Dockerfile.exp .
# label every snap of a map that has no boxes yet (the OWLv2 weights, about 600 MB, download on first run into data\_compare\hf)
docker run --rm -m 6g -e HF_HOME=/data/_compare/hf -v "${PWD}\data:/data" -v "${PWD}\server:/app/server" -v "${PWD}\tools:/app/tools" `
  -w /app/server --entrypoint python clovear-exp -u /app/tools/autolabel/owl_autolabel.py <map_id>
# score OWLv2 against the boxes people checked
docker run --rm -m 6g -e HF_HOME=/data/_compare/hf -v "${PWD}\data:/data" -v "${PWD}\server:/app/server" -v "${PWD}\tools:/app/tools" `
  -w /app/server --entrypoint python clovear-exp -u /app/tools/autolabel/owl_eval.py <map_id> 0.2
```

In Git Bash, prefix these with `MSYS_NO_PATHCONV=1` and use `C:/dev/CloveAR/...` paths instead of `${PWD}`.
`tools/models` holds YOLOv4-tiny (Darknet, public domain; see its LICENSE) for `server/app/pipeline/objects.py`.

## 8. Where things are

| Path | What |
| --- | --- |
| `server/app/` | FastAPI API (`api.py`), SQLite models, job worker, WebSocket hub, live snaps (`snaps.py`) |
| `server/app/pipeline/` | Upload / E57 / point cloud / phone capture → mesh, textures (`texture.py`), exports (GLB, USDZ, PCD), floors, navmesh |
| `server/app/localization/` | `visual.py` (feature VPS), `geometric.py` (depth ↔ mesh), `bench.py` (snap tests), `multiset.py` |
| `web/src/ar/` | `ArEngine.ts` (WebXR), `visualLocalizer.ts`, `geoLocalizer.ts`, nav guide, mascot, scan coverage/profile, QR |
| `web/src/pages/` | `MapsPage`, `MapEditor` (POIs, routes, QR, ads, live data, map), `ReviewPage`, `ArPage` |
| `tools/` | `navmesh` and `gltf` (Node), `models` (YOLO), `autolabel` (OWLv2 scripts + experiment Dockerfile) |
| `data/` | Database, uploaded and processed maps (`maps/<id>/v<n>/`), ad media, live snaps (`maps/<id>/snaps/`), certificate. Not in the app zip. |

## 9. Moving data later

Stop the server first (`docker compose down`), then copy the whole `data` folder, except `data\certs` (each PC makes its own) and `data\_compare` (experiment scratch and the model cache).

## Known issues

- `tests/test_scan_outputs.py::test_capture_writes_textured_deliverables` fails against an image built before the 4K texture change (`4096 == 2048`); it passes with the source-mounted test command above.
- Phones that do not grant depth in a navigate session fall back to visual + QR sync (no depth-based auto-locate). Live snaps then have no depth.
- No authentication: run on a trusted network only.
