"""Display mesh compression: Draco and Meshopt encode, and every reader still gets the same geometry."""

import shutil

import numpy as np
import pytest
import trimesh

from app import config
from app.pipeline import geometry

pytestmark = pytest.mark.skipif(not config.GLTF_TOOL.exists() or shutil.which(config.NODE_BIN) is None,
                                reason="tools/gltf is not installed")


def _room(path):
    parts = [trimesh.creation.box(extents=(6, 0.1, 4)), trimesh.creation.box(extents=(0.1, 2.6, 4))]
    parts[1].apply_translation((3, 1.3, 0))
    trimesh.util.concatenate(parts).export(path)


@pytest.mark.parametrize("mode", ["draco", "meshopt", "none"])
def test_compress_round_trip(tmp_path, mode):
    p = tmp_path / "mesh.glb"
    _room(p)
    ref = geometry.load_trimesh(p)
    info = geometry.compress_glb(p, mode)
    assert geometry.glb_compression(p) == mode
    assert info["mode"] == mode
    m = geometry.load_trimesh(p)  # Meshopt goes through the Node decoder, Draco through DracoPy
    assert len(m.faces) == len(ref.faces)
    np.testing.assert_allclose(m.bounds, ref.bounds, atol=2e-3)  # 14-bit quantisation over 6 m: < 1 mm
    with geometry.plain_glb(p) as plain:
        assert geometry.glb_compression(plain) in ("none", "draco")


def test_compress_is_a_no_op_when_already_in_that_mode(tmp_path):
    p = tmp_path / "mesh.glb"
    _room(p)
    geometry.compress_glb(p, "meshopt")
    data = p.read_bytes()
    assert geometry.compress_glb(p, "meshopt")["unchanged"] is True
    assert p.read_bytes() == data
