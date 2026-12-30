import { useEffect, useEffectEvent, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import {
  deviceKeyFor,
  normalizeDeviceDisplayPrefs,
  resolveEffectiveTouchMode,
  updateDeviceDisplayPrefs,
  type ConnectionTarget,
  type DeviceDisplayPrefs,
  type SavedDevice,
} from '../lib/devices';
import {
  computeZoomCommitPatch,
  DISPLAY_PREFS_STORAGE_KEY,
  extractDeviceDisplayPrefs,
  loadDisplayPrefs,
  omitDeviceDisplayPrefs,
  persistDisplayPrefs,
  resolveEffectiveDisplayPrefs,
  type DefaultViewStyle,
  type DisplayPrefs,
} from '../lib/displayPrefs';
import type { ViewMode } from '../lib/mapping';
import type { ClientMessage, QualityLevel } from '../lib/protocol';
import type { ConnectionPhase } from '../types';

export const ZOOM_SAVE_DELAY_MS = 400;

export interface SessionPrefsActions {
  setViewMode: (mode: ViewMode) => void;
  setZoom: (zoom: number) => void;
  setPan: (pan: { panX: number; panY: number }) => void;
  getLayout: () => { w: number; h: number; remoteW: number; remoteH: number };
  isSoftKeyboardOpen: () => boolean;
  hideSoftKeyboard: () => void;
  resetSessionKeyboard: () => void;
  resetSessionPointer: () => void;
  cancelClipboardRead: () => void;
}

interface UseSessionDevicePrefsOptions {
  phase: ConnectionPhase;
  phaseRef: RefObject<ConnectionPhase>;
  liveTarget?: ConnectionTarget;
  devices: SavedDevice[];
  devicesRef: RefObject<SavedDevice[]>;
  setDevices: Dispatch<SetStateAction<SavedDevice[]>>;
  globalDisplayPrefs: DisplayPrefs;
  setGlobalDisplayPrefs: (prefs: DisplayPrefs) => void;
  displayPrefsRef: RefObject<DisplayPrefs>;
  useTouchDefaults: boolean;
  defaultTouchMode: boolean;
  setDefaultTouchMode: Dispatch<SetStateAction<boolean>>;
  setQuality: Dispatch<SetStateAction<QualityLevel>>;
  setTargetFps: Dispatch<SetStateAction<number>>;
  send: (message: ClientMessage) => void;
  canFollowWindow?: () => boolean;
  actionsRef: RefObject<SessionPrefsActions | null>;
}

type PendingPrefs = { key: string; patch: DeviceDisplayPrefs };

function devicePrefsFor(devices: SavedDevice[], pending: PendingPrefs | null, key: string | null) {
  if (!key) return;
  const prefs = devices.find(device => device.key === key)?.prefs;
  return pending?.key === key ? { ...prefs, ...pending.patch } : prefs;
}

function hasQualityPatch(patch: Partial<DisplayPrefs>): boolean {
  return (
    patch.qualityPreset !== undefined ||
    patch.customBitrate !== undefined ||
    patch.targetFps !== undefined ||
    patch.codec !== undefined ||
    patch.trueColor !== undefined
  );
}

function qualityChanged(prev: DisplayPrefs, next: DisplayPrefs): boolean {
  const prevCustom = prev.qualityPreset === 'custom' ? prev.customBitrate : undefined;
  const nextCustom = next.qualityPreset === 'custom' ? next.customBitrate : undefined;
  return (
    prev.qualityPreset !== next.qualityPreset ||
    prevCustom !== nextCustom ||
    prev.targetFps !== next.targetFps ||
    prev.codec !== next.codec ||
    prev.trueColor !== next.trueColor
  );
}

export function useSessionDevicePrefs({
  phase,
  phaseRef,
  liveTarget,
  devices,
  devicesRef,
  setDevices,
  globalDisplayPrefs,
  setGlobalDisplayPrefs,
  displayPrefsRef,
  useTouchDefaults,
  defaultTouchMode,
  setDefaultTouchMode,
  setQuality,
  setTargetFps,
  send,
  canFollowWindow,
  actionsRef,
}: UseSessionDevicePrefsOptions) {
  const [pendingPrefs, setPendingPrefs] = useState<PendingPrefs | null>(null);
  const pendingPrefsRef = useRef<PendingPrefs | null>(null);
  const zoomSaveTimerRef = useRef<number | null>(null);
  const pendingZoomRef = useRef<PendingPrefs | null>(null);

  const liveDeviceKey = phase === 'live' && liveTarget ? deviceKeyFor(liveTarget) : null;
  const activeDevicePrefs = devicePrefsFor(devices, pendingPrefs, liveDeviceKey);
  const effectiveDisplayPrefs = resolveEffectiveDisplayPrefs(globalDisplayPrefs, activeDevicePrefs);
  const effectiveTouchMode = resolveEffectiveTouchMode(defaultTouchMode, activeDevicePrefs);

  const liveDeviceKeyRef = useRef<string | null>(liveDeviceKey);
  liveDeviceKeyRef.current = liveDeviceKey;
  const effectiveTouchModeRef = useRef(effectiveTouchMode);
  effectiveTouchModeRef.current = effectiveTouchMode;

  function getDevicePrefs(key: string | null) {
    return devicePrefsFor(devicesRef.current, pendingPrefsRef.current, key);
  }

  function clearSessionPrefs() {
    pendingPrefsRef.current = null;
    setPendingPrefs(null);
  }

  const saveDevicePrefs = (key: string, patch?: DeviceDisplayPrefs) => {
    const pending = pendingPrefsRef.current;
    const merged = pending?.key === key ? { ...pending.patch, ...patch } : patch;
    if (!merged) return;
    if (devicesRef.current.some(device => device.key === key)) {
      if (pending?.key === key) clearSessionPrefs();
      setDevices(prev => updateDeviceDisplayPrefs(prev, key, merged));
      return;
    }
    if (!patch) return;
    const normalized = normalizeDeviceDisplayPrefs(merged);
    if (!normalized) return;
    pendingPrefsRef.current = { key, patch: normalized };
    setPendingPrefs(pendingPrefsRef.current);
  };

  function cancelZoomSave() {
    if (zoomSaveTimerRef.current !== null) {
      window.clearTimeout(zoomSaveTimerRef.current);
      zoomSaveTimerRef.current = null;
    }
    pendingZoomRef.current = null;
  }

  const flushZoomSave = () => {
    const pending = pendingZoomRef.current;
    cancelZoomSave();
    if (pending) saveDevicePrefs(pending.key, pending.patch);
  };

  const scheduleZoomSave = (nextMode: ViewMode, nextZoom: number) => {
    const targetKey = liveDeviceKeyRef.current;
    if (phaseRef.current !== 'live' || !targetKey) return;
    const patch = computeZoomCommitPatch(nextMode, nextZoom);
    if (!patch) return;
    if (zoomSaveTimerRef.current !== null) {
      window.clearTimeout(zoomSaveTimerRef.current);
    }
    pendingZoomRef.current = { key: targetKey, patch };
    zoomSaveTimerRef.current = window.setTimeout(() => {
      zoomSaveTimerRef.current = null;
      const pending = pendingZoomRef.current;
      pendingZoomRef.current = null;
      if (!pending || pending.key !== liveDeviceKeyRef.current || phaseRef.current !== 'live') return;
      saveDevicePrefs(pending.key, pending.patch);
    }, ZOOM_SAVE_DELAY_MS);
  };

  useEffect(() => cancelZoomSave, [liveDeviceKey]);

  const applyViewStyle = (style: DefaultViewStyle) => {
    cancelZoomSave();
    const actions = actionsRef.current;
    if (!actions) return;
    actions.setViewMode(style);
    actions.setZoom(1);
    if (style === 'fit') {
      actions.setPan({ panX: 0, panY: 0 });
    } else {
      const { w, h, remoteW, remoteH } = actions.getLayout();
      actions.setPan({
        panX: (w - remoteW) / 2,
        panY: (h - remoteH) / 2,
      });
    }
  };

  const setSessionViewStyle = (style: DefaultViewStyle) => {
    applyViewStyle(style);
    const targetKey = liveDeviceKeyRef.current;
    if (targetKey) saveDevicePrefs(targetKey, { viewStyle: style, zoom: 1 });
    return style;
  };

  const resetZoom = () => setSessionViewStyle('fit');

  const toggleViewMode = (mode: ViewMode) => setSessionViewStyle(mode === 'fit' ? 'original' : 'fit');

  const applyQualityChange = (nextEffective: DisplayPrefs) => {
    const nextQ = nextEffective.qualityPreset;
    const nextFps = nextEffective.targetFps;
    setQuality(nextQ);
    setTargetFps(nextFps);
    send({
      type: 'quality',
      quality: nextQ,
      customQuality: nextQ === 'custom' ? nextEffective.customBitrate : undefined,
      fps: nextFps,
      codec: nextEffective.codec,
      trueColor: nextEffective.trueColor,
    });
  };

  const applyGlobalPatch = (patch: Partial<DisplayPrefs>) => {
    const prevGlobal = displayPrefsRef.current;
    const nextGlobal: DisplayPrefs = { ...prevGlobal, ...patch };
    const actions = actionsRef.current;
    if (patch.useRemoteIme !== undefined && patch.useRemoteIme !== prevGlobal.useRemoteIme) {
      actions?.resetSessionKeyboard();
    }
    const enteringViewOnly = nextGlobal.viewOnly && !prevGlobal.viewOnly;
    if (enteringViewOnly) actions?.resetSessionPointer();
    if (enteringViewOnly || (!nextGlobal.clipboardSyncEnabled && prevGlobal.clipboardSyncEnabled)) {
      actions?.cancelClipboardRead();
    }
    displayPrefsRef.current = nextGlobal;
    setGlobalDisplayPrefs(nextGlobal);
    if (patch.viewOnly && actions?.isSoftKeyboardOpen()) actions.hideSoftKeyboard();
    return nextGlobal;
  };

  const writeGlobalPatch = (patch: Partial<DisplayPrefs>) => {
    persistDisplayPrefs(patch, useTouchDefaults);
    return applyGlobalPatch(patch);
  };

  const deferredRefresh = useRef(false);
  const refreshDisplayPrefs = useEffectEvent(() => {
    const latest = loadDisplayPrefs(useTouchDefaults);
    deferredRefresh.current = phaseRef.current !== 'idle';
    if (!deferredRefresh.current) {
      applyGlobalPatch(latest);
      return;
    }
    // Another window can restrict an open session, never grant it input or clipboard access.
    const current = displayPrefsRef.current;
    applyGlobalPatch({
      viewOnly: current.viewOnly || latest.viewOnly,
      clipboardSyncEnabled: current.clipboardSyncEnabled && latest.clipboardSyncEnabled,
    });
  });
  const idle = phase === 'idle';
  useEffect(() => {
    if (idle && deferredRefresh.current) refreshDisplayPrefs();
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (event.key === null || event.key === DISPLAY_PREFS_STORAGE_KEY) refreshDisplayPrefs();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [idle]);

  const updateActivePrefs = (patch: Partial<DisplayPrefs>) => {
    const targetKey = liveDeviceKeyRef.current;
    const prevGlobal = displayPrefsRef.current;
    const currentDevicePrefs = getDevicePrefs(targetKey);
    const effectiveMerged = { ...resolveEffectiveDisplayPrefs(prevGlobal, currentDevicePrefs), ...patch };

    if (targetKey) {
      const globalPatch = omitDeviceDisplayPrefs(patch);
      if (Object.keys(globalPatch).length > 0) writeGlobalPatch(globalPatch);
      const devicePatch = extractDeviceDisplayPrefs(patch);
      if (Object.keys(devicePatch).length > 0) saveDevicePrefs(targetKey, devicePatch);
    } else {
      writeGlobalPatch(patch);
    }
    if (patch.viewStyle) applyViewStyle(patch.viewStyle);
    if (hasQualityPatch(patch)) applyQualityChange(effectiveMerged);
    if (patch.followWindow !== undefined && patch.followWindow !== prevGlobal.followWindow && canFollowWindow?.()) {
      send({ type: 'followWindow', enabled: patch.followWindow });
    }
  };

  const updateGlobalDefaults = (patch: Partial<DisplayPrefs>) => {
    const targetKey = liveDeviceKeyRef.current;
    const currentDevicePrefs = getDevicePrefs(targetKey);
    const prevGlobal = displayPrefsRef.current;
    const prevEffective = resolveEffectiveDisplayPrefs(prevGlobal, currentDevicePrefs);
    const nextGlobal = writeGlobalPatch(patch);
    const nextEffective = resolveEffectiveDisplayPrefs(nextGlobal, currentDevicePrefs);

    if (patch.followWindow !== undefined && patch.followWindow !== prevGlobal.followWindow && canFollowWindow?.()) {
      send({ type: 'followWindow', enabled: patch.followWindow });
    }

    if (!targetKey) {
      if (patch.viewStyle) applyViewStyle(patch.viewStyle);
      if (hasQualityPatch(patch)) applyQualityChange(nextEffective);
      return;
    }

    // Never overwrite the live device's own overrides from global Settings.
    if (patch.viewStyle && currentDevicePrefs?.viewStyle === undefined && currentDevicePrefs?.zoom === undefined) {
      applyViewStyle(patch.viewStyle);
    }
    if (qualityChanged(prevEffective, nextEffective)) {
      applyQualityChange(nextEffective);
    }
  };

  const setSessionTouchMode: Dispatch<SetStateAction<boolean>> = (next) => {
    const targetKey = liveDeviceKeyRef.current;
    if (!targetKey) {
      setDefaultTouchMode(next);
      return;
    }
    const value = typeof next === 'function' ? next(effectiveTouchModeRef.current) : next;
    effectiveTouchModeRef.current = value;
    saveDevicePrefs(targetKey, { touchMode: value });
  };

  const toggleTouchMode = () => {
    setSessionTouchMode(!effectiveTouchModeRef.current);
  };

  return {
    liveDeviceKey,
    activeDevicePrefs,
    effectiveDisplayPrefs,
    effectiveTouchMode,
    zoomSaveTimerRef,
    pendingZoomRef,
    scheduleZoomSave,
    cancelZoomSave,
    flushZoomSave,
    getDevicePrefs,
    clearSessionPrefs,
    saveDevicePrefs,
    updateActivePrefs,
    updateGlobalDefaults,
    applyViewStyle,
    resetZoom,
    toggleViewMode,
    setSessionTouchMode,
    toggleTouchMode,
  };
}
