"""Single background worker thread for processing jobs.

Swap for Arq/Celery + Redis when several GPU workers are needed (guide 4.2).
"""

from __future__ import annotations

import json
import multiprocessing as mp
import queue
import threading
import traceback

from sqlmodel import select

from .db import session_scope
from .events import hub
from .models import Job, Map, MapVersion, now
from .pipeline import run

_queue: "queue.Queue[str]" = queue.Queue()
_started = False


def enqueue(job_id: str) -> None:
    _queue.put(job_id)


def start_worker() -> None:
    global _started
    if _started:
        return
    _started = True
    # Requeue jobs interrupted by a restart.
    with session_scope() as s:
        for job in s.exec(select(Job).where(Job.status.in_(["queued", "running"]))).all():
            job.status = "queued"
            s.add(job)
            _queue.put(job.id)
        s.commit()
    threading.Thread(target=_loop, name="clovear-worker", daemon=True).start()


def _loop() -> None:
    while True:
        job_id = _queue.get()
        try:
            _run(job_id)
        except Exception:  # never let the worker die
            traceback.print_exc()


def _update(job_id: str, **fields) -> Job:
    with session_scope() as s:
        job = s.get(Job, job_id)
        for k, v in fields.items():
            setattr(job, k, v)
        s.add(job)
        s.commit()
        s.refresh(job)
        hub.publish_threadsafe(job.map_id, "job", job.model_dump())
        return job


def _run(job_id: str) -> None:
    with session_scope() as s:
        job = s.get(Job, job_id)
        m = s.get(Map, job.map_id)
        mv = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.version == job.version)).one()
        args = dict(
            map_id=m.id,
            version=job.version,
            source_type=m.source_type,
            source_file=mv.source_file,
            up_axis=m.up_axis,
            scale=m.unit_scale,
            placement=json.loads(m.placement_json or "{}"),
            nav_edits=json.loads(m.nav_edits_json or "[]"),
            mesh_edits=json.loads(m.mesh_edits_json or "[]"),
            mesh_compression=m.mesh_compression or "auto",
        )
        kind = job.kind
        m.status = "processing"
        mv.status = "processing"
        s.add(m)
        s.add(mv)
        s.commit()

    _update(job_id, status="running", progress=0.0, message="Starting")

    # Run the heavy work in a child process: the API stays responsive (no shared
    # GIL), and if the job is killed (e.g. out of memory) only the job fails.
    ctx = mp.get_context("spawn")
    events = ctx.Queue()
    child = ctx.Process(target=_child_main, args=(args, events, kind), name=f"job-{job_id}", daemon=True)
    child.start()
    result: tuple | None = None
    last_progress = 0.0
    while result is None:
        try:
            msg = events.get(timeout=1.0)
        except queue.Empty:
            if not child.is_alive():
                break
            continue
        if msg[0] == "progress":
            _, p, text = msg
            # Throttle DB writes; always pass on text-only changes at the same progress.
            if p - last_progress >= 0.005 or p >= 1.0 or p == 0:
                last_progress = p
                _update(job_id, progress=round(p, 3), message=text)
        elif msg[0] == "done":
            result = ("ok", msg[1])
        elif msg[0] == "error":
            result = ("error", msg[1])
    child.join(timeout=10)

    if result is None:
        code = child.exitcode
        if code in (-9, 137):
            error = ("Processing was stopped because the server ran out of memory. "
                     "Give Docker more memory (Docker Desktop > Settings > Resources) or upload a smaller file.")
        else:
            error = f"Processing stopped unexpectedly (exit code {code})."
        _finish(job_id, args, ok=False, error=error)
    elif result[0] == "ok":
        _finish(job_id, args, ok=True, stats=result[1])
    else:
        _finish(job_id, args, ok=False, error=result[1])


def _child_main(args: dict, events, kind: str = "process") -> None:
    """Entry point of the processing child process."""
    try:
        stats = (run.rebuild_navmesh if kind == "navmesh" else run.process)(progress=lambda p, m: events.put(("progress", p, m)), **args)
        events.put(("done", stats))
    except Exception as exc:  # reported to the parent as a failed job
        traceback.print_exc()
        events.put(("error", str(exc) or exc.__class__.__name__))


def _finish(job_id: str, args: dict, ok: bool, stats: dict | None = None, error: str | None = None) -> None:
    with session_scope() as s:
        m = s.get(Map, args["map_id"])
        mv = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.version == args["version"])).one()
        if ok:
            mv.status = "ready"
            mv.stats_json = json.dumps(stats)
            m.status = "ready"
            m.active_version = args["version"]
            m.error = None
        else:
            mv.status = "failed"
            m.status = "ready" if m.active_version else "failed"
            m.error = error
        m.updated_at = now()
        s.add(m)
        s.add(mv)
        s.commit()
        s.refresh(m)
        hub.publish_threadsafe(m.id, "map", m.model_dump())
    _update(job_id, status="done" if ok else "failed", progress=1.0 if ok else 0.0,
            message="Ready" if ok else (error or "Failed"), finished_at=now())
