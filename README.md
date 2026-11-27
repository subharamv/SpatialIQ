# SpatialIQ

Scan a space, process it for navigation, tag rooms and objects on a PC or live in AR, and navigate with AR. Printed QR anchors give an exact position fix where camera-only localization struggles (low light, crowds).

```
 1. Capture            2. Process                 3. Tag                         4. Navigate
 ──────────            ──────────                 ──────                         ──────────
 Upload: GLB/OBJ/PLY   mesh.glb (+Y up, metres)   PC portal: click the mesh      Phone AR: QR or VPS fix,
   E57, PCD, XYZ  ───► floor levels          ───► to add POIs and QR anchors ──► route ribbon to any POI,
 Phone scan (depth)    floor plans (PNG)          Phone AR: tap a surface to     arrival, live position
 360° video (exp.)     navmesh (Recast)           place POIs where you stand     shown on the PC portal
```

## Run it

Requires Docker Desktop.

```powershell
# LAN IP of this PC so phones can reach it and QR codes point here
$env:CLOVEAR_HOST_IP = "192.168.1.20"
docker compose up -d --build
```

- PC portal: `https://localhost:8443`
- Phone: `https://192.168.1.20:8443/ar` (accept the self-signed certificate once). WebXR and camera access need HTTPS.
- Data (database, uploads, processed maps, certificate) lives in `./data`.

If you change `CLOVEAR_HOST_IP` after the first start, delete `data/certs` so the certificate is recreated with the new address.

### Optional: MultiSet as a VPS provider

While the SpatialIQ VPS engine is built, MultiSet can localize phones without QR codes:

```powershell
$env:MULTISET_CLIENT_ID = "..."; $env:MULTISET_CLIENT_SECRET = "..."
docker compose up -d
```

Upload MultiSet's `Mesh.glb` or `TexturedMesh.glb` as the map (up axis **Y**, scale **1**, so the frame is unchanged) and enter the MultiSet map code. The **VPS** button in AR then works and poses land in the same frame as your POIs. Verify alignment with the **Mesh: wireframe** overlay. If the overlay is rotated 180°, open the AR page with `&msfix=none` (the camera-axis convention of MultiSet's right-handed output is not documented).

## Workflow

### 1. Capture or upload

| Source | How | Notes |
| --- | --- | --- |
| iPhone/iPad LiDAR | Scan with Polycam, Scaniverse, 3D Scanner App or the MultiSet app; export GLB or OBJ (zip with MTL and textures) | Upload in the portal |
| MultiSet map | Download `TexturedMesh.glb` / `Mesh.glb` from the MultiSet portal | Keep up axis Y |
| Terrestrial / SLAM scanner | E57 from NavVis, Leica, Faro, Matterport | Z-up handled automatically; one scan per station is oriented correctly |
| Point cloud | PCD, PLY (points), XYZ, PTS | MultiSet `map.pcd` uses the "swap Y/Z" axis option |
| Android phone scan | Portal → "Scan with a phone", or `/ar?mode=scan` | Chrome + ARCore Depth; RGB + depth + pose fused with TSDF |
| 360° video | Equirectangular MP4 | Experimental: needs COLMAP (`WITH_COLMAP=true`) and a CUDA build for the dense step |

### 2. Processing (automatic)

Each upload becomes a map version: canonical `mesh.glb` (metres, right-handed, +Y up), detected floor levels, a floor plan per level, and a Recast navmesh (agent radius 0.25 m, height 1.8 m, step 0.3 m, slope 45°). Uploading a GLB that is already Y-up keeps the file byte for byte, so its coordinate frame is preserved.

### 3. Tag POIs

- **PC portal:** choose **+ POI**, click the mesh, name it. **Cut** hides ceilings so you can work inside rooms. **Walkable area** shows the navmesh; **Route preview** checks a path between two POIs.
- **Live AR (Android):** localize, tap **+ POI**, aim the ring at the spot, name it, **Place here**. The POI appears instantly on the PC and on other phones (WebSocket sync).

### 4. QR anchors (exact position in low light or crowds)

1. In the portal choose **+ QR code** and click the wall where it will hang (its centre). Set the printed size (default 20 cm).
2. **Print PDF** at 100 % scale; check the code measures exactly the stated size.
3. Mount it flat, upright (text below the code), centred on the chosen spot.
4. Scanning it with any phone camera opens the AR app on that map. Inside AR, pointing at it localizes to the centimetre: corners → homography → pose, three consistent readings averaged, then levelled to gravity.

Place codes at entrances, lift lobbies, stair cores, and any dark, glassy or crowded area where VPS is weak (guide section 14.5).

### 5. Navigate

In AR, pick a destination: a ribbon with chevrons follows the navmesh route, recalculated every 0.5 s or 0.5 m, with arrival at 1.5 m. Your live position appears on the PC portal. iPhones (no WebXR) get the floor plan with "you are here" at the scanned QR code and a 2D route.

## Development

```powershell
# API + processing in Docker
docker compose up -d --build
# Web client with hot reload (proxies /api to https://localhost:8443)
cd web; npm install; npm run dev        # https://<pc-ip>:5173
```

Tests:

```powershell
cd web; npm test                                                      # QR pose maths
docker compose run --rm --entrypoint pytest clovear -q tests           # processing pipeline + API
```

## Layout

```
server/app/          FastAPI API, SQLite models, job worker, WebSocket hub
server/app/pipeline/ mesh / point cloud / E57 / phone capture / 360 video -> mesh, floors, floor plans, navmesh
server/app/localization/multiset.py   optional MultiSet VPS provider
tools/navmesh/       Node + recast-navigation navmesh builder
web/src/pages/       MapsPage (upload), MapEditor (PC tagging), ArPage (AR navigate / place / scan)
web/src/ar/          ArEngine (WebXR), QR pose (planar PnP), camera reader
```

## Conventions

- Map frame: metres, right-handed, +Y up (glTF, three.js, WebXR). POIs and anchors are stored in it and survive new map versions, so a rescan must be in the same frame.
- QR anchor frame: +X right, +Y up the printed code, +Z out of the wall; origin at the code centre; `size_m` excludes the white border.
- Every map-to-AR transform is levelled (yaw + translation only), because both frames are gravity-aligned.

## Known limits

- Live AR runs on Android Chrome (WebXR). iPhone gets the floor-plan view; native iOS AR needs the Unity/Swift client (guide section 8).
- The SpatialIQ VPS engine (guide section 6) is not included yet; use QR anchors or the MultiSet provider.
- 360° video processing is experimental and needs a GPU worker for dense reconstruction.
- No authentication yet: run it on a trusted network only.
