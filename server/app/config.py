import os
from pathlib import Path


def _env_path(name: str, default: Path) -> Path:
    return Path(os.environ.get(name, str(default))).resolve()


ROOT = Path(__file__).resolve().parents[2]

DATA_DIR = _env_path("CLOVEAR_DATA_DIR", ROOT / "data")
MAPS_DIR = DATA_DIR / "maps"
# Uploaded ad media (images and videos), per map.
ADS_DIR = DATA_DIR / "ads"
# Scratch space for processing (zip extraction etc.); keep it off slow network/host mounts.
WORK_ROOT = _env_path("CLOVEAR_WORK_DIR", Path(os.environ.get("TMPDIR", "/tmp")) / "spatialiq-work")
DB_URL = os.environ.get("CLOVEAR_DB_URL", f"sqlite:///{DATA_DIR / 'clovear.db'}")

# Built web client (portal + AR) served from the same origin in production.
WEB_DIST = _env_path("CLOVEAR_WEB_DIST", ROOT / "web" / "dist")

# Node navmesh builder.
NAVMESH_TOOL = _env_path("CLOVEAR_NAVMESH_TOOL", ROOT / "tools" / "navmesh" / "build-navmesh.mjs")
NODE_BIN = os.environ.get("CLOVEAR_NODE_BIN", "node")
GLTF_TOOL = _env_path("CLOVEAR_GLTF_TOOL", ROOT / "tools" / "gltf" / "gltf.mjs")

# Base URL printed into QR codes, e.g. https://192.168.1.20:8443
PUBLIC_URL = os.environ.get("CLOVEAR_PUBLIC_URL", "https://localhost:8443").rstrip("/")

# Optional MultiSet localization provider.
MULTISET_CLIENT_ID = os.environ.get("MULTISET_CLIENT_ID", "")
MULTISET_CLIENT_SECRET = os.environ.get("MULTISET_CLIENT_SECRET", "")
MULTISET_API = os.environ.get("MULTISET_API", "https://api.multiset.ai/v1")

for d in (DATA_DIR, MAPS_DIR, ADS_DIR):
    d.mkdir(parents=True, exist_ok=True)
