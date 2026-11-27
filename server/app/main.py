import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import config, jobs, splats
from .api import router
from .db import init_db
from .events import hub


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    hub.bind_loop(asyncio.get_running_loop())
    jobs.start_worker()
    splats.start_worker()
    yield


app = FastAPI(title="SpatialIQ", version="0.1.0", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
# gzip API JSON, the web bundle and meshes (Meshopt is designed to be served with gzip/brotli).
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=5)
app.include_router(router)
app.include_router(splats.router)

# Serve the built web client (portal at /, AR app at /ar) from the same origin.
if (config.WEB_DIST / "index.html").exists():
    app.mount("/assets", StaticFiles(directory=config.WEB_DIST / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        file = (config.WEB_DIST / path).resolve()
        if path and file.is_file() and str(file).startswith(str(config.WEB_DIST)):
            return FileResponse(file)
        return FileResponse(config.WEB_DIST / "index.html")
