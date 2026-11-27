"""Per-map WebSocket fan-out so the portal and AR clients stay in sync."""

import asyncio
import json
from collections import defaultdict

from fastapi import WebSocket


class EventHub:
    def __init__(self) -> None:
        self._clients: dict[str, set[WebSocket]] = defaultdict(set)
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    async def connect(self, map_id: str, ws: WebSocket) -> None:
        await ws.accept()
        self._clients[map_id].add(ws)

    def disconnect(self, map_id: str, ws: WebSocket) -> None:
        self._clients[map_id].discard(ws)

    async def publish(self, map_id: str, event: str, data: dict) -> None:
        message = json.dumps({"event": event, "data": data}, default=str)
        dead = []
        for ws in list(self._clients[map_id]):
            try:
                await ws.send_text(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect(map_id, ws)

    def publish_threadsafe(self, map_id: str, event: str, data: dict) -> None:
        """Publish from a worker thread (processing jobs)."""
        if self._loop and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(self.publish(map_id, event, data), self._loop)


hub = EventHub()
