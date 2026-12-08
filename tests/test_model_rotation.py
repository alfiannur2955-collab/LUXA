"""
Uji rotasi koreksi kemiringan/posisi model (`model.rotation_x_deg`, `model.rotation_y_deg`)
di layar Konfirmasi model: model yang tidur / terbalik lalu ditegakkan kembali harus
menghasilkan dimensi, muka tanah z=0, dan angka OTTV yang identik dengan model tegak asli.
"""

from __future__ import annotations

import math
import os
import sys

import numpy as np
import pytest

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
BACKEND_DIR = os.path.join(ROOT_DIR, "backend")
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from adapters import build_staging_inspection_payload  # noqa: E402
from config_schema import InspectRequest, ModelConfig, ProjectConfig  # noqa: E402
from ottv_engine import analyze_building_ottv  # noqa: E402


def _make_box_verts_and_groups():
    """Kotak 10 (X) x 20 (Y) x 14 (Z) m: dinding + kaca di sisi luar, atap di atas."""
    # Dinding luar (4 sisi, 0..14 m; spandrel bawah 0..3 m + atas 11..14 m) & kaca (3..11 m)
    wall_quads = []
    glass_quads = []
    roof_quads = [
        [(0, 0, 14), (10, 0, 14), (10, 20, 14), (0, 20, 14)],
    ]
    sides = [
        # Selatan (y=0, normal -Y)
        ((0, 0), (10, 0)),
        # Timur (x=10, normal +X)
        ((10, 0), (10, 20)),
        # Utara (y=20, normal +Y)
        ((10, 20), (0, 20)),
        # Barat (x=0, normal -X)
        ((0, 20), (0, 0)),
    ]
    for (x0, y0), (x1, y1) in sides:
        wall_quads.append([(x0, y0, 0), (x1, y1, 0), (x1, y1, 3), (x0, y0, 3)])
        glass_quads.append([(x0, y0, 3), (x1, y1, 3), (x1, y1, 11), (x0, y0, 11)])
        wall_quads.append([(x0, y0, 11), (x1, y1, 11), (x1, y1, 14), (x0, y0, 14)])
    return {"Wall_Exterior": wall_quads, "Glass_Vision": glass_quads, "Roof_Slab": roof_quads}


def _rot_mat(rx_deg: float, ry_deg: float) -> np.ndarray:
    ax = math.radians(rx_deg)
    ay = math.radians(ry_deg)
    cx, sx = math.cos(ax), math.sin(ax)
    cy, sy = math.cos(ay), math.sin(ay)
    rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]], dtype=float)
    ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], dtype=float)
    return ry @ rx


def _write_obj(path: str, rot_mat: np.ndarray | None = None) -> str:
    groups = _make_box_verts_and_groups()
    lines = ["# synthetic test tower"]
    v_idx = 1
    for gname, quads in groups.items():
        lines.append(f"g {gname}")
        for q in quads:
            pts = np.array(q, dtype=float)
            if rot_mat is not None:
                pts = pts @ rot_mat.T
            ids = []
            for p in pts:
                lines.append(f"v {p[0]:.6f} {p[1]:.6f} {p[2]:.6f}")
                ids.append(v_idx)
                v_idx += 1
            lines.append(f"f {ids[0]} {ids[1]} {ids[2]} {ids[3]}")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    return path


def test_config_schema_rotation_xy_defaults_and_propagation():
    cfg = ProjectConfig()
    assert cfg.model.rotation_x_deg == 0.0
    assert cfg.model.rotation_y_deg == 0.0

    cfg2 = ProjectConfig(model=ModelConfig(rotation_x_deg=90.0, rotation_y_deg=-45.0))
    params = cfg2.to_envelope_parameters()
    assert params.rotation_x_deg == 90.0
    assert params.rotation_y_deg == -45.0


@pytest.mark.parametrize(
    "label,pre_rx,pre_ry,fix_rx,fix_ry",
    [
        ("tidur_x", -90.0, 0.0, 90.0, 0.0),
        ("tidur_y", 0.0, -90.0, 0.0, 90.0),
        ("terbalik_180", 180.0, 0.0, 180.0, 0.0),
    ],
)
def test_rotasi_model_menegakkan_dimensi_dan_ottv_identik(tmp_path, label, pre_rx, pre_ry, fix_rx, fix_ry):
    upright_path = _write_obj(str(tmp_path / "upright.obj"))
    tilted_path = _write_obj(str(tmp_path / f"{label}.obj"), _rot_mat(pre_rx, pre_ry))

    # 1. Inspect dimensi & ground alignment
    req_base = InspectRequest(model=ModelConfig(unit_mode="m", up_axis="Z"))
    req_fix = InspectRequest(
        model=ModelConfig(unit_mode="m", up_axis="Z", rotation_x_deg=fix_rx, rotation_y_deg=fix_ry)
    )
    ins_base = build_staging_inspection_payload(upright_path, "upright.obj", "m_base", req_base)
    ins_fix = build_staging_inspection_payload(tilted_path, f"{label}.obj", f"m_{label}", req_fix)

    span_base = ins_base["bounding_box"]["span"]
    span_fix = ins_fix["bounding_box"]["span"]
    assert span_fix == pytest.approx(span_base, abs=0.05)
    assert ins_fix["bounding_box"]["min"][2] == pytest.approx(0.0, abs=0.05)

    # 2. Analyze OTTV identik dengan model tegak asli
    cfg_base = ProjectConfig(model=ModelConfig(unit_mode="m", up_axis="Z"))
    cfg_base.settings.materials_confirmed = True
    cfg_fix = ProjectConfig(
        model=ModelConfig(unit_mode="m", up_axis="Z", rotation_x_deg=fix_rx, rotation_y_deg=fix_ry)
    )
    cfg_fix.settings.materials_confirmed = True

    res_base = analyze_building_ottv(upright_path, "upright.obj", cfg_base.to_envelope_parameters())
    res_fix = analyze_building_ottv(tilted_path, f"{label}.obj", cfg_fix.to_envelope_parameters())

    assert res_fix["ottv_total_wm2"] == pytest.approx(res_base["ottv_total_wm2"], abs=0.02)
    assert res_fix["summary"]["total_envelope_area_m2"] == pytest.approx(
        res_base["summary"]["total_envelope_area_m2"], abs=0.05
    )
    assert res_fix["summary"]["effective_wwr"] == pytest.approx(res_base["summary"]["effective_wwr"], abs=0.002)
    # Pastikan atap kembali di puncak (z ≈ 14 m), bukan di bawah
    roof_z = [v[2] for g in res_fix["roof_elements"] for v in g["vertices"]]
    assert roof_z and min(roof_z) == pytest.approx(14.0, abs=0.05)
