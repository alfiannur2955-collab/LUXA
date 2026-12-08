/**
 * LUXA by Alf Studio — Frontend Entry Point (Fase 4a + 4b-1).
 * Orchestrates shell (topbar, rail, feature cards), 4-step workflow screens,
 * 3D viewer + 4 camera projections + saved views + PNG capture, keyboard shortcuts,
 * Ctrl K command palette, ? shortcuts card, and backend communication via `engine.js`.
 */

import './theme.css';

import { engine, engineMode, isEngineReady, onEngineStatus, warmUpEngine } from './engine.js';
import { renderMaterialCatalogOverlay } from './materials/catalog.js';
import {
  countMaterialUsage,
  deleteUserMaterialById,
  getMergedCatalog,
  replaceMaterialInConfig,
  setUserPrice,
  syncUsedCustomMaterialsToConfig,
  upsertUserMaterial,
} from './materials/store.js';
import { createRailPanelBuilders } from './panels/railPanels.js';
import {
  deleteSavedProject,
  downloadProjectFile,
  duplicateSavedProject,
  loadProjectAutosave,
  loadSavedTheme,
  readProjectFile,
  renameSavedProject,
  saveNamedProject,
  saveProjectAutosave,
  saveTheme,
} from './project.js';
import { renderCardHost } from './shell/cardHost.js';
import { renderRail } from './shell/rail.js';
import { renderTopbar } from './shell/topbar.js';
import {
  STEP_TITLES,
  buildUserAnswers,
  collectAcceptedProvisionalFlags,
  computeInitialSunDomeRadiusM,
  createDefaultConfig,
  createInitialConfirm,
  evaluateConfirmGate,
  getState,
  mergeConfig,
  setState,
  subscribe,
  updateConfig,
} from './state.js';
import { renderConfirmScreen } from './steps/confirm.js';
import { renderInspectScreen } from './steps/inspect.js';
import { renderResultsScreen } from './steps/results.js';
import { renderCompareScreen } from './steps/compare.js';
import { renderErrorScreen, renderLoadingScreen } from './steps/status.js';
import { renderUploadScreen } from './steps/upload.js';
import { renderCommandPalette } from './ui/commandPalette.js';
import { fmtFileSize, fmtId } from './ui/escapeHtml.js';
import { resetConfigModeToSni } from './ui/verdict.js';
import { installShortcuts } from './ui/shortcuts.js';
import { renderShortcutsModal } from './ui/shortcutsModal.js';
import { showConfirmDeleteProjectDialog, showReplaceMaterialDialog } from './ui/dialogs.js';
import { showToast, showUndoToast } from './ui/toast.js';
import {
  createDefaultWorkspace,
  loadWorkspace,
  moveRailItemInWorkspace,
  renderDockCustomizerModal,
  saveWorkspace,
  toggleRailItemHidden,
} from './ui/workspace.js';
import {
  DIRECTION_NAMES,
  formatCameraDirectionLabel,
  PROJECTION_LABELS,
} from './viewer/cameras.js';
import { captureViewerPng } from './viewer/capture.js';
import { pieMenu } from './viewer/pieMenu.js';
import { viewer } from './viewer/viewer.js';
import { loadUserName } from './ui/userName.js';
import { togglePanelSelection } from './viewer/selection.js';
import { SunDomeController } from './viewer/sundome.js';
import { NorthRingController } from './viewer/northRing.js';
import { ModelRotateGizmoController } from './viewer/modelRotateGizmo.js';
import { exposureController } from './viewer/exposure.js';
import {
  createSavedViewRecord,
  deleteSavedViewInList,
  duplicateSavedViewInList,
  renameSavedViewInList,
  suggestViewName,
} from './viewer/views.js';

const rootEl = document.getElementById('app');
let activeAbortController = null;
let cachedAutosave = loadProjectAutosave();

function applyThemeToDom(theme) {
  const isDark = theme === 'dark';
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  if (rootEl) {
    rootEl.classList.toggle('dark', isDark);
  }
}

function updateDocumentTitle(step) {
  const suffix = STEP_TITLES[step] || 'Unggah model';
  document.title = `LUXA · ${suffix}`;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function cancelActiveOperation(returnStep = 'upload') {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  setState({ step: returnStep, loading: null });
}

function buildInitialConfirmForInspect(inspectData, existingConfirm = null) {
  const base = existingConfirm ? { ...createInitialConfirm(), ...existingConfirm } : createInitialConfirm();
  const audit = inspectData?.stage1_audit || {};
  const flags = inspectData?.sanity_flags || [];

  if (!audit.unit_needs_confirmation && audit.unit_source !== 'bbox_guess') {
    base.unitConfirmed = true;
  }
  if (Number(audit.z_ground_offset_m || 0) >= -0.5) {
    base.groundConfirmed = true;
  }
  if (!flags.some((f) => f.code === 'NO_GLAZING')) {
    base.noGlazingConfirmed = true;
  }
  return base;
}

// ============================================================================
// Camera, Saved Views & Capture Handlers (Fase 4b-1)
// ============================================================================

function handleSetProjection(projection) {
  viewer.setProjection(projection, { direction: getState().cameraDirection });
  const liveDir = projection === 'elevation' ? getState().cameraDirection : viewer.getLiveDirection();
  setState({
    cameraProjection: projection,
    cameraDirection: liveDir || getState().cameraDirection,
    activeViewId: null,
    openPopover: null,
  });
}

function handleSelectDirection(code) {
  const s = getState();
  const forceElev = code === 'Atas';
  viewer.lookAtDirection(code, { forceElevation: forceElev });
  const nextProj = forceElev ? 'elevation' : s.cameraProjection;
  setState({
    cameraDirection: code,
    cameraProjection: nextProj,
    activeViewId: null,
  });
}

function handleFitCamera() {
  const s = getState();
  const bbox = s.analysisData?.summary?.bounding_box || s.inspectData?.bounding_box;
  if (bbox) {
    viewer.fitModel(bbox);
    showToast('Kamera disesuaikan ke seluruh model.', 'ok', 2000);
  }
}

function handleSaveView() {
  const s = getState();
  if (!s.inspectData && !s.analysisData) return;
  const camState = viewer.exportCameraState();
  const effDir = camState.projection === 'elevation' ? camState.direction : viewer.getLiveDirection();
  camState.direction = effDir || camState.direction;
  const name = suggestViewName(
    camState.projection,
    camState.direction,
    s.config?.saved_views || [],
  );
  const record = createSavedViewRecord({
    name,
    cameraState: camState,
    northAngleDeg: s.config?.settings?.north_angle_deg || 0,
    heatmapSmooth: Boolean(s.heatmapSmooth),
  });
  updateConfig((cfg) => {
    cfg.saved_views = [...(cfg.saved_views || []), record];
  });
  setState({ activeViewId: record.id });
  saveProjectAutosave(getState());
  showToast(`View tersimpan: ${record.name}`, 'ok', 2600);
}

function handleApplyView(view) {
  if (!view?.camera) return;
  viewer.applyCameraState(view.camera);
  setState({
    cameraProjection: view.camera.projection || view.projection || 'perspective',
    cameraDirection: view.camera.direction || view.direction || 'TG',
    heatmapSmooth: view.heatmap_smooth !== undefined ? Boolean(view.heatmap_smooth) : getState().heatmapSmooth,
    activeViewId: view.id,
  });
}

function handleRenameView(viewId, newName) {
  updateConfig((cfg) => {
    cfg.saved_views = renameSavedViewInList(cfg.saved_views, viewId, newName);
  });
  saveProjectAutosave(getState());
  showToast(`Nama view diubah menjadi "${newName}".`, 'ok', 2400);
}

function handleDuplicateView(viewId) {
  let created = null;
  updateConfig((cfg) => {
    const res = duplicateSavedViewInList(cfg.saved_views, viewId);
    cfg.saved_views = res.views;
    created = res.copy;
  });
  if (created) {
    setState({ activeViewId: created.id });
    saveProjectAutosave(getState());
    showToast(`View diduplikat: ${created.name}`, 'ok', 2400);
  }
}

function handleDeleteView(viewId) {
  const s = getState();
  const prevViews = [...(s.config?.saved_views || [])];
  const prevActive = s.activeViewId;
  const target = prevViews.find((v) => v.id === viewId);
  updateConfig((cfg) => {
    cfg.saved_views = deleteSavedViewInList(cfg.saved_views, viewId);
  });
  if (prevActive === viewId) {
    setState({ activeViewId: null });
  }
  saveProjectAutosave(getState());
  showUndoToast(`View "${target?.name || 'tersimpan'}" dihapus.`, () => {
    updateConfig((cfg) => {
      cfg.saved_views = prevViews;
    });
    setState({ activeViewId: prevActive });
    saveProjectAutosave(getState());
  });
}

async function handleCapturePng(scale = null) {
  const s = getState();
  const effScale = scale || s.captureScale || 2;
  try {
    const res = await captureViewerPng(s, {
      scale: effScale,
      layout: s.captureLayout || 'panel',
      include: s.captureInclude,
    });
    showToast(`Gambar ${res.scale}x (${res.width} × ${res.height} px) tersimpan.`, 'ok', 3000);
  } catch (err) {
    showToast(err.message || 'Gagal melakukan capture gambar.', 'fail');
  }
}

function handleChangeNorthAngle(deg, { commit = true } = {}) {
  const clean = Math.round(((((Number(deg) || 0) % 360) + 360) % 360) * 10) / 10;
  updateConfig((cfg) => {
    cfg.settings.north_angle_deg = clean;
  });
  const s = getState();
  if (commit) {
    setState({ needsRecompute: Boolean(s.analysisData) });
    saveProjectAutosave(getState());
    if (s.analysisData && s.facadeFilter === 'sunlit_now') {
      exposureController.ensureExposureLoaded(s.sunDate, clean);
    }
  }
}

function handleChangeSunDomeRadius(radiusM) {
  const val = Math.max(1, Math.min(5000, Math.round((Number(radiusM) || 24) * 10) / 10));
  updateConfig((cfg) => {
    cfg.settings.sun_dome_radius_m = val;
  });
  setState({ sunDomeRadiusM: val, sunDomeVisible: true });
  saveProjectAutosave(getState());
}

let _modelRotInspectTimer = null;

function _wrapSignedDeg(deg) {
  let d = Number(deg) || 0;
  d = ((((d + 180) % 360) + 360) % 360) - 180;
  if (Math.abs(d + 180) < 0.05) d = 180;
  if (Math.abs(d) < 0.05) d = 0;
  return Math.round(d * 10) / 10;
}

function handleToggleNorthRotateMode(force = null) {
  const s = getState();
  const next = force === null ? !s.northRotateMode : Boolean(force);
  if (next === s.northRotateMode && !(next && s.modelRotateMode)) return;
  if (next && s.modelRotateMode) viewer.clearModelPreviewRotation();
  setState({ northRotateMode: next, ...(next ? { modelRotateMode: false } : {}), openPopover: null });
  if (next) {
    showToast('Atur arah utara: tarik pegangan U atau klik angka sudut (Esc selesai).', 'ok', 3200);
  }
}

function handleToggleModelRotateMode(force = null) {
  const s = getState();
  const want = force === null ? !s.modelRotateMode : Boolean(force);
  const next = want && s.step === 'confirm';
  if (next === s.modelRotateMode && !(next && s.northRotateMode)) return;
  if (!next) viewer.clearModelPreviewRotation();
  setState({ modelRotateMode: next, ...(next ? { northRotateMode: false } : {}), openPopover: null });
  if (next) {
    showToast('Putar posisi model: tarik cincin merah (X) atau hijau (Y). Langkah 15°, tahan Shift = 1° (Esc selesai).', 'ok', 3600);
  }
}

function handleChangeModelRotation(rxDeg, ryDeg) {
  const rx = _wrapSignedDeg(rxDeg);
  const ry = _wrapSignedDeg(ryDeg);
  const sBefore = getState();
  const manualGround = sBefore.confirm?.groundChoice === 'custom' || sBefore.confirm?.groundChoice === 'file_zero';
  updateConfig((cfg) => {
    cfg.model.rotation_x_deg = rx;
    cfg.model.rotation_y_deg = ry;
    if (!manualGround) cfg.model.z_ground_cutoff_m = 0.0;
  });
  saveProjectAutosave(getState());
  if (_modelRotInspectTimer) window.clearTimeout(_modelRotInspectTimer);
  _modelRotInspectTimer = window.setTimeout(() => {
    _modelRotInspectTimer = null;
    refreshInspectReadOnly();
  }, 250);
}

function handleChangeSunDate(dateStr) {
  if (!dateStr) return;
  setState({ sunDate: dateStr, sunDomeVisible: true });
  const s = getState();
  if (s.analysisData && s.facadeFilter === 'sunlit_now') {
    exposureController.ensureExposureLoaded(dateStr);
  }
}

function handleChangeSunHour(hour) {
  exposureController.stopPlayback();
  const h = Math.max(6, Math.min(18, Math.round(Number(hour) || 13)));
  setState({ sunHour: h, sunDomeVisible: true });
  const s = getState();
  if (s.analysisData && s.facadeFilter === 'sunlit_now' && !s.exposureData) {
    exposureController.ensureExposureLoaded();
  }
}

/** Ganti mode tampilan. Matahari "waktu aktif" memakai filter sunlit_now (bayangan per jam). */
function handleChangeViewerMode(mode) {
  const s = getState();
  if (mode === 'sun') {
    setState({ viewerMode: 'sun' });
    handleChangeFacadeFilter(s.sunView === 'now' ? 'sunlit_now' : 'all');
    return;
  }
  setState({ viewerMode: mode, ...(s.facadeFilter === 'sunlit_now' ? { facadeFilter: 'all' } : {}) });
}

/** Mode Matahari: 'year' = sepanjang tahun, 'now' = tanggal & jam aktif. */
function handleSetSunView(view) {
  const v = view === 'now' ? 'now' : 'year';
  setState({ sunView: v, viewerMode: 'sun' });
  handleChangeFacadeFilter(v === 'now' ? 'sunlit_now' : 'all');
}

/** Lompat ke tanggal & jam sekarang (jam dibatasi 06–18). */
function handleSunNow() {
  const d = new Date();
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  handleChangeSunDate(ymd);
  handleChangeSunHour(d.getHours() + (d.getMinutes() >= 30 ? 1 : 0));
}

function handleToggleOverlay(id, on) {
  if (id === 'xray') setState({ overlayXray: Boolean(on) });
  else if (id === 'check') setState({ overlayCheck: Boolean(on) });
}

/** RTTV opsional (Mode lanjut). Mengubahnya perlu hitung ulang; OTTV tidak terpengaruh. */
function handleToggleRttv(on) {
  updateConfig((cfg) => {
    cfg.settings.compute_rttv = Boolean(on);
  });
  setState({ needsRecompute: Boolean(getState().analysisData) });
  saveProjectAutosave(getState());
}

function handleToggleSkylightGroup(groupName, on) {
  updateConfig((cfg) => {
    const set = new Set(cfg.settings.rttv_skylight_groups || []);
    if (on) set.add(groupName);
    else set.delete(groupName);
    cfg.settings.rttv_skylight_groups = [...set];
  });
  setState({ needsRecompute: Boolean(getState().analysisData) });
  saveProjectAutosave(getState());
}

function handleChangeFacadeFilter(filterMode) {
  setState({ facadeFilter: filterMode });
  if (filterMode === 'sunlit_now' && getState().analysisData) {
    setState({ sunDomeVisible: true });
    exposureController.ensureExposureLoaded();
  }
}

async function handleCreateAlternative({ name, glazingMaterialId, wallMaterialId, northAngleDeg, disabledGroups = [] }) {
  const s = getState();
  if (!s.modelId || !s.analysisData) return;

  const altConfig = mergeConfig(s.config);
  if (glazingMaterialId) altConfig.settings.glazing_material_id = glazingMaterialId;
  if (wallMaterialId) altConfig.settings.wall_material_id = wallMaterialId;
  if (Number.isFinite(Number(northAngleDeg))) {
    altConfig.settings.north_angle_deg = Number(northAngleDeg);
  }
  if (disabledGroups.length) {
    const cur = new Set(altConfig.roles?.disabled_groups || []);
    for (const g of disabledGroups) cur.add(g);
    altConfig.roles = { ...(altConfig.roles || {}), disabled_groups: [...cur] };
  }

  setState({ compareBusy: true });
  try {
    const result = await engine.analyze(s.modelId, altConfig);
    const existing = getState().alternatives || [];
    const codeChar = String.fromCharCode(65 + (existing.length % 26));
    const altRec = {
      id: `alt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      code: codeChar,
      name: String(name || `Variasi ${codeChar}`).trim(),
      kind: 'settings',
      disabledGroups: [...disabledGroups],
      config: altConfig,
      analysisData: result,
      createdAt: new Date().toISOString(),
    };
    setState({
      alternatives: [...existing, altRec],
      activeAlternativeId: altRec.id,
      compareBusy: false,
    });
    showToast(`Alternatif ${codeChar} selesai dihitung: ${fmtId(result.ottv_total_wm2, 2)} W/m².`, 'ok', 2800);
  } catch (err) {
    setState({ compareBusy: false });
    showToast(err.message || 'Gagal menghitung alternatif desain.', 'fail');
  }
}

function handleApplyAlternative(altId) {
  const s = getState();
  const alt = (s.alternatives || []).find((a) => a.id === altId);
  if (!alt || !alt.analysisData) return;

  const prevGlz = (s.materials?.materials || []).find((m) => m.id === s.config?.settings?.glazing_material_id);
  const histEntry = {
    id: `hist_${Date.now().toString(36)}`,
    label: alt.kind === 'model' ? s.filename || 'Model sebelumnya' : prevGlz ? prevGlz.name : 'Desain sebelumnya',
    config: mergeConfig(s.config),
    analysisData: s.analysisData,
    modelId: s.modelId,
    filename: s.filename,
    inspectData: s.inspectData,
    savedAt: new Date().toISOString(),
  };

  viewer.clearCompareMode();
  const modelSwitch =
    alt.kind === 'model' ? { modelId: alt.modelId, filename: alt.filename, inspectData: alt.inspectData || s.inspectData } : {};
  const next = setState({
    ...modelSwitch,
    config: mergeConfig(alt.config),
    analysisData: alt.analysisData,
    designHistory: [histEntry, ...(s.designHistory || [])].slice(0, 12),
    selectedPanelIds: [],
    selectedOrientation: null,
    isolatedOrientation: null,
    exposureData: null,
    needsRecompute: false,
    step: 'results',
    viewerMode: 'heatmap',
  });
  saveProjectAutosave(next);
  showToast(`Alternatif ${alt.code} diterapkan. Desain sebelumnya tersimpan di riwayat.`, 'ok', 3200);
}

function handleRestoreHistory(histId) {
  const s = getState();
  const item = (s.designHistory || []).find((h) => h.id === histId);
  if (!item) return;

  const curGlz = (s.materials?.materials || []).find((m) => m.id === s.config?.settings?.glazing_material_id);
  const swapEntry = {
    id: `hist_${Date.now().toString(36)}`,
    label: item.modelId && item.modelId !== s.modelId ? s.filename || 'Model sebelumnya' : curGlz ? curGlz.name : 'Desain sebelumnya',
    config: mergeConfig(s.config),
    analysisData: s.analysisData,
    modelId: s.modelId,
    filename: s.filename,
    inspectData: s.inspectData,
    savedAt: new Date().toISOString(),
  };
  const nextHistory = [swapEntry, ...(s.designHistory || []).filter((h) => h.id !== histId)].slice(0, 12);
  const next = setState({
    ...(item.modelId ? { modelId: item.modelId, filename: item.filename, inspectData: item.inspectData || s.inspectData } : {}),
    config: mergeConfig(item.config),
    analysisData: item.analysisData,
    designHistory: nextHistory,
    selectedPanelIds: [],
    selectedOrientation: null,
    isolatedOrientation: null,
    exposureData: null,
    needsRecompute: false,
  });
  saveProjectAutosave(next);
  showToast(`Desain "${item.label}" dipulihkan.`, 'ok', 2600);
}

// ---------------------------------------------------------------------------
// Bandingkan: alternatif "Model lain"
// ---------------------------------------------------------------------------
const MAX_MODEL_ALTERNATIVES = 3;

/** Material per peran yang paling luas dipakai di proyek utama (nama grup model lain pasti beda). */
function dominantMaterialsByRole(analysis) {
  const byCat = {};
  for (const g of analysis?.groups || []) {
    if (!g.enabled && g.enabled !== undefined) continue;
    const cat = g.category;
    if (!g.material_id || !['glazing', 'wall', 'frame', 'roof'].includes(cat)) continue;
    byCat[cat] = byCat[cat] || {};
    byCat[cat][g.material_id] = (byCat[cat][g.material_id] || 0) + Number(g.outer_area_m2 || 0);
  }
  const pick = (cat) => {
    const m = byCat[cat];
    if (!m) return null;
    return Object.entries(m).sort((a, b) => b[1] - a[1])[0][0];
  };
  return { glazing: pick('glazing'), wall: pick('wall'), frame: pick('frame'), roof: pick('roof') };
}

async function handlePrepareModelAlternative(file) {
  const s = getState();
  if (!file || !s.analysisData) return;
  const modelAlts = (s.alternatives || []).filter((a) => a.kind === 'model').length;
  if (modelAlts >= MAX_MODEL_ALTERNATIVES) {
    showToast(`Maksimal ${MAX_MODEL_ALTERNATIVES} alternatif model lain supaya memori browser cukup. Hapus salah satu dulu.`, 'warn', 4200);
    return;
  }
  setState({ compareModelDraft: { busy: true, filename: file.name } });
  try {
    const up = await engine.upload(file);
    let cfg = up.config ? mergeConfig(up.config) : null;
    if (!cfg) {
      try {
        cfg = mergeConfig((await engine.loadConfig(up.model_id))?.config);
      } catch {
        cfg = createDefaultConfig();
      }
    }
    cfg.model.file = up.filename || file.name;
    cfg.model.model_scope = cfg.model.model_scope || s.config?.model?.model_scope || 'full_building';
    const ins = await engine.inspect(up.model_id, cfg, { userAnswers: {} });
    if (!(ins.groups || []).length) throw new Error(`File "${file.name}" tidak menghasilkan bidang yang bisa dihitung.`);
    const audit = ins.stage1_audit || {};
    setState({
      compareModelDraft: {
        busy: false,
        modelId: up.model_id,
        filename: up.filename || file.name,
        config: cfg,
        inspectData: ins,
        appliedUnit: audit.applied_unit || 'm',
        unitNeedsConfirmation: Boolean(audit.unit_needs_confirmation),
        appliedUpAxis: audit.detected_up_axis || 'Z',
        flags: (ins.sanity_flags || []).map((f) => ({ code: f.code, title: f.title, severity: f.severity })),
        bbox: ins.bounding_box || null,
        groupCount: (ins.groups || []).length,
        floors: ins.estimated_floors || null,
      },
    });
  } catch (err) {
    setState({ compareModelDraft: { busy: false, error: err.message || 'File tidak dapat dibaca.' } });
  }
}

async function handleCreateModelAlternative({ unit, upAxis, scope, northAngleDeg, name }) {
  const s = getState();
  const d = s.compareModelDraft;
  if (!d?.modelId || !s.analysisData) return;
  const cfg = mergeConfig(d.config);
  cfg.model.unit_mode = unit || 'auto';
  cfg.model.up_axis = upAxis || 'auto';
  cfg.model.model_scope = scope || cfg.model.model_scope;
  // Kejanggalan model kedua diterima apa adanya (hasil ditandai SEMENTARA bila perlu).
  cfg.model.accepted_flags = (d.flags || []).filter((f) => f.severity !== 'ok').map((f) => f.code);
  // Pengaturan disamakan dengan proyek utama supaya perbandingan adil.
  cfg.settings = { ...mergeConfig(s.config).settings };
  const dom = dominantMaterialsByRole(s.analysisData);
  if (dom.glazing) cfg.settings.glazing_material_id = dom.glazing;
  if (dom.wall) cfg.settings.wall_material_id = dom.wall;
  if (dom.frame) cfg.settings.frame_material_id = dom.frame;
  if (dom.roof) cfg.settings.roof_material_id = dom.roof;
  if (Number.isFinite(Number(northAngleDeg))) cfg.settings.north_angle_deg = ((Number(northAngleDeg) % 360) + 360) % 360;

  setState({ compareBusy: true, compareModelDraft: { ...d, busy: true } });
  try {
    const result = await engine.analyze(d.modelId, cfg);
    const existing = getState().alternatives || [];
    const codeChar = String.fromCharCode(65 + (existing.length % 26));
    const altRec = {
      id: `alt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      code: codeChar,
      name: String(name || d.filename || `Model ${codeChar}`).trim(),
      kind: 'model',
      modelId: d.modelId,
      filename: d.filename,
      inspectData: d.inspectData,
      config: cfg,
      analysisData: result,
      createdAt: new Date().toISOString(),
    };
    setState({
      alternatives: [...existing, altRec],
      activeAlternativeId: altRec.id,
      compareBusy: false,
      compareModelDraft: null,
    });
    showToast(`Alternatif ${codeChar} (${d.filename}) selesai dihitung: ${fmtId(result.ottv_total_wm2, 2)} W/m².`, 'ok', 3200);
  } catch (err) {
    setState({ compareBusy: false, compareModelDraft: { ...d, busy: false, error: err.message || 'Gagal menghitung model ini.' } });
  }
}

// Analisis proyek utama dipin di engine browser; bila ternyata sudah terbuang, hitung ulang diam-diam.
let lastPinnedAnalysisId = null;
async function pinMainAnalysis(state) {
  const id = state.analysisData?.analysis_id;
  if (!id || id === lastPinnedAnalysisId) return;
  lastPinnedAnalysisId = id;
  try {
    const r = await engine.pinAnalysis(id);
    if (r && r.exists === false) {
      const cur = getState();
      if (cur.analysisData?.analysis_id !== id || !cur.modelId) return;
      const fresh = await engine.analyze(cur.modelId, cur.config);
      if (getState().analysisData?.analysis_id === id) setState({ analysisData: fresh });
    }
  } catch {
    // Tidak fatal: operasi berikutnya akan menampilkan pesan bila analisis memang hilang.
  }
}

const vbarHandlers = {
  onToggleSunlit: () => {
    const cur = getState();
    if (cur.viewerMode === 'sun' && cur.sunView === 'now') handleSetSunView('year');
    else handleSetSunView('now');
  },
  onSunNow: handleSunNow,
  onChangeSunDate: handleChangeSunDate,
  onFitCamera: handleFitCamera,
  onTogglePresentation: () => (getState().presentation ? handleExitPresentation() : handleOpenPresentation()),
  onSetProjection: handleSetProjection,
  onSelectDirection: handleSelectDirection,
  onTogglePopover: (pop) => setState({ openPopover: pop }),
  onToggleNorthRotateMode: () => handleToggleNorthRotateMode(),
  onChangeSunDomeRadius: handleChangeSunDomeRadius,
  onSaveView: handleSaveView,
  onApplyView: handleApplyView,
  onRenameView: handleRenameView,
  onDuplicateView: handleDuplicateView,
  onDeleteView: handleDeleteView,
  onSetCaptureScale: (sc) => setState({ captureScale: sc }),
  onSetCaptureLayout: (layout) => setState({ captureLayout: layout }),
  onToggleCaptureInclude: (key, on) => setState({ captureInclude: { ...(getState().captureInclude || {}), [key]: Boolean(on) } }),
  onCapturePng: handleCapturePng,
  onChangeSunHour: handleChangeSunHour,
  onToggleSunPlay: () => exposureController.togglePlayback(),
  onRerender: () => setState({}),
};

// ============================================================================
// Model Lifecycle Handlers
// ============================================================================

async function runInspectAndOpenConfirm(
  modelId,
  filename,
  { fileSizeBytes = null, config = null, confirm = null, targetStep = 'confirm', resetModeToSni = false } = {},
) {
  const prevStep = getState().step === 'loading' ? 'upload' : getState().step;
  const ctrl = new AbortController();
  activeAbortController = ctrl;

  const sizeText = fileSizeBytes ? `${fmtFileSize(fileSizeBytes)} · memeriksa geometri` : 'Memeriksa geometri model';
  setState({
    previousStep: prevStep,
    step: 'loading',
    activeRailCard: null,
    openPopover: null,
    loading: {
      title: `Memproses ${filename}`,
      subtitle: sizeText,
      stages: [
        { label: 'Membaca file', status: 'done' },
        { label: 'Menyatukan satuan, sumbu, dan grup', status: 'running' },
        { label: 'Menjalankan pemeriksaan awal', status: 'pending' },
      ],
      onCancel: () => cancelActiveOperation(prevStep),
    },
  });

  try {
    let effConfig = config ? mergeConfig(config) : null;
    if (!effConfig) {
      try {
        const cfgResp = await engine.loadConfig(modelId, { signal: ctrl.signal });
        effConfig = mergeConfig(cfgResp?.config);
      } catch {
        effConfig = createDefaultConfig();
      }
    }
    effConfig.model.file = filename;
    if (resetModeToSni) {
      resetConfigModeToSni(effConfig);
    }

    const inspectData = await engine.inspect(modelId, effConfig, {
      userAnswers: buildUserAnswers({ ...getState(), config: effConfig, confirm: confirm || createInitialConfirm() }),
      signal: ctrl.signal,
    });

    const nextConfirm = buildInitialConfirmForInspect(inspectData, confirm);
    if (effConfig.model.model_scope) {
      nextConfirm.scopeConfirmed = true;
    }

    const groups = inspectData.groups || [];
    if (groups.length === 0) {
      setState({
        step: 'error',
        loading: null,
        error: {
          title: 'Tidak ada geometri yang terbaca',
          detail: `File "${filename}" tidak menghasilkan bidang yang bisa diperiksa.`,
          tips: [
            'Jika file berasal dari Rhino, buka dalam mode Shaded lalu simpan ulang (jangan SaveSmall).',
            'Pastikan layer selubung tidak dalam keadaan tersembunyi sebelum diekspor.',
          ],
          primaryAction: {
            label: 'Unggah file lain',
            onClick: () => setState({ step: 'upload', error: null }),
          },
          secondaryAction: {
            label: 'Coba contoh bawaan',
            onClick: () => handleLoadExample('contoh_kotak_m', 'Kotak 4 lantai'),
          },
        },
      });
      return;
    }

    const initDomeR = computeInitialSunDomeRadiusM(inspectData.bounding_box);
    const savedDomeR = effConfig.settings.sun_dome_radius_m;
    const effectiveDomeR =
      savedDomeR != null && Number.isFinite(Number(savedDomeR)) && Number(savedDomeR) >= 1
        ? Number(savedDomeR)
        : initDomeR;
    effConfig.settings.sun_dome_radius_m = effectiveDomeR;

    const nextState = setState({
      modelId,
      filename: inspectData.filename || filename,
      fileSizeBytes,
      fileSignature: inspectData.file_signature || null,
      config: effConfig,
      confirm: nextConfirm,
      inspectData,
      analysisData: null,
      acknowledgedFlags: {},
      selectedGroup: null,
      selectedOrientation: null,
      isolatedOrientation: null,
      activeViewId: null,
      viewerMode: 'classification',
      sunDomeInitialRadiusM: initDomeR,
      sunDomeRadiusM: effectiveDomeR,
      northRotateMode: false,
      modelRotateMode: false,
      needsRecompute: false,
      step: targetStep,
      loading: null,
      error: null,
    });
    saveProjectAutosave(nextState);
    cachedAutosave = loadProjectAutosave();
  } catch (err) {
    if (err.name === 'AbortError') return;
    setState({
      step: 'error',
      loading: null,
      error: {
        title: 'Gagal membaca model 3D',
        detail: err.message || 'Terjadi kendala saat memeriksa file.',
        tips: [
          'Periksa apakah format file adalah .3dm, .ifc, .obj (+ .mtl dalam .zip), atau .glb.',
          'Jika file sangat besar, coba sembunyikan furnitur atau elemen interior sebelum ekspor.',
        ],
        primaryAction: {
          label: 'Unggah file lain',
          onClick: () => setState({ step: 'upload', error: null }),
        },
        secondaryAction: {
          label: 'Coba contoh bawaan',
          onClick: () => handleLoadExample('contoh_kotak_m', 'Kotak 4 lantai'),
        },
      },
    });
  } finally {
    if (activeAbortController === ctrl) activeAbortController = null;
  }
}

async function refreshInspectReadOnly() {
  const s = getState();
  if (!s.modelId) return;
  setState({ inspectBusy: true });
  try {
    const inspectData = await engine.inspect(s.modelId, s.config, {
      userAnswers: buildUserAnswers(s),
    });
    const nextConfirm = buildInitialConfirmForInspect(inspectData, s.confirm);
    const next = setState({
      inspectData,
      confirm: nextConfirm,
      needsRecompute: Boolean(s.analysisData),
    });
    saveProjectAutosave(next);
  } catch (err) {
    showToast(err.message || 'Gagal memperbarui inspeksi.', 'fail');
  } finally {
    setState({ inspectBusy: false });
  }
}

async function handleUploadFile(file) {
  const ctrl = new AbortController();
  activeAbortController = ctrl;

  setState({
    previousStep: 'upload',
    step: 'loading',
    activeRailCard: null,
    loading: {
      title: `Memproses ${file.name}`,
      subtitle:
        engineMode === 'browser'
          ? `${fmtFileSize(file.size)} · diproses di browser kamu, tidak diunggah`
          : `${fmtFileSize(file.size)} · mengunggah ke server LUXA`,
      stages: [
        {
          label:
            engineMode !== 'browser'
              ? 'Mengunggah file model'
              : isEngineReady()
                ? 'Membaca file model'
                : 'Menyiapkan engine dan membaca file',
          status: 'running',
        },
        { label: 'Membaca satuan, sumbu, dan grup', status: 'pending' },
        { label: 'Menjalankan pemeriksaan awal', status: 'pending' },
      ],
      onCancel: () => cancelActiveOperation('upload'),
    },
  });

  try {
    const uploaded = await engine.upload(file, { signal: ctrl.signal });
    await runInspectAndOpenConfirm(uploaded.model_id, uploaded.filename || file.name, {
      fileSizeBytes: file.size,
      config: uploaded.config,
      targetStep: 'confirm',
      resetModeToSni: true,
    });
  } catch (err) {
    if (err.name === 'AbortError') return;
    setState({
      step: 'error',
      loading: null,
      error: {
        title: 'File tidak dapat diunggah',
        detail: err.message || (engineMode === 'browser' ? 'Engine tidak dapat memproses file ini.' : 'Server tidak dapat memproses file ini.'),
        tips: [
          'Pastikan ekstensi file didukung (.3dm, .ifc, .obj, .glb, .zip, .hbjson).',
          engineMode === 'browser'
            ? 'Bila engine gagal dimuat, periksa koneksi lalu muat ulang halaman.'
            : 'Pastikan server LUXA sedang berjalan.',
        ],
        primaryAction: {
          label: 'Pilih file lain',
          onClick: () => setState({ step: 'upload', error: null }),
        },
        secondaryAction: {
          label: 'Coba contoh bawaan',
          onClick: () => handleLoadExample('contoh_kotak_m', 'Kotak 4 lantai'),
        },
      },
    });
  } finally {
    if (activeAbortController === ctrl) activeAbortController = null;
  }
}

async function handleLoadExample(modelId, label) {
  await runInspectAndOpenConfirm(modelId, label, {
    targetStep: 'confirm',
    resetModeToSni: true,
  });
}

async function handleOpenProjectFile(file) {
  try {
    const parsed = await readProjectFile(file);
    const current = getState();
    const targetModelId = parsed.modelId || current.modelId;

    if (targetModelId) {
      await runInspectAndOpenConfirm(targetModelId, parsed.filename || file.name, {
        config: parsed.config,
        confirm: parsed.confirm,
        targetStep: 'confirm',
      });
      const nViews = parsed.config?.saved_views?.length || 0;
      showToast(
        nViews > 0
          ? `Proyek .ottv.json dimuat (${nViews} view tersimpan).`
          : 'Proyek .ottv.json berhasil dimuat.',
        'ok',
      );
    } else {
      setState({
        config: parsed.config,
        confirm: parsed.confirm ? { ...createInitialConfirm(), ...parsed.confirm } : createInitialConfirm(),
      });
      showToast('Konfigurasi dimuat. Unggah file model 3D terkait untuk melanjutkan.', 'warn');
    }
  } catch (err) {
    showToast(err.message || 'Gagal membuka file proyek.', 'fail');
  }
}

async function handleCalculateOttv() {
  const s = getState();
  const gate = evaluateConfirmGate(s);
  if (!gate.ready) {
    showToast(gate.missingLabel || 'Selesaikan langkah Konfirmasi terlebih dahulu.', 'warn');
    setState({ step: 'confirm' });
    return;
  }
  if (!s.modelId) return;

  const ctrl = new AbortController();
  activeAbortController = ctrl;
  const prevStep = s.step === 'results' ? 'results' : 'inspect';

  const acceptedProvisional = collectAcceptedProvisionalFlags(s);
  const unresolvedProvisional = (s.inspectData?.sanity_flags || [])
    .filter((f) => f.accept_makes_provisional && !s.acknowledgedFlags[f.id])
    .map((f) => f.id);
  const allAccepted = [...new Set([...acceptedProvisional, ...unresolvedProvisional])];

  const configToRun = mergeConfig(s.config);
  configToRun.model.accepted_flags = allAccepted;
  syncUsedCustomMaterialsToConfig(configToRun, s.materials);

  setState({
    previousStep: prevStep,
    step: 'loading',
    activeRailCard: null,
    openPopover: null,
    loading: {
      title: `Menghitung OTTV ${s.filename || ''}`,
      subtitle: 'Menyimpan konfigurasi dan menjalankan raycast peneduh SNI 6389:2020',
      stages: [
        { label: 'Menyimpan konfigurasi proyek', status: 'running' },
        { label: 'Mencari sisi luar fasad dan mengukur peneduh', status: 'pending' },
        { label: 'Menghitung OTTV per arah', status: 'pending' },
      ],
      onCancel: () => cancelActiveOperation(prevStep),
    },
  });

  try {
    await engine.saveConfig(s.modelId, configToRun, { signal: ctrl.signal });

    setState({
      loading: {
        title: `Menghitung OTTV ${s.filename || ''}`,
        subtitle: 'Menjalankan perhitungan termal dan pembayangan 3D',
        stages: [
          { label: 'Menyimpan konfigurasi proyek', status: 'done' },
          { label: 'Mencari sisi luar fasad dan mengukur peneduh', status: 'running' },
          { label: 'Menghitung OTTV per arah', status: 'pending' },
        ],
        onCancel: () => cancelActiveOperation(prevStep),
      },
    });

    exposureController.stopPlayback();
    const result = await engine.analyze(s.modelId, configToRun, { signal: ctrl.signal });
    const next = setState({
      config: configToRun,
      analysisData: result,
      viewerMode: 'heatmap',
      selectedOrientation: null,
      isolatedOrientation: null,
      selectedPanelIds: [],
      exposureData: null,
      facadeFilter: 'all',
      needsRecompute: false,
      step: 'results',
      loading: null,
      error: null,
    });
    saveProjectAutosave(next);
    cachedAutosave = loadProjectAutosave();
  } catch (err) {
    if (err.name === 'AbortError') return;
    setState({
      step: 'error',
      loading: null,
      error: {
        title: 'Perhitungan OTTV gagal',
        detail: err.message || 'Engine tidak dapat menyelesaikan perhitungan.',
        tips: [
          'Periksa kembali klasifikasi grup di langkah Inspeksi (pastikan minimal ada satu grup dinding atau kaca).',
          'Periksa elevasi muka tanah agar tidak melebihi puncak bangunan.',
        ],
        primaryAction: {
          label: 'Kembali ke Inspeksi',
          onClick: () => setState({ step: 'inspect', error: null }),
        },
        secondaryAction: {
          label: 'Unggah file lain',
          onClick: () => setState({ step: 'upload', error: null }),
        },
      },
    });
  } finally {
    if (activeAbortController === ctrl) activeAbortController = null;
  }
}

// Laporan PDF A3 bergaya LUXA: gambar dirender di peramban, lalu dicetak lewat dialog cetak (Simpan sebagai PDF).
let reportBusy = false;
async function handleReportPdf() {
  const s0 = getState();
  if (!s0.analysisData) {
    showToast('Hitung OTTV terlebih dahulu sebelum mengunduh laporan.', 'warn');
    return;
  }
  if (reportBusy) return;
  const { askReportOptions } = await import('./ui/reportDialog.js');
  const opt = await askReportOptions(s0.theme);
  if (!opt) return;
  reportBusy = true;
  const luxOn = getState().mascotOn !== false;
  showToast('Menyiapkan laporan PDF...', 'ok', 3000, { lux: luxOn ? 'think' : null });
  try {
    await new Promise((r) => setTimeout(r, 60)); // beri waktu notifikasi tampil sebelum render berat
    const { buildReportHtml } = await import('./report/assetsA3.js');
    const st = getState();
    const logo = new URL(opt.theme === 'dark' ? 'brand/luxa-logo-dark.svg' : 'brand/luxa-logo.svg', document.baseURI).href;
    const html = await buildReportHtml(st, { theme: opt.theme, orient: opt.orient, logoUrl: logo, userName: loadUserName() || '' });
    // Berkas PDF A3 dibuat langsung di browser (tanpa dialog cetak): ukuran kertas pasti, tanpa tepi putih.
    const { reportHtmlToPdf, downloadBlob } = await import('./report/pdfDirect.js');
    const blob = await reportHtmlToPdf(html, {
      port: opt.orient === 'port',
      fontCssUrl: 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Newsreader:ital,wght@1,400;1,600&display=swap',
    });
    const { projectName } = await import('./present/content.js');
    const nm = projectName(st.analysisData).replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'LUXA';
    downloadBlob(blob, `Laporan OTTV ${nm}.pdf`);
    showToast('Laporan PDF terunduh.', 'ok');
  } catch (err) {
    console.error('[LUXA laporan PDF]', err);
    showToast('Gagal menyiapkan laporan PDF.', 'fail');
  } finally {
    reportBusy = false;
  }
}

async function handleExportFormat(fmt) {
  if (fmt === 'pdf') return handleReportPdf();
  const s = getState();
  const aid = s.analysisData?.analysis_id;
  if (!aid) {
    showToast('Hitung OTTV terlebih dahulu sebelum mengunduh laporan.', 'warn');
    return;
  }
  try {
    const luxOn = getState().mascotOn !== false;
    if (luxOn) showToast('Lux sedang menyiapkan laporanmu...', 'ok', 2200, { lux: 'think' });
    const { blob, filename, warnings } = await engine.export(aid, fmt);
    triggerBlobDownload(blob, filename);
    if (warnings.length > 0) {
      showToast(`Laporan diunduh dengan catatan: ${warnings[0]}`, 'warn', 6000, { lux: luxOn ? 'report' : null });
    } else {
      showToast('Laporan siap dan sudah diunduh.', 'ok', 4200, { lux: luxOn ? 'report' : null });
    }
  } catch (err) {
    showToast(err.message || 'Gagal mengunduh laporan.', 'fail');
  }
}

function toggleTheme() {
  const next = getState().theme === 'dark' ? 'light' : 'dark';
  saveTheme(next);
  applyThemeToDom(next);
  setState({ theme: next });
}

function applyWorkspaceChange(nextWs) {
  saveWorkspace(nextWs);
  setState({
    workspace: nextWs,
    advancedMode: nextWs.preset === 'lanjut',
    activeRailCard: getState().activeRailCard,
  });
}

// Mode Presentasi: lapisan layar penuh di atas aplikasi (present/presenter.js), dimuat saat dibuka.
// Viewer dijeda selama presentasi dan tidak diubah, jadi setelah keluar kamera dan tampilannya tetap seperti semula.
let presenter = null;
let presenterOpening = false;
async function handleSwitchToSniMode() {
  updateConfig((cfg) => {
    resetConfigModeToSni(cfg);
  });
  saveProjectAutosave(getState());
  if (getState().presentation) handleExitPresentation();
  await handleCalculateOttv();
}

async function handleOpenPresentation() {
  const s = getState();
  if (!s.analysisData) {
    showToast('Hitung dulu untuk membuat presentasi.', 'warn', 2400);
    return;
  }
  if (presenter || presenterOpening) return;
  presenterOpening = true;
  setState({ presentation: true, openPopover: null, commandPaletteOpen: false, shortcutsModalOpen: false });
  try {
    const { createPresenter } = await import('./present/presenter.js');
    const st = getState();
    if (!st.presentation) return; // dibatalkan saat memuat
    viewer.paused = true;
    presenter = createPresenter({
      host: document.body,
      state: st,
      appTheme: st.theme,
      userName: loadUserName() || '',
      onExit: handleExitPresentation,
      onSwitchToSni: handleSwitchToSniMode,
    });
  } catch (err) {
    console.error(err);
    viewer.paused = false;
    presenter = null;
    setState({ presentation: false });
    showToast('Presentasi gagal dibuka di perangkat ini.', 'warn', 3000);
  } finally {
    presenterOpening = false;
  }
}

function handleExitPresentation() {
  if (presenter) presenter.destroy();
  presenter = null;
  viewer.paused = false;
  setState({ presentation: false });
}

function handleSetWorkspacePreset(preset) {
  const cur = getState().workspace || createDefaultWorkspace();
  const next = { ...cur, preset };
  applyWorkspaceChange(next);
  const labels = { belajar: 'Belajar', lanjut: 'Lanjut' };
  showToast(`Workspace: ${labels[preset] || preset}`, 'ok', 2000);
}

// ============================================================================
// Material Catalog, Fast Rematerial & Recommender Handlers (Fase 4e)
// ============================================================================

function normalizeOrientCode(code) {
  const c = String(code || '').toUpperCase().trim();
  if (c === 'TG') return 'TGR';
  return c;
}

function refreshMergedMaterials() {
  const s = getState();
  const base = s.serverMaterialsCatalog || s.materials;
  const merged = getMergedCatalog(base);
  setState({ materials: merged });
  return merged;
}

function buildRematerialPayloadFromConfig(cfg) {
  return {
    glazing_material_id: cfg.settings.glazing_material_id,
    wall_material_id: cfg.settings.wall_material_id,
    frame_material_id: cfg.settings.frame_material_id,
    roof_material_id: cfg.settings.roof_material_id,
    frame_width_mm: Number.isFinite(Number(cfg.settings.frame_width_mm)) ? Number(cfg.settings.frame_width_mm) : 50,
    glass_module_width_mm: Number.isFinite(Number(cfg.settings.glass_module_width_mm))
      ? Number(cfg.settings.glass_module_width_mm)
      : 1500,
    orientation_material_overrides: cfg.settings.orientation_material_overrides || {},
    group_material_map: cfg.roles?.group_material_map || {},
    custom_materials: cfg.settings.custom_materials || [],
    materials_confirmed: Boolean(cfg.settings.materials_confirmed),
  };
}

function applyPatchToConfigClone(baseCfg, patch) {
  const nextCfg = mergeConfig(baseCfg);
  if (!patch || typeof patch !== 'object') return nextCfg;
  for (const field of ['glazing_material_id', 'wall_material_id', 'frame_material_id', 'roof_material_id']) {
    if (patch[field]) {
      nextCfg.settings[field] = patch[field];
    }
  }
  if (patch.frame_width_mm !== undefined && patch.frame_width_mm !== null && Number.isFinite(Number(patch.frame_width_mm))) {
    nextCfg.settings.frame_width_mm = Math.max(0, Math.min(300, Number(patch.frame_width_mm)));
  }
  if (
    patch.glass_module_width_mm !== undefined &&
    patch.glass_module_width_mm !== null &&
    Number.isFinite(Number(patch.glass_module_width_mm))
  ) {
    nextCfg.settings.glass_module_width_mm = Math.max(0, Math.min(10000, Number(patch.glass_module_width_mm)));
  }
  if (patch.orientation_material_overrides && typeof patch.orientation_material_overrides === 'object') {
    const nextMap = {};
    for (const [k, v] of Object.entries(patch.orientation_material_overrides)) {
      if (v) nextMap[normalizeOrientCode(k)] = v;
    }
    nextCfg.settings.orientation_material_overrides = nextMap;
  }
  if (patch.group_material_map && typeof patch.group_material_map === 'object') {
    nextCfg.roles.group_material_map = { ...patch.group_material_map };
  } else {
    // Memilih "Kaca utama"/"Dinding utama" berarti untuk SEMUA grup peran itu: hapus override per grup peran
    // tersebut (override grup selalu menang, sehingga pilihan utama dulu tampak tidak berpengaruh).
    const roleCats = {
      glazing_material_id: ['glazing', 'composite_cw'],
      wall_material_id: ['wall', 'spandrel'],
    };
    const groups = getState().analysisData?.groups || [];
    const gmap = { ...(nextCfg.roles.group_material_map || {}) };
    let changed = false;
    for (const [field, cats] of Object.entries(roleCats)) {
      if (!patch[field]) continue;
      for (const g of groups) {
        if (cats.includes(g.category) && g.group_name in gmap) {
          delete gmap[g.group_name];
          changed = true;
        }
      }
    }
    if (changed) nextCfg.roles.group_material_map = gmap;
  }
  // A3-01: setiap pilihan material dari pengguna = konfirmasi (hasil tidak lagi berstatus sementara karena material)
  nextCfg.settings.materials_confirmed = patch.materials_confirmed === false ? false : true;
  return nextCfg;
}

async function applyMaterialPatchFast(patch, toastLabel = 'Material diperbarui.', { withUndo = true } = {}) {
  const s = getState();
  const prevCfg = mergeConfig(s.config);
  const prevAnalysis = s.analysisData;
  const nextCfg = applyPatchToConfigClone(prevCfg, patch);
  syncUsedCustomMaterialsToConfig(nextCfg, s.materials);

  if (prevAnalysis?.analysis_id) {
    try {
      const updated = await engine.rematerial(
        prevAnalysis.analysis_id,
        buildRematerialPayloadFromConfig(nextCfg),
      );
      setState({
        config: nextCfg,
        analysisData: updated,
        needsRecompute: false,
      });
      saveProjectAutosave(getState());
      if (withUndo) {
        showUndoToast(toastLabel, async () => {
          try {
            const curAid = getState().analysisData?.analysis_id || prevAnalysis.analysis_id;
            const restored = await engine.rematerial(curAid, buildRematerialPayloadFromConfig(prevCfg));
            setState({ config: prevCfg, analysisData: restored, needsRecompute: false });
          } catch {
            setState({ config: prevCfg, analysisData: prevAnalysis, needsRecompute: false });
          }
          saveProjectAutosave(getState());
        });
      } else {
        showToast(toastLabel, 'ok', 2400);
      }
      return updated;
    } catch (err) {
      // Fallback: update config and mark recompute needed if server cache expired
      setState({ config: nextCfg, needsRecompute: true });
      saveProjectAutosave(getState());
      showToast(err.message || 'Material diubah. Klik Hitung ulang untuk memperbarui.', 'warn');
      return null;
    }
  }

  setState({ config: nextCfg });
  saveProjectAutosave(getState());
  if (withUndo) {
    showUndoToast(toastLabel, () => {
      setState({ config: prevCfg });
      saveProjectAutosave(getState());
    });
  } else {
    showToast(toastLabel, 'ok', 2400);
  }
  return null;
}

function handleOpenMaterialCatalog(mode = 'browse', tab = 'catalog', pickOpts = {}) {
  setState({
    materialCatalog: {
      open: true,
      mode,
      tab,
      lockedCategory: pickOpts.lockedCategory || null,
      targetField: pickOpts.targetField || null,
      targetOrientCode: pickOpts.targetOrientCode ? normalizeOrientCode(pickOpts.targetOrientCode) : null,
      targetLabel: pickOpts.targetLabel || null,
    },
    activeRailCard: null,
    openPopover: null,
  });
}

async function handleValidateAndSaveUserMaterial(payload, localPriceRp = 0) {
  const res = await engine.validateMaterial(payload);
  const saved = upsertUserMaterial(res.material);
  if (localPriceRp > 0) {
    setUserPrice(saved.id, localPriceRp);
  }
  const merged = refreshMergedMaterials();
  const cur = getState();
  const usage = countMaterialUsage(cur.config, saved.id);
  if (usage.count > 0 && cur.analysisData?.analysis_id) {
    const synced = mergeConfig(cur.config);
    syncUsedCustomMaterialsToConfig(synced, merged);
    try {
      const updated = await engine.rematerial(
        cur.analysisData.analysis_id,
        buildRematerialPayloadFromConfig(synced),
      );
      setState({ config: synced, analysisData: updated, needsRecompute: false });
      saveProjectAutosave(getState());
    } catch {
      setState({ config: synced, needsRecompute: true });
    }
  }
  showToast(`Material "${saved.name}" tersimpan di katalog lokal.`, 'ok', 2800);
  return saved;
}

function handleRequestDeleteUserMaterial(mat, onDeleted) {
  const s = getState();
  const usage = countMaterialUsage(s.config, mat.id);
  if (usage.count > 0) {
    const sameCat = (s.materials?.materials || []).filter(
      (m) => m.category === mat.category && m.id !== mat.id,
    );
    showReplaceMaterialDialog({
      materialName: mat.name,
      usageCount: usage.count,
      options: sameCat.map((m) => ({
        id: m.id,
        label: `${m.name} (${m.brand || 'Katalog'})`,
      })),
      onConfirm: async (replacementId) => {
        const nextCfg = replaceMaterialInConfig(getState().config, mat.id, replacementId);
        deleteUserMaterialById(mat.id);
        const merged = refreshMergedMaterials();
        syncUsedCustomMaterialsToConfig(nextCfg, merged);
        onDeleted?.();
        await applyMaterialPatchFast(
          {
            glazing_material_id: nextCfg.settings.glazing_material_id,
            wall_material_id: nextCfg.settings.wall_material_id,
            frame_material_id: nextCfg.settings.frame_material_id,
            roof_material_id: nextCfg.settings.roof_material_id,
            orientation_material_overrides: nextCfg.settings.orientation_material_overrides,
            group_material_map: nextCfg.roles.group_material_map,
          },
          `Material "${mat.name}" diganti dan dihapus.`,
          { withUndo: false },
        );
      },
    });
    return;
  }

  deleteUserMaterialById(mat.id);
  refreshMergedMaterials();
  onDeleted?.();
  showUndoToast(`Material "${mat.name}" dihapus.`, () => {
    upsertUserMaterial(mat);
    refreshMergedMaterials();
  });
}

async function handlePromoteRecommendToCompare(title, patch) {
  const s = getState();
  if (!s.analysisData?.analysis_id) {
    showToast('Hitung OTTV terlebih dahulu sebelum menambahkan alternatif.', 'warn');
    return;
  }
  const altCfg = applyPatchToConfigClone(s.config, patch);
  syncUsedCustomMaterialsToConfig(altCfg, s.materials);
  try {
    const altAnalysis = await engine.rematerial(
      s.analysisData.analysis_id,
      buildRematerialPayloadFromConfig(altCfg),
    );
    const list = s.alternatives || [];
    const codeChar = String.fromCharCode(65 + (list.length % 26));
    const alt = {
      id: `alt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      code: codeChar,
      name: title || `Rekomendasi ${codeChar}`,
      config: altCfg,
      analysisData: altAnalysis,
      createdAt: new Date().toISOString(),
    };
    exposureController.stopPlayback();
    setState({
      alternatives: [...list, alt],
      activeAlternativeId: alt.id,
      materialCatalog: null,
      step: 'compare',
      activeRailCard: null,
      openPopover: null,
    });
    showToast(`Alternatif ${codeChar} (${alt.name}) dibuka di Bandingkan.`, 'ok', 2800);
  } catch (err) {
    showToast(err.message || 'Gagal membuat alternatif dari rekomendasi.', 'fail');
  }
}

const panelBuilders = createRailPanelBuilders({
  onGoToUpload: () => setState({ step: 'upload', activeRailCard: null, openPopover: null }),
  onNavigateStep: (step) => setState({ step, activeRailCard: null, openPopover: null }),
  onRerender: () => setState({}),
  onSaveBrowserProject: () => {
    const rec = saveNamedProject(getState());
    if (rec) {
      setState({});
      showToast(`Proyek "${rec.name}" disimpan di browser.`, 'ok', 2600);
    }
  },
  onOpenBrowserProject: (proj) => {
    setState({ activeRailCard: null });
    runInspectAndOpenConfirm(proj.modelId, proj.filename || proj.name, {
      config: proj.config,
      confirm: proj.confirm,
      targetStep: 'confirm',
    });
  },
  onRenameBrowserProject: (projId, nextName) => {
    renameSavedProject(projId, nextName);
    setState({});
    showToast(`Nama proyek diubah menjadi "${nextName}".`, 'ok', 2200);
  },
  onDuplicateBrowserProject: (projId) => {
    const copy = duplicateSavedProject(projId);
    if (copy) {
      setState({});
      showToast(`Proyek diduplikat: "${copy.name}".`, 'ok', 2400);
    }
  },
  onDeleteBrowserProject: (proj) => {
    showConfirmDeleteProjectDialog(proj.name, () => {
      deleteSavedProject(proj.id);
      setState({});
      showToast(`Proyek "${proj.name}" dihapus.`, 'ok', 2400);
    });
  },
  onOpenMaterialCatalog: (mode = 'browse', tab = 'catalog') => handleOpenMaterialCatalog(mode, tab),
  onOpenMaterialPickMode: (pickOpts) => handleOpenMaterialCatalog('pick', 'catalog', pickOpts),
  onConfirmMaterials: (patch = {}, label = 'Material dikonfirmasi.') => {
    applyMaterialPatchFast({ ...patch, materials_confirmed: true }, label);
  },
  onChangeRoleMaterial: (fieldKey, materialId) => {
    const prevId = getState().config?.settings?.[fieldKey];
    if (prevId === materialId) return;
    applyMaterialPatchFast({ [fieldKey]: materialId }, 'Material diperbarui.');
  },
  onChangeFrameWidthMm: (mm) => {
    const val = Math.max(0, Math.min(300, Number(mm)));
    if (!Number.isFinite(val)) return;
    const prev = Number(getState().config?.settings?.frame_width_mm ?? 50);
    if (Math.abs(prev - val) < 1e-6 && getState().config?.settings?.materials_confirmed) return;
    applyMaterialPatchFast({ frame_width_mm: val }, `Lebar kusen diperbarui (${fmtId(val, 1)} mm).`);
  },
  onChangeGlassModuleWidthMm: (mm) => {
    const val = Math.max(0, Math.min(10000, Number(mm)));
    if (!Number.isFinite(val)) return;
    const prev = Number(getState().config?.settings?.glass_module_width_mm ?? 1500);
    if (Math.abs(prev - val) < 1e-6 && getState().config?.settings?.materials_confirmed) return;
    applyMaterialPatchFast({ glass_module_width_mm: val }, `Modul kaca diperbarui (${fmtId(val, 0)} mm).`);
  },
  onChangeOrientationMaterial: (code, materialId) => {
    const normCode = normalizeOrientCode(code);
    const nextMap = { ...(getState().config?.settings?.orientation_material_overrides || {}) };
    if (!materialId) {
      delete nextMap[normCode];
      delete nextMap[code];
    } else {
      nextMap[normCode] = materialId;
    }
    applyMaterialPatchFast(
      { orientation_material_overrides: nextMap },
      materialId ? `Kaca fasad ${normCode} diperbarui.` : `Override kaca arah ${normCode} dihapus.`,
    );
  },
  onUploadEpw: async (file) => {
    try {
      const parsed = await engine.parseEpw(file);
      updateConfig((cfg) => {
        cfg.settings.custom_epw = parsed?.epw_info || parsed;
      });
      setState({ needsRecompute: Boolean(getState().analysisData) });
      saveProjectAutosave(getState());
      showToast(`File cuaca EPW dimuat (${parsed?.epw_info?.city || file.name}).`, 'ok', 2800);
    } catch (err) {
      showToast(err.message || 'Gagal membaca file cuaca EPW.', 'fail');
    }
  },
  onClearCustomEpw: () => {
    const prevEpw = getState().config?.settings?.custom_epw;
    updateConfig((cfg) => {
      cfg.settings.custom_epw = null;
    });
    setState({ needsRecompute: Boolean(getState().analysisData) });
    saveProjectAutosave(getState());
    showUndoToast('File cuaca EPW kustom dihapus.', () => {
      updateConfig((cfg) => {
        cfg.settings.custom_epw = prevEpw;
      });
      setState({ needsRecompute: Boolean(getState().analysisData) });
      saveProjectAutosave(getState());
    });
  },
  onOpenShortcuts: () => setState({ shortcutsModalOpen: true, activeRailCard: null }),
  onSetModeBarPosition: (pos) => applyWorkspaceChange({ ...getState().workspace, modeBarPosition: pos }),
  onToggleMascot: (on) => {
    try {
      window.localStorage.setItem('luxa.mascot.v1', on ? 'on' : 'off');
    } catch {
      // abaikan
    }
    setState({ mascotOn: Boolean(on) });
  },
  onChangeSfSource: (sfSource) => {
    updateConfig((cfg) => {
      cfg.settings.sf_source = sfSource;
    });
    setState({ needsRecompute: Boolean(getState().analysisData) });
    saveProjectAutosave(getState());
  },
  onChangeCity: (cityId) => {
    updateConfig((cfg) => {
      cfg.settings.city_preset = cityId;
    });
    setState({ needsRecompute: Boolean(getState().analysisData) });
    saveProjectAutosave(getState());
  },
  onChangeNorth: handleChangeNorthAngle,
  onToggleNorthRotateMode: () => handleToggleNorthRotateMode(),
  onChangeSunDate: handleChangeSunDate,
  onChangeSunHour: handleChangeSunHour,
  onChangeSunDomeRadius: handleChangeSunDomeRadius,
  onToggleSunPlay: () => exposureController.togglePlayback(),
  onChangeFacadeFilter: handleChangeFacadeFilter,
  onChangeCalcMode: (mode) => {
    updateConfig((cfg) => {
      cfg.settings.mode = mode;
    });
    setState({ needsRecompute: Boolean(getState().analysisData) });
    saveProjectAutosave(getState());
  },
  onSetProjection: handleSetProjection,
  onSelectDirection: handleSelectDirection,
  onChangeViewerMode: handleChangeViewerMode,
    onToggleOverlay: handleToggleOverlay,
    onToggleRttv: handleToggleRttv,
    onToggleSkylightGroup: handleToggleSkylightGroup,
    onSetSunView: handleSetSunView,
  onFitCamera: handleFitCamera,
  onToggleTheme: toggleTheme,
  onSetWorkspacePreset: handleSetWorkspacePreset,
  onOpenDockCustomizer: () => setState({ dockCustomizerOpen: true, activeRailCard: null }),
  onOpenCompare: () => {
    if (!getState().analysisData) {
      showToast('Hitung OTTV terlebih dahulu sebelum membuka Bandingkan.', 'warn');
      return;
    }
    exposureController.stopPlayback();
    setState({ step: 'compare', activeRailCard: null, openPopover: null });
  },
  onRecompute: () => handleCalculateOttv(),
  onDownloadExcel: () => handleExportFormat('xlsx'),
  onDownloadFormat: (fmt) => handleExportFormat(fmt),
  onDownloadProject: () => {
    const s = getState();
    const cfgCopy = mergeConfig(s.config);
    syncUsedCustomMaterialsToConfig(cfgCopy, s.materials);
    downloadProjectFile({ ...s, config: cfgCopy });
    showToast('File proyek (.ottv.json) diunduh.', 'ok');
  },
});

function renderApp(state) {
  if (!rootEl) return;
  applyThemeToDom(state.theme);
  // Kartu fitur kiri mendorong area kerja ke kanan (tidak menutupi viewer dan bar-nya).
  rootEl.classList.toggle('has-rail-card', Boolean(state.activeRailCard));
  updateDocumentTitle(state.step);

  const frag = document.createDocumentFragment();

  frag.appendChild(
    renderTopbar(state, {
      onHome: () => setState({ step: 'home', activeRailCard: null, openPopover: null }),
      onNavigateStep: (target) => setState({ step: target, activeRailCard: null, openPopover: null }),
      onOpenCommandPalette: () =>
        setState({ commandPaletteOpen: true, shortcutsModalOpen: false, openPopover: null }),
      onToggleTheme: toggleTheme,
      onToggleAdvanced: () => {
        const nextPreset = state.workspace?.preset === 'lanjut' ? 'belajar' : 'lanjut';
        handleSetWorkspacePreset(nextPreset);
      },
    }),
  );

  frag.appendChild(
    renderRail(state, {
      onToggleCard: (cardId) => {
        if (cardId === 'material') {
          if (state.materialCatalog?.open) {
            setState({ materialCatalog: null });
          } else {
            handleOpenMaterialCatalog('browse', 'catalog');
          }
          return;
        }
        if (cardId === 'compare' && state.analysisData) {
          if (state.step === 'compare') {
            viewer.clearCompareMode();
            setState({ step: 'results', activeRailCard: null, materialCatalog: null, openPopover: null });
          } else {
            exposureController.stopPlayback();
            setState({ step: 'compare', activeRailCard: null, materialCatalog: null, openPopover: null });
          }
          return;
        }
        setState({
          activeRailCard: state.activeRailCard === cardId ? null : cardId,
          materialCatalog: null,
          openPopover: null,
        });
      },
    }),
  );

  if (state.step === 'home' || state.step === 'learn') {
    // Beranda dan Belajar OTTV hidup di adegan 3D bersama (lihat syncScene), di luar #app.
  } else if (state.step === 'loading') {
    frag.appendChild(renderLoadingScreen(state));
  } else if (state.step === 'error') {
    frag.appendChild(renderErrorScreen(state));
  } else if (state.step === 'confirm') {
    frag.appendChild(
      renderConfirmScreen(state, {
        onBackToUpload: () => setState({ step: 'upload', modelRotateMode: false, northRotateMode: false }),
        onRerender: () => setState({}),
        onToggleModelRotateMode: (force) => handleToggleModelRotateMode(force === undefined ? null : force),
        onToggleNorthRotateMode: (force) => handleToggleNorthRotateMode(force === undefined ? null : force),
        onChangeModelRotation: (rx, ry) => handleChangeModelRotation(rx, ry),
        onChangeUnit: async (unitMode) => {
          updateConfig((cfg) => {
            cfg.model.unit_mode = unitMode;
          });
          setState({ confirm: { ...getState().confirm, unitConfirmed: unitMode !== 'auto' } });
          await refreshInspectReadOnly();
        },
        onConfirmUnit: async (unit) => {
          updateConfig((cfg) => {
            cfg.model.unit_mode = unit;
          });
          setState({ confirm: { ...getState().confirm, unitConfirmed: true } });
          await refreshInspectReadOnly();
        },
        onChangeUpAxis: async (upAxis) => {
          updateConfig((cfg) => {
            cfg.model.up_axis = upAxis;
          });
          await refreshInspectReadOnly();
        },
        onChangeFloorHeight: async (h) => {
          updateConfig((cfg) => {
            cfg.settings.floor_height_m = h;
            cfg.settings.floor_mode = h != null ? 'uniform' : 'auto';
          });
          saveProjectAutosave(getState());
          await refreshInspectReadOnly();
        },
        onChangeExpectedFloors: async (n) => {
          updateConfig((cfg) => {
            cfg.model.expected_floors = n;
          });
          await refreshInspectReadOnly();
        },
        onChooseGround: async (choice, cutoffM) => {
          updateConfig((cfg) => {
            cfg.model.z_ground_cutoff_m = cutoffM;
          });
          setState({
            confirm: { ...getState().confirm, groundConfirmed: true, groundChoice: choice },
          });
          await refreshInspectReadOnly();
        },
        onChooseScope: async (scopeVal) => {
          updateConfig((cfg) => {
            cfg.model.model_scope = scopeVal;
            cfg.model.exterior_detection_mode = scopeVal === 'building_site' ? 'raycast' : 'auto';
          });
          setState({ confirm: { ...getState().confirm, scopeConfirmed: true } });
          await refreshInspectReadOnly();
        },
        onChooseNoGlazing: async (choice, assumedWwr) => {
          updateConfig((cfg) => {
            cfg.settings.default_wall_wwr = choice === 'assumed_wwr' ? assumedWwr : null;
          });
          setState({
            confirm: { ...getState().confirm, noGlazingConfirmed: true, noGlazingChoice: choice },
          });
          await refreshInspectReadOnly();
        },
        onChangeCity: (cityId) => {
          updateConfig((cfg) => {
            cfg.settings.city_preset = cityId;
          });
          saveProjectAutosave(getState());
        },
        onChangeSfSource: (sfSource) => {
          updateConfig((cfg) => {
            cfg.settings.sf_source = sfSource;
          });
          saveProjectAutosave(getState());
        },
        onChangeNorth: (deg) => {
          updateConfig((cfg) => {
            cfg.settings.north_angle_deg = deg;
          });
          saveProjectAutosave(getState());
        },
        onProceedToInspect: async () => {
          if (getState().proceedBusy) return;
          if (_modelRotInspectTimer) {
            window.clearTimeout(_modelRotInspectTimer);
            _modelRotInspectTimer = null;
          }
          setState({ proceedBusy: true, modelRotateMode: false, northRotateMode: false });
          try {
            await refreshInspectReadOnly();
          } finally {
            setState({ proceedBusy: false, step: 'inspect', viewerMode: 'classification', openPopover: null });
          }
        },
      }),
    );
  } else if (state.step === 'inspect') {
    frag.appendChild(
      renderInspectScreen(state, {
        vbarHandlers,
        onChangeViewerMode: handleChangeViewerMode,
    onToggleOverlay: handleToggleOverlay,
    onToggleRttv: handleToggleRttv,
    onToggleSkylightGroup: handleToggleSkylightGroup,
    onSetSunView: handleSetSunView,
        onChangeNorth: handleChangeNorthAngle,
        onSelectGroup: (groupName) => setState({ selectedGroup: groupName }),
        onChangeGroupCategory: async (groupName, newCat) => {
          const prevOverrides = { ...(getState().config?.roles?.group_category_overrides || {}) };
          updateConfig((cfg) => {
            cfg.roles.group_category_overrides[groupName] = newCat;
          });
          await refreshInspectReadOnly();
          showUndoToast(`Klasifikasi "${groupName}" diubah.`, async () => {
            updateConfig((cfg) => {
              cfg.roles.group_category_overrides = prevOverrides;
            });
            await refreshInspectReadOnly();
          });
        },
        onFocusFlagInModel: (flag) => {
          const target = flag.group_name || flag.group_names?.[0] || null;
          if (target) {
            setState({ selectedGroup: target });
            showToast(`Menyorot grup "${target}" di viewer.`, 'ok', 2600);
          } else {
            handleFitCamera();
          }
        },
        onAcknowledgeFlag: (flag, action) => {
          const prev = getState().acknowledgedFlags;
          setState({
            acknowledgedFlags: {
              ...prev,
              [flag.id]: { action, provisional: Boolean(flag.accept_makes_provisional) },
            },
          });
        },
        onBackToConfirm: () => setState({ step: 'confirm', openPopover: null }),
        onOpenMaterialPanel: () => handleOpenMaterialCatalog('browse', 'catalog'),
        onGoToResults: () => setState({ step: 'results', viewerMode: 'heatmap', openPopover: null }),
        onCalculateOttv: () => handleCalculateOttv(),
      }),
    );
  } else if (state.step === 'compare') {
    frag.appendChild(
      renderCompareScreen(state, {
        onExitCompare: () => {
          viewer.clearCompareMode();
          setState({ step: 'results', openPopover: null });
        },
        onChangeSplitRatio: (ratio) => setState({ compareSplitRatio: ratio }),
        onSelectAlternative: (altId) => setState({ activeAlternativeId: altId }),
        onRenameAlternative: (altId, newName) => {
          const next = (getState().alternatives || []).map((a) =>
            a.id === altId ? { ...a, name: newName } : a,
          );
          setState({ alternatives: next });
          showToast(`Nama alternatif diubah menjadi "${newName}".`, 'ok', 2200);
        },
        onDuplicateAlternative: (altId) => {
          const list = getState().alternatives || [];
          const src = list.find((a) => a.id === altId);
          if (!src) return;
          const codeChar = String.fromCharCode(65 + (list.length % 26));
          const copy = {
            ...src,
            id: `alt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
            code: codeChar,
            name: `${src.name} (Salinan)`,
            config: mergeConfig(src.config),
            createdAt: new Date().toISOString(),
          };
          setState({
            alternatives: [...list, copy],
            activeAlternativeId: copy.id,
          });
          showToast(`Alternatif ${codeChar} diduplikat.`, 'ok', 2400);
        },
        onDeleteAlternative: (altId) => {
          const prevAlts = [...(getState().alternatives || [])];
          const prevActive = getState().activeAlternativeId;
          const target = prevAlts.find((a) => a.id === altId);
          const remaining = prevAlts.filter((a) => a.id !== altId);
          setState({
            alternatives: remaining,
            activeAlternativeId: remaining[0]?.id || null,
          });
          showUndoToast(`Alternatif ${target?.code || ''} dihapus.`, () => {
            setState({
              alternatives: prevAlts,
              activeAlternativeId: prevActive,
            });
          });
        },
        onCreateAlternative: handleCreateAlternative,
        onPrepareModelAlternative: handlePrepareModelAlternative,
        onCreateModelAlternative: handleCreateModelAlternative,
        onCancelModelDraft: () => setState({ compareModelDraft: null }),
        onTogglePopover: (id) => setState({ openPopover: id }),
        onCapturePng: handleCapturePng,
        onSetCaptureScale: (sc) => setState({ captureScale: sc }),
        onSetCaptureLayout: (layout) => setState({ captureLayout: layout }),
        onToggleCaptureInclude: (key, on) => setState({ captureInclude: { ...(getState().captureInclude || {}), [key]: Boolean(on) } }),
        onApplyAlternative: handleApplyAlternative,
        onRestoreHistory: handleRestoreHistory,
        onRerender: () => setState({}),
      }),
    );
  } else if (state.step === 'results') {
    frag.appendChild(
      renderResultsScreen(state, {
        vbarHandlers,
        onChangeViewerMode: handleChangeViewerMode,
    onToggleOverlay: handleToggleOverlay,
    onToggleRttv: handleToggleRttv,
    onToggleSkylightGroup: handleToggleSkylightGroup,
    onSetSunView: handleSetSunView,
        onChangeNorth: handleChangeNorthAngle,
        onToggleFormulaPill: (open) => setState({ formulaPillExpanded: Boolean(open) }),
        onChangeHeatmapGranularity: (gran) => setState({ heatmapGranularity: gran }),
        onToggleHeatmapSmooth: (enabled) => setState({ heatmapSmooth: Boolean(enabled) }),
        onToggleExposureShading: (enabled) => setState({ exposureShading: Boolean(enabled) }),
        onTogglePopover: (id) => setState({ openPopover: id }),
        onSetExposureScale: (sc) => {
          updateConfig((cfg) => {
            cfg.settings.exposure_scale = { mode: 'sni', min: 80, max: 250, ...(cfg.settings.exposure_scale || {}), ...sc };
          });
          saveProjectAutosave(getState());
        },
        onPickPanel: (panel, additive) => {
          if (!panel) {
            setState({ selectedPanelIds: [], selectedOrientation: null });
            return;
          }
          const nextIds = togglePanelSelection(getState().selectedPanelIds, panel.id, additive);
          setState({
            selectedPanelIds: nextIds,
            selectedOrientation: nextIds.length === 1 ? panel.orientation_code || null : getState().selectedOrientation,
          });
        },
        onClearPanelSelection: () => setState({ selectedPanelIds: [] }),
        onClearIsolation: () => setState({ isolatedOrientation: null, selectedOrientation: null }),
        onSelectOrientation: (code) => {
          setState({ selectedOrientation: code, isolatedOrientation: code || null });
          if (code) {
            handleSelectDirection(code);
          }
        },
        onOpenMaterialPickMode: (pickOpts) => handleOpenMaterialCatalog('pick', 'catalog', pickOpts),
        onConfirmMaterials: (patch = {}, label = 'Material dikonfirmasi.') =>
          applyMaterialPatchFast({ ...patch, materials_confirmed: true }, label),
        onOpenMaterialRecommend: () => handleOpenMaterialCatalog('browse', 'recommend'),
        onSwitchToSniMode: handleSwitchToSniMode,
        onRecompute: () => handleCalculateOttv(),
        onDownloadExcel: () => handleExportFormat('xlsx'),
        onDownloadProject: () => {
          const s = getState();
          const cfgCopy = mergeConfig(s.config);
          syncUsedCustomMaterialsToConfig(cfgCopy, s.materials);
          downloadProjectFile({ ...s, config: cfgCopy });
          showToast('File proyek (.ottv.json) diunduh.', 'ok');
        },
      }),
    );
  } else {
    frag.appendChild(
      renderUploadScreen(state, {
        savedAutosave: cachedAutosave,
        onUploadFile: handleUploadFile,
        onLoadExample: handleLoadExample,
        onOpenProjectFile: handleOpenProjectFile,
        onResumeAutosave: (saved) => {
          runInspectAndOpenConfirm(saved.modelId, saved.filename || saved.modelId, {
            config: saved.config,
            confirm: saved.confirm,
            targetStep: 'confirm',
          });
        },
      }),
    );
  }

  frag.appendChild(
    renderCardHost(state, {
      panelBuilders,
      onClose: () => setState({ activeRailCard: null }),
    }),
  );

  const matCatalogEl = renderMaterialCatalogOverlay(state, {
    onClose: () => setState({ materialCatalog: null }),
    onRerender: () => setState({}),
    onSwitchTab: (tab) =>
      setState((s) => ({
        ...s,
        materialCatalog: s.materialCatalog ? { ...s.materialCatalog, tab } : null,
      })),
    onOpenPickMode: (pickOpts) => handleOpenMaterialCatalog('pick', 'catalog', pickOpts),
    onApplyMaterialToRole: (fieldKey, mat) => {
      applyMaterialPatchFast({ [fieldKey]: mat.id }, `Material diubah ke "${mat.name}".`);
    },
    onApplyMaterialToOrientation: (code, mat) => {
      const normCode = normalizeOrientCode(code);
      const nextMap = {
        ...(getState().config?.settings?.orientation_material_overrides || {}),
        [normCode]: mat.id,
      };
      applyMaterialPatchFast(
        { orientation_material_overrides: nextMap },
        `Kaca fasad ${normCode} diubah ke "${mat.name}".`,
      );
    },
    onApplyRecommendPatch: (label, patch) => {
      applyMaterialPatchFast(patch, `Rekomendasi "${label}" diterapkan.`);
      setState({ materialCatalog: null });
    },
    onPromoteRecommendToCompare: (title, patch) => handlePromoteRecommendToCompare(title, patch),
    onValidateAndSaveUserMaterial: (payload, priceRp) =>
      handleValidateAndSaveUserMaterial(payload, priceRp),
    onRequestDeleteUserMaterial: (mat, onDeleted) => handleRequestDeleteUserMaterial(mat, onDeleted),
    onUserMaterialsChanged: (msg) => {
      refreshMergedMaterials();
      if (msg) showToast(msg, 'ok', 2600);
    },
    onPriceUpdated: (matName, priceRp) => {
      showToast(
        priceRp > 0
          ? `Harga lokal "${matName}" disimpan di browser.`
          : `Harga lokal "${matName}" dihapus.`,
        'ok',
        2200,
      );
      setState({});
    },
    onToast: (msg, tone) => showToast(msg, tone || 'ok'),
    onFetchRecommendTarget: async ({ target_type, target_key, filters }) => {
      const s = getState();
      const aid = s.analysisData?.analysis_id;
      if (!aid) return null;
      return engine.recommend(aid, {
        mode: 'target',
        target_type,
        target_key: target_key ? normalizeOrientCode(target_key) : null,
        filters,
        custom_materials: (s.materials?.materials || []).filter((m) => m.origin === 'user'),
      });
    },
    onFetchRecommendOptimize: async ({ target_ottv_wm2, constraints }) => {
      const s = getState();
      const aid = s.analysisData?.analysis_id;
      if (!aid) return null;
      return engine.recommend(aid, {
        mode: 'optimize',
        target_ottv_wm2,
        constraints,
        custom_materials: (s.materials?.materials || []).filter((m) => m.origin === 'user'),
      });
    },
  });
  if (matCatalogEl) frag.appendChild(matCatalogEl);

  const cmdEl = renderCommandPalette(state, {
    onClose: () => setState({ commandPaletteOpen: false }),
    onOpenPresentation: () => handleOpenPresentation(),
    onSetProjection: (p) => {
      handleSetProjection(p);
      showToast(`Proyeksi: ${PROJECTION_LABELS[p] || p}`, 'ok', 1800);
    },
    onSelectDirection: (c) => {
      handleSelectDirection(c);
      const s = getState();
      showToast(`Kamera: ${formatCameraDirectionLabel(s.cameraProjection, c)}`, 'ok', 1800);
    },
    onFitCamera: handleFitCamera,
    onToggleNorthRotateMode: () => handleToggleNorthRotateMode(),
    onChangeViewerMode: handleChangeViewerMode,
    onToggleOverlay: handleToggleOverlay,
    onToggleRttv: handleToggleRttv,
    onToggleSkylightGroup: handleToggleSkylightGroup,
    onSetSunView: handleSetSunView,
    onSaveView: handleSaveView,
    onApplyView: handleApplyView,
    onCapturePng: handleCapturePng,
    onSelectGroup: (g) => {
      setState({ selectedGroup: g });
      showToast(`Menyorot grup "${g}"`, 'ok', 2000);
    },
    onOpenPanel: (panelId) => {
      if (panelId === 'material') {
        handleOpenMaterialCatalog('browse', 'catalog');
      } else {
        setState({ activeRailCard: panelId, materialCatalog: null });
      }
    },
    onToggleTheme: toggleTheme,
    onOpenShortcuts: () => setState({ shortcutsModalOpen: true }),
    onDownloadExcel: () => handleExportFormat('xlsx'),
    onDownloadProject: () => downloadProjectFile(getState()),
  });
  if (cmdEl) frag.appendChild(cmdEl);

  const shortcutsEl = renderShortcutsModal(state, {
    onClose: () => setState({ shortcutsModalOpen: false }),
  });
  if (shortcutsEl) frag.appendChild(shortcutsEl);

  const dockEl = renderDockCustomizerModal(state, {
    onClose: () => setState({ dockCustomizerOpen: false }),
    onMove: (id, delta) => applyWorkspaceChange(moveRailItemInWorkspace(getState().workspace, id, delta)),
    onToggleHide: (id) => applyWorkspaceChange(toggleRailItemHidden(getState().workspace, id)),
    onSetModeBarPosition: (pos) => applyWorkspaceChange({ ...getState().workspace, modeBarPosition: pos }),
    onReset: () => {
      applyWorkspaceChange(createDefaultWorkspace());
      showToast('Urutan dan isi menu samping dikembalikan ke bawaan.', 'ok', 2200);
    },
  });
  if (dockEl) frag.appendChild(dockEl);

  rootEl.innerHTML = '';
  rootEl.appendChild(frag);
  syncScene(state);
}

// ---------------- Adegan 3D Beranda + Belajar OTTV ----------------
// Satu adegan untuk dua langkah: Beranda = bab 0, Belajar = bab 1..8. Adegan dibuat sekali dan tetap hidup
// di #l3d-host (di luar #app) supaya render ulang aplikasi tidak menghapus kanvas WebGL-nya.
let scene = null;
let sceneTheme = null;
let sceneLoading = null;
function sceneHandlers() {
  return {
    savedAutosave: cachedAutosave,
    mascotOn: getState().mascotOn !== false,
    onStartNew: () => setState({ step: 'upload', activeRailCard: null }),
    onResume: (saved) => {
      if (!saved) return;
      runInspectAndOpenConfirm(saved.modelId, saved.filename || saved.modelId, {
        config: saved.config,
        confirm: saved.confirm,
        targetStep: 'confirm',
      });
    },
    onTryExample: () => handleLoadExample('fasad_tower_twisted', 'Fasad tower twisted'),
    onChapter: (i) => {
      const s = getState();
      if (s.step !== 'home' && s.step !== 'learn') return;
      const step = i === 0 ? 'home' : 'learn';
      if (s.step !== step || (step === 'learn' && s.learnChapter !== i)) setState({ step, learnChapter: i });
    },
  };
}
function syncScene(state) {
  const want = state.step === 'home' || state.step === 'learn';
  rootEl.classList.toggle('is-scene', want);
  if (!want) {
    scene?.hide();
    return;
  }
  const theme = state.theme === 'dark' ? 'dark' : 'light';
  if (scene && sceneTheme !== theme) {
    scene.destroy();
    scene = null;
  }
  if (!scene) {
    if (!sceneLoading) {
      sceneLoading = import('./learn3d/story.js').then(({ createStory }) => {
        sceneLoading = null;
        let host = document.getElementById('l3d-host');
        if (!host) {
          host = document.createElement('div');
          host.id = 'l3d-host';
          document.body.insertBefore(host, rootEl);
        }
        const st = getState();
        sceneTheme = st.theme === 'dark' ? 'dark' : 'light';
        scene = createStory({ host, theme: sceneTheme, embedded: true, handlers: sceneHandlers() });
        syncScene(getState());
      });
    }
    return;
  }
  scene.setHandlers(sceneHandlers());
  scene.show({ chapter: state.step === 'home' ? 0 : Math.max(1, Number(state.learnChapter) || 1) });
}

installShortcuts({
  getState,
  pieMenu,
  handlers: {
    onToggleCommandPalette: () =>
      setState((s) => ({
        ...s,
        commandPaletteOpen: !s.commandPaletteOpen,
        shortcutsModalOpen: false,
        openPopover: null,
      })),
    onCloseCommandPalette: () => setState({ commandPaletteOpen: false }),
    onToggleShortcuts: () =>
      setState((s) => ({
        ...s,
        shortcutsModalOpen: !s.shortcutsModalOpen,
        commandPaletteOpen: false,
      })),
    onCloseShortcuts: () => setState({ shortcutsModalOpen: false }),
    onCloseMaterialCatalog: () => setState({ materialCatalog: null }),
    onClosePopover: () => setState({ openPopover: null }),
    onCloseRailCard: () => {
      const s = getState();
      if (s.dockCustomizerOpen) {
        setState({ dockCustomizerOpen: false });
      } else if (s.activeRailCard) {
        setState({ activeRailCard: null });
      }
    },
    onSetProjection: (p) => {
      handleSetProjection(p);
      showToast(`Proyeksi: ${PROJECTION_LABELS[p] || p}`, 'ok', 1800);
    },
    onSelectDirection: (c) => {
      handleSelectDirection(c);
      const s = getState();
      showToast(`Kamera: ${formatCameraDirectionLabel(s.cameraProjection, c)}`, 'ok', 1800);
    },
    onFitCamera: handleFitCamera,
    onToggleNorthRotateMode: (force) => handleToggleNorthRotateMode(force === undefined ? null : force),
    onToggleModelRotateMode: (force) => handleToggleModelRotateMode(force === undefined ? null : force),
    onChangeViewerMode: handleChangeViewerMode,
    onToggleOverlay: handleToggleOverlay,
    onToggleRttv: handleToggleRttv,
    onToggleSkylightGroup: handleToggleSkylightGroup,
    onSetSunView: handleSetSunView,
    onSaveView: handleSaveView,
    onCapturePng: handleCapturePng,
    onToggleSunPlayback: () => exposureController.togglePlayback(),
  },
});

async function bootstrap() {
  const savedTheme = loadSavedTheme();
  const savedWs = loadWorkspace();
  applyThemeToDom(savedTheme);
  const sunDomeCtrl = new SunDomeController();
  sunDomeCtrl.setCallbacks({
    onDragStateChange: (locked) => viewer.setInteractionLocked(locked),
    onRadiusCommit: (r) => handleChangeSunDomeRadius(r),
    onHourChange: (h) => handleChangeSunHour(h),
  });
  viewer.attachSunDomeController(sunDomeCtrl);

  const northRingCtrl = new NorthRingController();
  northRingCtrl.setCallbacks({
    onDragStateChange: (locked) => viewer.setInteractionLocked(locked),
    // Pratinjau hanya memutar viewer (kompas, label arah, kubah), tanpa render ulang halaman.
    onPreviewNorth: (deg) => {
      const s = getState();
      viewer.syncState({ ...s, config: { ...s.config, settings: { ...s.config.settings, north_angle_deg: deg } } });
    },
    onCommitNorth: (deg) => handleChangeNorthAngle(deg, { commit: true }),
    onExitMode: () => handleToggleNorthRotateMode(false),
  });
  viewer.attachNorthRingController(northRingCtrl);

  const modelRotCtrl = new ModelRotateGizmoController();
  modelRotCtrl.setCallbacks({
    onDragStateChange: (locked) => viewer.setInteractionLocked(locked),
    onPreviewRotation: (dRx, dRy, center) => viewer.setModelPreviewRotation(dRx, dRy, center),
    onCommitRotation: (rx, ry) => handleChangeModelRotation(rx, ry),
  });
  viewer.attachModelRotateController(modelRotCtrl);
  viewer.setOnCameraDirectionSettled((liveDir) => {
    const s = getState();
    if (s.cameraProjection !== 'elevation' && liveDir && liveDir !== s.cameraDirection) {
      setState({ cameraDirection: liveDir });
    }
  });
  subscribe(renderApp);
  subscribe((st) => {
    pinMainAnalysis(st);
  });
  setState({
    theme: savedTheme,
    workspace: savedWs,
    advancedMode: savedWs.preset === 'lanjut',
  });

  setState({ engineMode });
  // Tautan langsung ke bagian Belajar (#bab-N, #rumus, #selesai): adegan 3D yang memilih bagiannya.
  if (/^#(bab-[1-8]|rumus|selesai)$/.test(window.location.hash || '')) setState({ step: 'learn', learnChapter: 1 });
  onEngineStatus((st) => setState({ engineStatus: { ...st } }));

  // Mode rekam video demo (tersembunyi): ?rekam=1 membuka akses untuk skrip perekam.
  try {
    if (new URLSearchParams(window.location.search).has('rekam')) {
      window.__luxaRec = { viewer, getState, setState, handleLoadExample, handleChangeViewerMode, handleSetSunView, exposureController, captureViewerPng };
    }
  } catch {
    // abaikan
  }
  // Mesin hitung (Python di browser, ratusan MB) baru dimuat saat pengguna masuk ke Simulasi:
  // Beranda dan Belajar tidak memakainya, jadi jangan membebani memori di sana.
  let engineStarted = false;
  const startEngine = async () => {
    if (engineStarted) return;
    engineStarted = true;
    if (engineMode === 'browser') {
      registerServiceWorker();
      warmUpEngine().catch(() => {});
    }
    try {
      const [mats, locs] = await Promise.all([engine.listMaterials(), engine.listLocations()]);
      setState({
        serverMaterialsCatalog: mats,
        materials: getMergedCatalog(mats),
        locations: locs,
      });
    } catch {
      // Catalogs will retry naturally when backend is reachable
    }
  };
  const onLanding = (st) => st.step === 'home' || st.step === 'learn';
  if (!onLanding(getState())) await startEngine();
  else subscribe((st) => { if (!engineStarted && !onLanding(st)) startEngine(); });
}

/** Fase 5b: cache the in-browser engine for later visits (production builds only). */
function registerServiceWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const reg = () => navigator.serviceWorker.register(new URL('sw.js', document.baseURI)).catch(() => {});
  if (document.readyState === 'complete') reg();
  else window.addEventListener('load', reg, { once: true });
}

bootstrap();
