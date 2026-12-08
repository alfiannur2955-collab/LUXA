/**
 * Gizmo rotasi 2-sumbu (X merah & Y hijau) untuk koreksi posisi/kemiringan model di layar Konfirmasi.
 * - Tanpa sumbu Z: orientasi horizontal Utara tetap satu sumber kebenaran lewat `north_angle_deg` (northRing.js).
 * - Langkah bawaan 15° (mudah pas ke 0°/±90°/180°), tahan Shift untuk langkah halus 1°.
 * - Pratinjau 60 FPS langsung memutar modelRoot di Three.js; saat dilepas baru commit ke backend.
 */

import * as THREE from 'three';
import { fmtId } from '../ui/escapeHtml.js';
import { toThreeCoords } from './cameras.js';

function wrapSignedDeg(deg) {
  let d = Number(deg) || 0;
  d = ((((d + 180) % 360) + 360) % 360) - 180;
  if (Math.abs(d + 180) < 0.05) d = 180;
  if (Math.abs(d) < 0.05) d = 0;
  return Math.round(d * 10) / 10;
}

const COL_X = 0xd9534f; // merah — sumbu X (Timur–Barat)
const COL_Y = 0x2f9e62; // hijau — sumbu Y (Utara–Selatan)

export class ModelRotateGizmoController {
  constructor() {
    this.group = null;
    this.overlayHost = null;
    this.layerEl = null;
    this.handleX = null;
    this.handleY = null;
    this.badgeEl = null;

    this.active = false;
    this.draggingAxis = null; // 'x' | 'y' | null
    this.centerBackend = [0, 0, 0];
    this.centerThree = new THREE.Vector3();
    this.radius = 12;

    this.committedRx = 0;
    this.committedRy = 0;
    this.currentRx = 0;
    this.currentRy = 0;
    this._dragStartAngle = 0;
    this._dragStartRx = 0;
    this._dragStartRy = 0;
    this._pendingPreview = null;
    this._previewRaf = 0;
    this.lastSig = '';

    this.lastCamera = null;
    this.lastWidth = 800;
    this.lastHeight = 600;
    this._projVec = new THREE.Vector3();
    this._raycaster = new THREE.Raycaster();
    this._plane = new THREE.Plane();
    this._hitPt = new THREE.Vector3();

    this.onDragStateChange = null;
    this.onPreviewRotation = null;
    this.onCommitRotation = null;
  }

  attachGroup(group) {
    this.group = group;
  }

  setCallbacks({ onDragStateChange = null, onPreviewRotation = null, onCommitRotation = null } = {}) {
    this.onDragStateChange = onDragStateChange;
    this.onPreviewRotation = onPreviewRotation;
    this.onCommitRotation = onCommitRotation;
  }

  mountOverlay(overlayHost) {
    if (!overlayHost) return;
    if (this.overlayHost === overlayHost && this.layerEl && this.layerEl.isConnected) return;
    this.overlayHost = overlayHost;

    if (!this.layerEl) {
      this.layerEl = document.createElement('div');
      this.layerEl.className = 'd5-handles-layer d5-model-rot-layer';

      const makeHandle = (axis, cls, label, title) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `d5-handle d5-rot-handle ${cls}`;
        btn.textContent = label;
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.style.display = 'none';
        this._bindHandle(btn, axis);
        return btn;
      };

      this.handleX = makeHandle(
        'x',
        'is-axis-x',
        'X',
        'Tarik untuk memutar model di sumbu X (langkah 15°, tahan Shift = 1°)',
      );
      this.handleY = makeHandle(
        'y',
        'is-axis-y',
        'Y',
        'Tarik untuk memutar model di sumbu Y (langkah 15°, tahan Shift = 1°)',
      );

      this.badgeEl = document.createElement('div');
      this.badgeEl.className = 'glass d5-rot-badge num';
      this.badgeEl.style.display = 'none';

      this.layerEl.append(this.handleX, this.handleY, this.badgeEl);
    }
    overlayHost.appendChild(this.layerEl);
  }

  _axisAngleFromPointer(axis, clientX, clientY) {
    if (!this.lastCamera || !this.overlayHost) return null;
    const rect = this.overlayHost.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this._raycaster.setFromCamera(ndc, this.lastCamera);

    // Sumbu X backend = +X Three.js -> bidang putar Y-Z (normal (1, 0, 0))
    // Sumbu Y backend = -Z Three.js -> bidang putar X-Y (normal (0, 0, 1))
    if (axis === 'x') {
      this._plane.setFromNormalAndCoplanarPoint(new THREE.Vector3(1, 0, 0), this.centerThree);
      const hit = this._raycaster.ray.intersectPlane(this._plane, this._hitPt);
      if (!hit) return null;
      const dy = hit.y - this.centerThree.y;
      const dz = hit.z - this.centerThree.z;
      if (Math.hypot(dy, dz) < 0.05) return null;
      // Three.js rotateX(+alpha) membawa +Y -> +Z: sudut = atan2(dz, dy)
      return (Math.atan2(dz, dy) * 180) / Math.PI;
    }

    this._plane.setFromNormalAndCoplanarPoint(new THREE.Vector3(0, 0, 1), this.centerThree);
    const hit = this._raycaster.ray.intersectPlane(this._plane, this._hitPt);
    if (!hit) return null;
    const dx = hit.x - this.centerThree.x;
    const dy = hit.y - this.centerThree.y;
    if (Math.hypot(dx, dy) < 0.05) return null;
    // Backend +Y rotation = Three.js rotateZ(-beta), membawa +Y -> +X: sudut = atan2(dx, dy)
    return (Math.atan2(dx, dy) * 180) / Math.PI;
  }

  _bindHandle(btn, axis) {
    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.active) return;
      e.preventDefault();
      e.stopPropagation();
      const startAng = this._axisAngleFromPointer(axis, e.clientX, e.clientY);
      if (startAng === null) return;
      this.draggingAxis = axis;
      this._dragStartAngle = startAng;
      this._dragStartRx = this.currentRx;
      this._dragStartRy = this.currentRy;
      btn.classList.add('is-dragging');
      document.body.classList.add('is-d5-rotating');
      this.onDragStateChange?.(true);
      this._updateBadge(axis, false);
      try {
        btn.setPointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    });

    btn.addEventListener('pointermove', (e) => {
      if (this.draggingAxis !== axis) return;
      e.preventDefault();
      e.stopPropagation();
      const ang = this._axisAngleFromPointer(axis, e.clientX, e.clientY);
      if (ang === null) return;
      let delta = ang - this._dragStartAngle;
      while (delta > 180) delta -= 360;
      while (delta < -180) delta += 360;
      const step = e.shiftKey ? 1 : 15;
      if (axis === 'x') {
        const raw = this._dragStartRx + delta;
        this.currentRx = wrapSignedDeg(Math.round(raw / step) * step);
      } else {
        const raw = this._dragStartRy + delta;
        this.currentRy = wrapSignedDeg(Math.round(raw / step) * step);
      }
      this._updateBadge(axis, e.shiftKey);
      this._pendingPreview = { rx: this.currentRx, ry: this.currentRy };
      if (!this._previewRaf) {
        this._previewRaf = window.requestAnimationFrame(() => {
          this._previewRaf = 0;
          if (this.draggingAxis && this._pendingPreview) {
            const { rx, ry } = this._pendingPreview;
            this.onPreviewRotation?.(rx - this.committedRx, ry - this.committedRy, this.centerBackend, rx, ry);
          }
          this._pendingPreview = null;
        });
      }
    });

    const finishDrag = (e) => {
      if (this.draggingAxis !== axis) return;
      e?.preventDefault?.();
      e?.stopPropagation?.();
      const rx = this.currentRx;
      const ry = this.currentRy;
      this._endDragVisuals();
      try {
        if (e?.pointerId !== undefined && btn.hasPointerCapture?.(e.pointerId)) btn.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
      if (Math.abs(rx - this.committedRx) >= 0.05 || Math.abs(ry - this.committedRy) >= 0.05) {
        this.onCommitRotation?.(rx, ry);
      } else {
        this.onPreviewRotation?.(0, 0, this.centerBackend, rx, ry);
      }
    };

    btn.addEventListener('pointerup', finishDrag);
    btn.addEventListener('pointercancel', finishDrag);
    btn.addEventListener('lostpointercapture', finishDrag);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('blur', () => finishDrag(null));
  }

  _updateBadge(axis, fineMode) {
    if (!this.badgeEl) return;
    const val = axis === 'x' ? this.currentRx : this.currentRy;
    const sign = val > 0 ? '+' : '';
    const degTxt = Math.abs(val - Math.round(val)) < 0.05 ? `${sign}${Math.round(val)}°` : `${sign}${fmtId(val, 1)}°`;
    this.badgeEl.textContent = `Sumbu ${axis.toUpperCase()} · ${degTxt}${fineMode ? ' (halus 1°)' : ' (15° · Shift = 1°)'}`;
  }

  _endDragVisuals() {
    this.draggingAxis = null;
    if (this._previewRaf) {
      window.cancelAnimationFrame(this._previewRaf);
      this._previewRaf = 0;
    }
    this._pendingPreview = null;
    this.handleX?.classList.remove('is-dragging');
    this.handleY?.classList.remove('is-dragging');
    if (this.badgeEl) this.badgeEl.style.display = 'none';
    document.body.classList.remove('is-d5-rotating');
    this.onDragStateChange?.(false);
  }

  _clear() {
    if (this.group) {
      while (this.group.children.length > 0) {
        const obj = this.group.children[0];
        this.group.remove(obj);
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      }
    }
    if (this.handleX) this.handleX.style.display = 'none';
    if (this.handleY) this.handleY.style.display = 'none';
    if (this.badgeEl) this.badgeEl.style.display = 'none';
  }

  sync(state, bbox) {
    if (!this.group) return;
    const isActive = Boolean(state.step === 'confirm' && state.modelRotateMode && bbox);
    this.active = isActive;
    if (!isActive && this.draggingAxis) this._endDragVisuals();
    if (!isActive) {
      if (this.lastSig !== 'hidden') {
        this._clear();
        this.lastSig = 'hidden';
      }
      return;
    }

    const span = bbox.span || [10, 10, 10];
    const maxSpan = Math.max(4, Number(span[0] || 0), Number(span[1] || 0), Number(span[2] || 0));
    const radius = Math.max(3, 0.68 * maxSpan);
    this.radius = radius;

    const cx = Number(bbox.center?.[0] || 0);
    const cy = Number(bbox.center?.[1] || 0);
    const cz = Number(bbox.center?.[2] || 0);
    this.centerBackend = [cx, cy, cz];
    this.centerThree.copy(toThreeCoords(cx, cy, cz));

    const rx = wrapSignedDeg(state.config?.model?.rotation_x_deg ?? 0);
    const ry = wrapSignedDeg(state.config?.model?.rotation_y_deg ?? 0);
    this.committedRx = rx;
    this.committedRy = ry;
    if (!this.draggingAxis) {
      this.currentRx = rx;
      this.currentRy = ry;
    }

    const sig = JSON.stringify({
      cx: Math.round(cx * 100),
      cy: Math.round(cy * 100),
      cz: Math.round(cz * 100),
      r: Math.round(radius * 100),
      theme: state.theme,
    });
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this._clear();

    const c = this.centerThree;
    const segs = 96;

    // 1. Cincin merah (putar sekitar sumbu X -> bidang Y-Z di x = c.x)
    const ptsX = [];
    for (let i = 0; i <= segs; i += 1) {
      const a = (i / segs) * Math.PI * 2;
      ptsX.push(new THREE.Vector3(c.x, c.y + radius * Math.cos(a), c.z + radius * Math.sin(a)));
    }
    const lineX = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(ptsX),
      new THREE.LineBasicMaterial({ color: COL_X, transparent: true, opacity: 0.92, depthTest: false }),
    );
    lineX.renderOrder = 20;
    lineX.raycast = () => {};
    this.group.add(lineX);

    // 2. Cincin hijau (putar sekitar sumbu Y backend / -Z Three.js -> bidang X-Y di z = c.z)
    const ptsY = [];
    for (let i = 0; i <= segs; i += 1) {
      const a = (i / segs) * Math.PI * 2;
      ptsY.push(new THREE.Vector3(c.x + radius * Math.sin(a), c.y + radius * Math.cos(a), c.z));
    }
    const lineY = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(ptsY),
      new THREE.LineBasicMaterial({ color: COL_Y, transparent: true, opacity: 0.92, depthTest: false }),
    );
    lineY.renderOrder = 20;
    lineY.raycast = () => {};
    this.group.add(lineY);

    // 3. Tanda 15° halus pada kedua cincin
    const tickX = [];
    const tickY = [];
    for (let deg = 0; deg < 360; deg += 15) {
      const rad = (deg * Math.PI) / 180;
      const major = deg % 90 === 0;
      const r0 = radius * (major ? 0.93 : 0.965);
      const r1 = radius * (major ? 1.05 : 1.02);
      const ca = Math.cos(rad);
      const sa = Math.sin(rad);
      tickX.push(c.x, c.y + r0 * ca, c.z + r0 * sa, c.x, c.y + r1 * ca, c.z + r1 * sa);
      tickY.push(c.x + r0 * sa, c.y + r0 * ca, c.z, c.x + r1 * sa, c.y + r1 * ca, c.z);
    }
    const mkTicks = (arr, col) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      const ls = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.45, depthTest: false }));
      ls.renderOrder = 19;
      ls.raycast = () => {};
      return ls;
    };
    this.group.add(mkTicks(tickX, COL_X), mkTicks(tickY, COL_Y));

    // 4. Garis sumbu pendek di pusat model
    const axisLen = radius * 0.22;
    const mkAxis = (a, b, col) => {
      const l = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([a, b]),
        new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.7, depthTest: false }),
      );
      l.renderOrder = 18;
      l.raycast = () => {};
      return l;
    };
    this.group.add(
      mkAxis(new THREE.Vector3(c.x - axisLen, c.y, c.z), new THREE.Vector3(c.x + axisLen, c.y, c.z), COL_X),
      mkAxis(new THREE.Vector3(c.x, c.y, c.z - axisLen), new THREE.Vector3(c.x, c.y, c.z + axisLen), COL_Y),
    );
  }

  updateOverlay(camera, width, height) {
    this.lastCamera = camera;
    this.lastWidth = width;
    this.lastHeight = height;
    if (!this.handleX || !this.handleY || !camera || width <= 0 || height <= 0) return;
    if (!this.active) {
      this.handleX.style.display = 'none';
      this.handleY.style.display = 'none';
      if (this.badgeEl) this.badgeEl.style.display = 'none';
      return;
    }

    const c = this.centerThree;
    const r = this.radius;
    // Posisi pegangan X (di sisi depan-atas cincin merah) & pegangan Y (di sisi kanan-atas cincin hijau)
    const dRx = ((this.currentRx - this.committedRx) * Math.PI) / 180;
    const dRy = ((this.currentRy - this.committedRy) * Math.PI) / 180;
    const xAng = Math.PI * 0.25 + dRx;
    const yAng = Math.PI * 0.25 + dRy;

    const projectTo = (el, wx, wy, wz) => {
      this._projVec.set(wx, wy, wz).project(camera);
      const vis = this._projVec.z >= -1 && this._projVec.z <= 1;
      if (!vis) {
        el.style.display = 'none';
        return null;
      }
      const px = Math.max(24, Math.min(width - 24, (this._projVec.x * 0.5 + 0.5) * width));
      const py = Math.max(24, Math.min(height - 24, (-this._projVec.y * 0.5 + 0.5) * height));
      el.style.display = 'grid';
      el.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%)`;
      return { px, py };
    };

    const pX = projectTo(this.handleX, c.x, c.y + r * Math.cos(xAng), c.z + r * Math.sin(xAng));
    const pY = projectTo(this.handleY, c.x + r * Math.sin(yAng), c.y + r * Math.cos(yAng), c.z);

    if (this.badgeEl) {
      const anchor = this.draggingAxis === 'x' ? pX : this.draggingAxis === 'y' ? pY : null;
      if (anchor) {
        this.badgeEl.style.display = 'inline-flex';
        this.badgeEl.style.transform = `translate3d(${anchor.px.toFixed(1)}px, ${(anchor.py - 26).toFixed(1)}px, 0) translate(-50%, -100%)`;
      } else {
        this.badgeEl.style.display = 'none';
      }
    }
  }
}
