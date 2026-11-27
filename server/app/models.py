"""Database tables.

Coordinates are stored in the map frame: metres, right-handed, +Y up.
POIs and QR anchors belong to the map (not a version), so they survive
reprocessing and rescans that keep the same frame.
"""

import secrets
from datetime import datetime, timezone
from typing import Optional

from sqlmodel import Field, SQLModel


def new_id() -> str:
    return secrets.token_urlsafe(8).replace("-", "a").replace("_", "b")


def now() -> datetime:
    return datetime.now(timezone.utc)


class Map(SQLModel, table=True):
    id: str = Field(default_factory=new_id, primary_key=True)
    name: str
    venue: Optional[str] = None
    # mesh | pointcloud | e57 | capture | video360
    source_type: str
    # uploaded | processing | ready | failed
    status: str = "uploaded"
    active_version: int = 0
    # auto | y | z | z_swap  (z_swap = MultiSet PCD convention: swap Y and Z)
    up_axis: str = "auto"
    unit_scale: float = 1.0
    # Placement applied after axis/scale: {"tx","ty","tz"} metres; "yaw", "pitch", "roll" degrees
    # (R = Ry(yaw) Rx(pitch) Rz(roll), see pipeline.geometry.placement_matrix).
    placement_json: str = '{"tx": 0, "ty": 0, "tz": 0, "yaw": 0, "pitch": 0, "roll": 0}'
    # Floor brush strokes added to the navmesh input (map frame):
    # [{"mode": "floor" | "block", "y": m, "radius": m, "points": [[x, z], ...]}]
    nav_edits_json: str = "[]"
    # Model edits applied after placement (map frame): chop boxes, eraser strokes, floater cleanup.
    # See pipeline.geometry.mesh_edit_mask. The source upload is never changed.
    mesh_edits_json: str = "[]"
    # Geometry compression of the display meshes: auto (uploads as uploaded, generated meshes Draco)
    # | draco (smallest) | meshopt (fastest to decode) | none
    mesh_compression: str = "auto"
    multiset_map_code: Optional[str] = None
    # SHA-256 of the first upload: an identical upload soon after returns this map instead of a copy.
    source_sha256: Optional[str] = Field(default=None, index=True)
    error: Optional[str] = None
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)


class MapVersion(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    map_id: str = Field(index=True, foreign_key="map.id")
    version: int
    source_file: str
    status: str = "uploaded"
    stats_json: str = "{}"
    created_at: datetime = Field(default_factory=now)


class Poi(SQLModel, table=True):
    id: str = Field(default_factory=new_id, primary_key=True)
    map_id: str = Field(index=True, foreign_key="map.id")
    name: str
    category: str = "room"  # room | object | exit | stairs | lift | other
    description: str = ""
    x: float
    y: float
    z: float
    floor: int = 0
    # Room features / equipment, e.g. ["projector", "capacity: 8", "asset: PRN-204"] (JSON list of strings)
    tags_json: str = "[]"
    created_by: str = "portal"  # portal | ar
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)


class Route(SQLModel, table=True):
    """A hand-checked walking route between two POIs. AR navigation to `to_poi` (or `from_poi` when
    two_way) follows it instead of the automatic navmesh path. points_json: [[x, y, z], ...] on the floor."""

    id: str = Field(default_factory=new_id, primary_key=True)
    map_id: str = Field(index=True, foreign_key="map.id")
    name: str = ""
    from_poi: str
    to_poi: str
    two_way: bool = True
    points_json: str = "[]"
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)


class Anchor(SQLModel, table=True):
    """A printed QR code fixed in the space at a known pose.

    Local frame of the code: +X to the right of the printed code, +Y up the
    code, +Z out of the surface towards the viewer. Origin = centre of the code.
    """

    id: str = Field(default_factory=new_id, primary_key=True)
    map_id: str = Field(index=True, foreign_key="map.id")
    label: str
    size_m: float = 0.20  # side length of the code, excluding the white quiet zone
    x: float
    y: float
    z: float
    qx: float = 0.0
    qy: float = 0.0
    qz: float = 0.0
    qw: float = 1.0
    created_at: datetime = Field(default_factory=now)


class Ad(SQLModel, table=True):
    """A marketing panel on a wall: an image, a video file or a YouTube video, with an optional link.

    Pose like a QR anchor: +X right, +Y up, +Z out of the wall towards the viewer; origin = panel centre.
    """

    id: str = Field(default_factory=new_id, primary_key=True)
    map_id: str = Field(index=True, foreign_key="map.id")
    title: str
    kind: str = "image"  # image | video | youtube
    # Uploaded image or video (file name under ADS_DIR/<map_id>/); YouTube ads have none.
    media_file: Optional[str] = None
    youtube_id: Optional[str] = None
    # Click-through ("Learn more") link and its button text.
    link_url: str = ""
    cta: str = "Learn more"
    width_m: float = 1.0
    height_m: float = 0.5625
    x: float
    y: float
    z: float
    qx: float = 0.0
    qy: float = 0.0
    qz: float = 0.0
    qw: float = 1.0
    active: bool = True
    # Seen in AR (looked at for a moment, once per AR session) / link or video opened.
    views: int = 0
    clicks: int = 0
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)


class Job(SQLModel, table=True):
    id: str = Field(default_factory=new_id, primary_key=True)
    map_id: str = Field(index=True, foreign_key="map.id")
    version: int
    kind: str
    status: str = "queued"  # queued | running | done | failed
    progress: float = 0.0
    message: str = ""
    created_at: datetime = Field(default_factory=now)
    finished_at: Optional[datetime] = None
