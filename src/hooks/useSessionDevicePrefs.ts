import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import {
  deviceKeyFor,
  resolveEffectiveTouchMode,
  updateDeviceDisplayPrefs,
  type ConnectionTarget,
  type DeviceDisplayPrefs,
  type SavedDevice,
} from '../lib/devices';
import {
  computeZoomCommitPatch,
  extractDeviceDisplayPrefs,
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
  setGlobalDisplayPrefs: Dispatch<SetStateAction<DisplayPrefs>>;
  displayPrefsRef: RefObject<DisplayPrefs>;
  defaultTouchMode: boolean;
  setDefaultTouchMode: Dispatch<SetStateAction<boolean>>;
  setQuality: Dispatch<SetStateAction<QualityLevel>>;
  setTargetFps: Dispatch<SetStateAction<number>>;
  send: (message: ClientMessage) => void;
  actionsRef: RefObject<SessionPrefsActions | null>;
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

/**
 * Owns the two-layer preference model (global defaults vs per-device overrides)
 * and the debounced per-device zoom persistence timer for the active session.
 */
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
  defaultTouchMode,
  setDefaultTouchMode,
  setQuality,
  setTargetFps,
  send,
  actionsRef,
}: UseSessionDevicePrefsOptions) {
  const [sessionTouchFallback, setSessionTouchFallback] = useState<{ key: string; value: boolean } | null>(null);
  const pendingTouchFallbackRef = useRef<{ key: string; value: boolean } | null>(null);
  const zoomSaveTimerRef = useRef<number | null>(null);
  const pendingZoomRef = useRef<{ key: string; patch: DeviceDisplayPrefs } | null>(null);

  const liveDeviceKey = phase === 'live' && liveTarget ? deviceKeyFor(liveTarget) : null;
  const activeDevicePrefs = liveDeviceKey
    ? devices.find((device) => device.key === liveDeviceKey)?.prefs
    : undefined;
  const effectiveDisplayPrefs = resolveEffectiveDisplayPrefs(globalDisplayPrefs, activeDevicePrefs);
  const effectiveTouchMode =
    liveDeviceKey && activeDevicePrefs?.touchMode === undefined && sessionTouchFallback?.key === liveDeviceKey
      ? sessionTouchFallback.value
      : resolveEffectiveTouchMode(defaultTouchMode, activeDevicePrefs);

  const liveDeviceKeyRef = useRef<string | null>(liveDeviceKey);
  liveDeviceKeyRef.current = liveDeviceKey;
  const effectiveTouchModeRef = useRef(effectiveTouchMode);
  effectiveTouchModeRef.current = effectiveTouchMode;

  const cancelZoomSave = useCallback(() => {
    if (zoomSaveTimerRef.current !== null) {
      window.clearTimeout(zoomSaveTimerRef.current);
      zoomSaveTimerRef.current = null;
    }
    pendingZoomRef.current = null;
  }, []);

  const flushZoomSave = () => {
    const pending = pendingZoomRef.current;
    if (zoomSaveTimerRef.current !== null) {
      window.clearTimeout(zoomSaveTimerRef.current);
      zoomSaveTimerRef.current = null;
    }
    pendingZoomRef.current = null;
    if (!pending) return;
    setDevices((prev) => updateDeviceDisplayPrefs(prev, pending.key, pending.patch));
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
      setDevices((prev) => updateDeviceDisplayPrefs(prev, pending.key, pending.patch));
    }, ZOOM_SAVE_DELAY_MS);
  };

  // Cancel any pending debounced zoom write on device switch or unmount.
  useEffect(() => cancelZoomSave, [liveDeviceKey, cancelZoomSave]);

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

  const resetZoom = () => {
    applyViewStyle('fit');
    const targetKey = liveDeviceKeyRef.current;
    if (targetKey) {
      setDevices((prev) => updateDeviceDisplayPrefs(prev, targetKey, { viewStyle: 'fit', zoom: 1 }));
    }
  };

  const toggleViewMode = (currentViewMode: ViewMode): DefaultViewStyle => {
    if (currentViewMode === 'fit') {
      applyViewStyle('original');
      const targetKey = liveDeviceKeyRef.current;
      if (targetKey) {
        setDevices((prev) => updateDeviceDisplayPrefs(prev, targetKey, { viewStyle: 'original', zoom: 1 }));
      }
      return 'original';
    }
    resetZoom();
    return 'fit';
  };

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

  const writeGlobalPatch = (patch: Partial<DisplayPrefs>) => {
    const prevGlobal = displayPrefsRef.current;
    const nextGlobal: DisplayPrefs = { ...prevGlobal, ...patch };
    const actions = actionsRef.current;
    if (patch.useRemoteIme !== undefined && patch.useRemoteIme !== prevGlobal.useRemoteIme) {
      actions?.resetSessionKeyboard();
    }
    if (patch.viewOnly && !prevGlobal.viewOnly) {
      actions?.resetSessionPointer();
      actions?.cancelClipboardRead();
    }
    displayPrefsRef.current = nextGlobal;
    setGlobalDisplayPrefs(nextGlobal);
    persistDisplayPrefs(nextGlobal);
    if (patch.viewOnly && actions?.isSoftKeyboardOpen()) actions.hideSoftKeyboard();
    if (patch.lockAfterSessionEnd !== undefined) {
      send({ type: 'lockAfterSessionEnd', enabled: nextGlobal.lockAfterSessionEnd });
    }
    return nextGlobal;
  };

  const updateActivePrefs = (patch: Partial<DisplayPrefs>) => {
    const targetKey = liveDeviceKeyRef.current;
    const prevGlobal = displayPrefsRef.current;
    const currentDevicePrefs = targetKey
      ? devicesRef.current.find((device) => device.key === targetKey)?.prefs
      : undefined;
    const effectiveMerged = { ...resolveEffectiveDisplayPrefs(prevGlobal, currentDevicePrefs), ...patch };

    if (!targetKey) {
      writeGlobalPatch(patch);
      if (patch.viewStyle) applyViewStyle(patch.viewStyle);
      if (hasQualityPatch(patch)) applyQualityChange(effectiveMerged);
      return;
    }

    const globalPatch = omitDeviceDisplayPrefs(patch);
    if (Object.keys(globalPatch).length > 0) {
      writeGlobalPatch(globalPatch);
    }
    const devicePatch = extractDeviceDisplayPrefs(patch);
    if (Object.keys(devicePatch).length > 0) {
      setDevices((prev) => updateDeviceDisplayPrefs(prev, targetKey, devicePatch));
    }
    if (patch.viewStyle) applyViewStyle(patch.viewStyle);
    if (hasQualityPatch(patch)) applyQualityChange(effectiveMerged);
  };

  const updateGlobalDefaults = (patch: Partial<DisplayPrefs>) => {
    const targetKey = liveDeviceKeyRef.current;
    const currentDevicePrefs = targetKey
      ? devicesRef.current.find((device) => device.key === targetKey)?.prefs
      : undefined;
    const prevEffective = resolveEffectiveDisplayPrefs(displayPrefsRef.current, currentDevicePrefs);
    const nextGlobal = writeGlobalPatch(patch);
    const nextEffective = resolveEffectiveDisplayPrefs(nextGlobal, currentDevicePrefs);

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

  const clearSessionTouchFallback = useCallback(() => {
    pendingTouchFallbackRef.current = null;
    setSessionTouchFallback((prev) => (prev ? null : prev));
  }, []);

  const flushPendingTouchMode = useCallback((key: string) => {
    const pending = pendingTouchFallbackRef.current;
    if (!pending || pending.key !== key) return;
    if (!devicesRef.current.some((device) => device.key === key)) return;
    pendingTouchFallbackRef.current = null;
    setSessionTouchFallback((prev) => (prev?.key === key ? null : prev));
    setDevices((prev) => updateDeviceDisplayPrefs(prev, key, { touchMode: pending.value }));
  }, [devicesRef, setDevices]);

  const setSessionTouchMode: Dispatch<SetStateAction<boolean>> = (next) => {
    const targetKey = liveDeviceKeyRef.current;
    if (!targetKey) {
      setDefaultTouchMode(next);
      return;
    }
    const value = typeof next === 'function' ? next(effectiveTouchModeRef.current) : next;
    effectiveTouchModeRef.current = value;
    const exists = devicesRef.current.some((device) => device.key === targetKey);
    if (exists) {
      pendingTouchFallbackRef.current = null;
      setSessionTouchFallback((prev) => (prev ? null : prev));
      setDevices((prev) => updateDeviceDisplayPrefs(prev, targetKey, { touchMode: value }));
    } else {
      pendingTouchFallbackRef.current = { key: targetKey, value };
      setSessionTouchFallback({ key: targetKey, value });
    }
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
    clearSessionTouchFallback,
    flushPendingTouchMode,
    updateActivePrefs,
    updateGlobalDefaults,
    applyViewStyle,
    resetZoom,
    toggleViewMode,
    setSessionTouchMode,
    toggleTouchMode,
  };
}
