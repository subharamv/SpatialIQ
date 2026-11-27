"""Detected objects (objects.json): moving them with the map keeps boxes around the moved object."""

import json

import numpy as np


def test_transform_objects_moves_and_refits_boxes(tmp_path):
    from app.pipeline import objects

    p = tmp_path / objects.OBJECTS_FILE
    objects.write_objects(p, [{"id": "obj0", "class": "refrigerator", "label": "refrigerator", "confidence": 0.8, "views": 5,
                               "boxy": True, "center": [1.0, 0.9, 2.0], "size": [0.6, 1.8, 0.7],
                               "min": [0.7, 0.0, 1.65], "max": [1.3, 1.8, 2.35]}])
    m = np.eye(4)
    m[:3, :3] = [[0, 0, 1], [0, 1, 0], [-1, 0, 0]]  # 90° about +Y
    m[:3, 3] = [10, 0.5, 0]
    objects.transform_objects(p, m)
    o = json.loads(p.read_text())["objects"][0]
    assert np.allclose(o["center"], [12.0, 1.4, -1.0])
    assert np.allclose(o["min"], [11.65, 0.5, -1.3]) and np.allclose(o["max"], [12.35, 2.3, -0.7])
    assert np.allclose(o["size"], [0.7, 1.8, 0.6])
    assert json.loads(p.read_text())["detector"] == objects.DETECTOR


def test_transform_objects_without_file_is_a_no_op(tmp_path):
    from app.pipeline import objects

    objects.transform_objects(tmp_path / "missing.json", np.eye(4))


def test_far_fragments_are_dropped_but_the_scan_is_kept():
    """Point clouds: a few points floating metres away (reflections) are removed before meshing."""
    import open3d as o3d

    from app.pipeline.sources import _drop_far_fragments

    rng = np.random.default_rng(0)
    room = rng.uniform([0, 0, 0], [4, 2.5, 6], (20000, 3))
    room[:, 1] = np.where(rng.random(20000) < 0.5, 0.0, room[:, 1])  # a floor and some volume
    stray = rng.normal([2, -6, -9], 0.1, (60, 3))  # 0.3 % of the points, far below and behind
    pcd = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(np.vstack([room, stray])))
    kept = np.asarray(_drop_far_fragments(pcd).points)
    assert len(kept) == len(room)
    assert kept[:, 1].min() >= 0.0


def test_far_cluster_with_a_few_percent_is_dropped_near_piece_is_kept():
    import open3d as o3d

    from app.pipeline.sources import _drop_far_fragments

    rng = np.random.default_rng(1)
    room = rng.uniform([0, 0, 0], [4, 2.5, 6], (20000, 3))
    far = rng.normal([2, -5.5, -12], 0.3, (400, 3))  # 2 % of the points, 5 m below and 12 m away
    near = rng.uniform([4.4, 0, 2], [4.7, 2.5, 2.4], (200, 3))  # separate, but 40 cm beyond the wall
    pcd = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(np.vstack([room, far, near])))
    kept = np.asarray(_drop_far_fragments(pcd).points)
    assert len(kept) == len(room) + len(near)
    assert kept[:, 1].min() >= 0.0
