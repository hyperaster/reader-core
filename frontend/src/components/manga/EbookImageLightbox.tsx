import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CloseRedButton } from '../endfield';
import { TouchVelocityTracker, startTouchInertia, type InertiaHandle } from '../../utils/touchInertia';

export interface EbookLightboxImage {
  src: string;
  alt?: string;
}

export interface EbookImageLightboxProps {
  images: EbookLightboxImage[];
  startIdx: number;
  onClose: () => void;
}

type EbookLightboxViewMode = 'fit' | 'fillWidth' | 'original';
type EbookLightboxLoadState = 'loading' | 'ready' | 'error';

interface PanPoint {
  x: number;
  y: number;
}

interface LightboxMetrics {
  stageW: number;
  stageH: number;
  natW: number;
  natH: number;
  mode: EbookLightboxViewMode;
}

interface LightboxBounds {
  width: number | null;
  height: number | null;
  maxX: number;
  maxY: number;
}

interface PanDragState {
  active: boolean;
  startX: number;
  startY: number;
  baseX: number;
  baseY: number;
  moved: boolean;
}

interface TouchGestureState {
  mode: 'none' | 'pan' | 'pinch';
  startX: number;
  startY: number;
  baseX: number;
  baseY: number;
  moved: boolean;
  startedOnImage: boolean;
  pinchStartDist: number;
  pinchStartZoom: number;
  pinchStartPanX: number;
  pinchStartPanY: number;
  pinchMidX: number;
  pinchMidY: number;
  lastTapTime: number;
  lastTapX: number;
  lastTapY: number;
}

const MIN_ZOOM = 25;
const MAX_ZOOM = 400;
const ZOOM_STEP = 25;
const WHEEL_SWITCH_THRESHOLD = 65;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function normalizeIndex(idx: number, total: number): number {
  if (total <= 0) return 0;
  return ((Math.round(idx) % total) + total) % total;
}

function hasQuarterTurn(deg: number): boolean {
  return Math.abs(((deg % 180) + 180) % 180) === 90;
}

function computeBounds(metrics: LightboxMetrics, zoomPct: number, rotateDeg: number): LightboxBounds {
  const { stageW, stageH, natW, natH, mode } = metrics;
  if (stageW <= 0 || stageH <= 0 || natW <= 0 || natH <= 0) {
    return { width: null, height: null, maxX: 0, maxY: 0 };
  }
  let baseScale = 1;
  if (mode === 'fit') baseScale = Math.min(1, stageW / natW, stageH / natH);
  else if (mode === 'fillWidth') baseScale = stageW / natW;
  const factor = zoomPct / 100;
  const width = natW * baseScale * factor;
  const height = natH * baseScale * factor;
  const rotated = hasQuarterTurn(rotateDeg);
  const boxW = rotated ? height : width;
  const boxH = rotated ? width : height;
  return {
    width,
    height,
    maxX: Math.max(0, (boxW - stageW) / 2),
    maxY: Math.max(0, (boxH - stageH) / 2),
  };
}

function clampPan(pan: PanPoint, maxX: number, maxY: number): PanPoint {
  return {
    x: maxX <= 0.5 ? 0 : clamp(pan.x, -maxX, maxX),
    y: maxY <= 0.5 ? 0 : clamp(pan.y, -maxY, maxY),
  };
}

export function EbookImageLightbox({ images, startIdx, onClose }: EbookImageLightboxProps) {
  const total = images.length;
  const initialIdx = normalizeIndex(startIdx, total);

  const [idx, setIdx] = useState(initialIdx);
  const [viewMode, setViewMode] = useState<EbookLightboxViewMode>('fit');
  const [zoom, setZoom] = useState(100);
  const [rotate, setRotate] = useState(0);
  const [flipX, setFlipX] = useState(false);
  const [pan, setPan] = useState<PanPoint>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [pinching, setPinching] = useState(false);
  const [loadState, setLoadState] = useState<EbookLightboxLoadState>('loading');
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const [retrySeq, setRetrySeq] = useState(0);

  const idxRef = useRef(idx);
  const zoomRef = useRef(zoom);
  const rotateRef = useRef(rotate);
  const flipXRef = useRef(flipX);
  const panRef = useRef(pan);
  idxRef.current = idx;
  zoomRef.current = zoom;
  rotateRef.current = rotate;
  flipXRef.current = flipX;
  panRef.current = pan;

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const wheelAccumRef = useRef(0);
  const wheelTimerRef = useRef<number | null>(null);
  const suppressClickUntilRef = useRef(0);
  const lastTouchZoomAtRef = useRef(0);
  const prevStartRef = useRef(startIdx);
  const prevLenRef = useRef(images.length);
  const velocityTrackerRef = useRef<TouchVelocityTracker | null>(null);
  if (!velocityTrackerRef.current) {
    velocityTrackerRef.current = new TouchVelocityTracker();
  }
  const inertiaRef = useRef<InertiaHandle | null>(null);

  const cancelInertia = useCallback(() => {
    inertiaRef.current?.cancel();
    inertiaRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      inertiaRef.current?.cancel();
      inertiaRef.current = null;
    };
  }, []);

  const panDragRef = useRef<PanDragState>({
    active: false,
    startX: 0,
    startY: 0,
    baseX: 0,
    baseY: 0,
    moved: false,
  });
  const touchRef = useRef<TouchGestureState>({
    mode: 'none',
    startX: 0,
    startY: 0,
    baseX: 0,
    baseY: 0,
    moved: false,
    startedOnImage: false,
    pinchStartDist: 0,
    pinchStartZoom: 100,
    pinchStartPanX: 0,
    pinchStartPanY: 0,
    pinchMidX: 0,
    pinchMidY: 0,
    lastTapTime: 0,
    lastTapX: 0,
    lastTapY: 0,
  });

  const current = total > 0 ? images[idx] || images[0] : null;

  const metrics = useMemo<LightboxMetrics>(
    () => ({
      stageW: stageSize.w,
      stageH: stageSize.h,
      natW: naturalSize?.w ?? 0,
      natH: naturalSize?.h ?? 0,
      mode: viewMode,
    }),
    [stageSize.w, stageSize.h, naturalSize?.w, naturalSize?.h, viewMode],
  );
  const metricsRef = useRef(metrics);
  metricsRef.current = metrics;

  const bounds = useMemo(
    () => computeBounds(metrics, zoom, rotate),
    [metrics, zoom, rotate],
  );
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;

  const clearWheelAccum = useCallback(() => {
    wheelAccumRef.current = 0;
    if (wheelTimerRef.current !== null) {
      window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = null;
    }
  }, []);

  const resetImageTransform = useCallback(() => {
    cancelInertia();
    zoomRef.current = 100;
    rotateRef.current = 0;
    flipXRef.current = false;
    panRef.current = { x: 0, y: 0 };
    setZoom(100);
    setRotate(0);
    setFlipX(false);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    setPinching(false);
    panDragRef.current.active = false;
    touchRef.current.mode = 'none';
  }, []);

  const switchImage = useCallback(
    (nextRaw: number) => {
      if (images.length <= 1) return;
      const next = normalizeIndex(nextRaw, images.length);
      idxRef.current = next;
      setIdx(next);
      clearWheelAccum();
      resetImageTransform();
      setLoadState('loading');
      setNaturalSize(null);
      setRetrySeq(0);
    },
    [clearWheelAccum, images.length, resetImageTransform],
  );

  const applyZoom = useCallback((nextRaw: number) => {
    const next = clamp(Math.round(nextRaw), MIN_ZOOM, MAX_ZOOM);
    const nextBounds = computeBounds(metricsRef.current, next, rotateRef.current);
    const nextPan = clampPan(panRef.current, nextBounds.maxX, nextBounds.maxY);
    zoomRef.current = next;
    panRef.current = nextPan;
    setZoom(next);
    setPan(nextPan);
  }, []);

  const stepZoom = useCallback(
    (dir: 1 | -1) => {
      const cur = zoomRef.current;
      const snapped =
        dir > 0
          ? Math.floor(cur / ZOOM_STEP) * ZOOM_STEP + ZOOM_STEP
          : Math.ceil(cur / ZOOM_STEP) * ZOOM_STEP - ZOOM_STEP;
      applyZoom(snapped);
    },
    [applyZoom],
  );

  const changeViewMode = useCallback((nextMode: EbookLightboxViewMode) => {
    setViewMode(nextMode);
    zoomRef.current = 100;
    panRef.current = { x: 0, y: 0 };
    setZoom(100);
    setPan({ x: 0, y: 0 });
  }, []);

  const rotateBy = useCallback((delta: number) => {
    const nextRotate = rotateRef.current + delta;
    const nextBounds = computeBounds(metricsRef.current, zoomRef.current, nextRotate);
    const nextPan = clampPan(panRef.current, nextBounds.maxX, nextBounds.maxY);
    rotateRef.current = nextRotate;
    panRef.current = nextPan;
    setRotate(nextRotate);
    setPan(nextPan);
  }, []);

  const toggleFlip = useCallback(() => {
    const next = !flipXRef.current;
    flipXRef.current = next;
    setFlipX(next);
  }, []);

  const triggerSmartZoom = useCallback((clientX: number, clientY: number) => {
    cancelInertia();
    const stage = stageRef.current;
    if (!stage) return;
    const curZoom = zoomRef.current;
    if (curZoom > 100) {
      zoomRef.current = 100;
      panRef.current = { x: 0, y: 0 };
      setZoom(100);
      setPan({ x: 0, y: 0 });
      return;
    }
    const targetZoom = 200;
    const rect = stage.getBoundingClientRect();
    const cx = clientX - (rect.left + rect.width / 2);
    const cy = clientY - (rect.top + rect.height / 2);
    const nextBounds = computeBounds(metricsRef.current, targetZoom, rotateRef.current);
    const curPan = panRef.current;
    const factor = targetZoom / Math.max(1, curZoom);
    const nextPan = clampPan(
      {
        x: cx - (cx - curPan.x) * factor,
        y: cy - (cy - curPan.y) * factor,
      },
      nextBounds.maxX,
      nextBounds.maxY,
    );
    zoomRef.current = targetZoom;
    panRef.current = nextPan;
    setZoom(targetZoom);
    setPan(nextPan);
  }, []);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => {
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      setStageSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  useEffect(() => {
    const nextPan = clampPan(panRef.current, bounds.maxX, bounds.maxY);
    if (nextPan.x !== panRef.current.x || nextPan.y !== panRef.current.y) {
      panRef.current = nextPan;
      setPan(nextPan);
    }
  }, [bounds.maxX, bounds.maxY]);

  useEffect(() => {
    if (prevStartRef.current === startIdx && prevLenRef.current === images.length) return;
    prevStartRef.current = startIdx;
    prevLenRef.current = images.length;
    const next = normalizeIndex(startIdx, images.length);
    idxRef.current = next;
    setIdx(next);
    resetImageTransform();
    setLoadState('loading');
    setNaturalSize(null);
    setRetrySeq(0);
  }, [images.length, resetImageTransform, startIdx]);

  // Non-passive wheel: Ctrl/Meta zooms in 25% steps; plain wheel always switches and never scrolls.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        clearWheelAccum();
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        if (Math.abs(delta) >= 1) stepZoom(delta < 0 ? 1 : -1);
        return;
      }
      if (images.length <= 1) return;
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (Math.abs(delta) < 1) return;
      if (e.deltaMode !== 0 || Math.abs(delta) >= 50) {
        clearWheelAccum();
        switchImage(idxRef.current + (delta > 0 ? 1 : -1));
        return;
      }
      if ((delta > 0 && wheelAccumRef.current < 0) || (delta < 0 && wheelAccumRef.current > 0)) {
        wheelAccumRef.current = 0;
      }
      wheelAccumRef.current += delta;
      if (Math.abs(wheelAccumRef.current) >= WHEEL_SWITCH_THRESHOLD) {
        const dir = wheelAccumRef.current > 0 ? 1 : -1;
        clearWheelAccum();
        switchImage(idxRef.current + dir);
        return;
      }
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null;
        wheelAccumRef.current = 0;
      }, 220);
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      root.removeEventListener('wheel', onWheel);
      clearWheelAccum();
    };
  }, [clearWheelAccum, images.length, stepZoom, switchImage]);

  // Keyboard shortcuts (capture + immediate stop so the EPUB reader never reacts underneath).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key;
      if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
        return;
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (images.length > 1) switchImage(idxRef.current + (key === 'ArrowRight' ? 1 : -1));
        return;
      }
      if (key === '+' || key === '=') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        stepZoom(1);
        return;
      }
      if (key === '-' || key === '_') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        stepZoom(-1);
        return;
      }
      if (key === 'r' || key === 'R') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        rotateBy(90);
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [images.length, onClose, rotateBy, stepZoom, switchImage]);

  // Mouse drag panning with strict bounds clamping (no wheel panning).
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = panDragRef.current;
      if (!drag.active) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 5) {
        drag.moved = true;
        suppressClickUntilRef.current = Date.now() + 260;
      }
      if (!drag.moved) return;
      const b = boundsRef.current;
      const nextPan = clampPan({ x: drag.baseX + dx, y: drag.baseY + dy }, b.maxX, b.maxY);
      panRef.current = nextPan;
      setPan(nextPan);
    };
    const onUp = () => {
      const drag = panDragRef.current;
      if (!drag.active) return;
      drag.active = false;
      if (drag.moved) suppressClickUntilRef.current = Date.now() + 260;
      setDragging(false);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  // Non-passive touch move blocker for custom pinch / pan gestures.
  useEffect(() => {
    if (total <= 0) return;
    const stage = stageRef.current;
    if (!stage) return;
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length >= 1) e.preventDefault();
    };
    stage.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => stage.removeEventListener('touchmove', onTouchMove);
  }, [total]);

  const handleStageMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element | null)?.closest('button')) return;
    panDragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      baseX: panRef.current.x,
      baseY: panRef.current.y,
      moved: false,
    };
    setDragging(true);
  };

  const handleStageDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as Element | null)?.closest('button')) return;
    if (Date.now() < suppressClickUntilRef.current) return;
    if (Date.now() - lastTouchZoomAtRef.current < 500) return;
    triggerSmartZoom(e.clientX, e.clientY);
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() < suppressClickUntilRef.current) return;
    if (e.target === e.currentTarget) onClose();
  };

  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if ((e.target as Element | null)?.closest('button')) return;
    const gesture = touchRef.current;
    gesture.startedOnImage = Boolean((e.target as Element | null)?.closest('img'));
    if (e.touches.length === 2) {
      cancelInertia();
      const a = e.touches[0];
      const b = e.touches[1];
      gesture.mode = 'pinch';
      gesture.moved = true;
      gesture.pinchStartDist = Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
      gesture.pinchStartZoom = zoomRef.current;
      gesture.pinchStartPanX = panRef.current.x;
      gesture.pinchStartPanY = panRef.current.y;
      gesture.pinchMidX = (a.clientX + b.clientX) / 2;
      gesture.pinchMidY = (a.clientY + b.clientY) / 2;
      gesture.lastTapTime = 0;
      suppressClickUntilRef.current = Date.now() + 500;
      setPinching(true);
      setDragging(true);
      return;
    }
    if (e.touches.length === 1) {
      cancelInertia();
      const t = e.touches[0];
      velocityTrackerRef.current?.reset(t.clientX, t.clientY);
      gesture.mode = 'pan';
      gesture.startX = t.clientX;
      gesture.startY = t.clientY;
      gesture.baseX = panRef.current.x;
      gesture.baseY = panRef.current.y;
      gesture.moved = false;
      setPinching(false);
      setDragging(true);
    }
  };

  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const gesture = touchRef.current;
    if (gesture.mode === 'pinch' && e.touches.length >= 2) {
      const a = e.touches[0];
      const b = e.touches[1];
      const dist = Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
      const midX = (a.clientX + b.clientX) / 2;
      const midY = (a.clientY + b.clientY) / 2;
      const targetZoom = clamp(
        Math.round(gesture.pinchStartZoom * (dist / gesture.pinchStartDist)),
        MIN_ZOOM,
        MAX_ZOOM,
      );
      const nextBounds = computeBounds(metricsRef.current, targetZoom, rotateRef.current);
      let rawX = gesture.pinchStartPanX + (midX - gesture.pinchMidX);
      let rawY = gesture.pinchStartPanY + (midY - gesture.pinchMidY);
      const stage = stageRef.current;
      if (stage) {
        const rect = stage.getBoundingClientRect();
        const cx = gesture.pinchMidX - (rect.left + rect.width / 2);
        const cy = gesture.pinchMidY - (rect.top + rect.height / 2);
        const ratio = targetZoom / Math.max(1, gesture.pinchStartZoom);
        rawX = cx - (cx - gesture.pinchStartPanX) * ratio + (midX - gesture.pinchMidX);
        rawY = cy - (cy - gesture.pinchStartPanY) * ratio + (midY - gesture.pinchMidY);
      }
      const nextPan = clampPan({ x: rawX, y: rawY }, nextBounds.maxX, nextBounds.maxY);
      zoomRef.current = targetZoom;
      panRef.current = nextPan;
      setZoom(targetZoom);
      setPan(nextPan);
      return;
    }
    if (gesture.mode === 'pan' && e.touches.length === 1) {
      const t = e.touches[0];
      velocityTrackerRef.current?.push(t.clientX, t.clientY);
      const dx = t.clientX - gesture.startX;
      const dy = t.clientY - gesture.startY;
      if (!gesture.moved && Math.hypot(dx, dy) > 5) {
        gesture.moved = true;
        suppressClickUntilRef.current = Date.now() + 350;
      }
      if (!gesture.moved) return;
      const b = boundsRef.current;
      const nextPan = clampPan(
        { x: gesture.baseX + dx, y: gesture.baseY + dy },
        b.maxX,
        b.maxY,
      );
      panRef.current = nextPan;
      setPan(nextPan);
    }
  };

  const onTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const gesture = touchRef.current;
    if (e.touches.length > 0) {
      if (gesture.mode === 'pinch' && e.touches.length === 1) {
        const t = e.touches[0];
        velocityTrackerRef.current?.reset(t.clientX, t.clientY);
        gesture.mode = 'pan';
        gesture.startX = t.clientX;
        gesture.startY = t.clientY;
        gesture.baseX = panRef.current.x;
        gesture.baseY = panRef.current.y;
        gesture.moved = true;
        gesture.startedOnImage = true;
        setPinching(false);
      }
      return;
    }
    if (gesture.mode === 'none') {
      setDragging(false);
      setPinching(false);
      return;
    }
    const wasPinch = gesture.mode === 'pinch';
    const wasMoved = gesture.moved;
    const startedOnImage = gesture.startedOnImage;
    const changed = e.changedTouches[0];
    gesture.mode = 'none';
    gesture.pinchStartDist = 0;
    setDragging(false);
    setPinching(false);
    if (wasPinch) {
      suppressClickUntilRef.current = Date.now() + 400;
      return;
    }
    if (wasMoved) {
      suppressClickUntilRef.current = Date.now() + 300;
      const b = boundsRef.current;
      if (b.maxX > 0.5 || b.maxY > 0.5) {
        const { vx, vy } = velocityTrackerRef.current?.getVelocity() ?? { vx: 0, vy: 0 };
        cancelInertia();
        inertiaRef.current = startTouchInertia({
          vx,
          vy,
          onStep: (dx, dy) => {
            const curBounds = boundsRef.current;
            const prev = panRef.current;
            const next = clampPan(
              { x: prev.x + dx, y: prev.y + dy },
              curBounds.maxX,
              curBounds.maxY,
            );
            if (next.x === prev.x && next.y === prev.y) {
              return false;
            }
            panRef.current = next;
            setPan(next);
            return true;
          },
          onEnd: () => {
            inertiaRef.current = null;
          },
        });
      }
      return;
    }
    if (!changed) return;
    if (!startedOnImage) {
      suppressClickUntilRef.current = Date.now() + 250;
      onClose();
      return;
    }
    const now = Date.now();
    if (
      now - gesture.lastTapTime > 0 &&
      now - gesture.lastTapTime < 320 &&
      Math.hypot(changed.clientX - gesture.lastTapX, changed.clientY - gesture.lastTapY) < 40
    ) {
      gesture.lastTapTime = 0;
      lastTouchZoomAtRef.current = now;
      suppressClickUntilRef.current = now + 400;
      triggerSmartZoom(changed.clientX, changed.clientY);
      return;
    }
    gesture.lastTapTime = now;
    gesture.lastTapX = changed.clientX;
    gesture.lastTapY = changed.clientY;
  };

  const onTouchCancel = () => {
    touchRef.current.mode = 'none';
    touchRef.current.pinchStartDist = 0;
    suppressClickUntilRef.current = Date.now() + 400;
    setDragging(false);
    setPinching(false);
  };

  if (!current) return null;

  const layoutReady = bounds.width !== null && bounds.height !== null;
  const imgStyle: React.CSSProperties = {
    width: bounds.width !== null ? `${bounds.width}px` : undefined,
    height: bounds.height !== null ? `${bounds.height}px` : undefined,
    maxWidth: layoutReady ? 'none' : '100%',
    maxHeight: layoutReady ? 'none' : '100%',
    objectFit: 'contain',
    display: 'block',
    userSelect: 'none',
    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scaleX(${flipX ? -1 : 1}) rotate(${rotate}deg)`,
    transformOrigin: 'center center',
    transition: dragging || pinching ? 'none' : 'transform 140ms ease-out, opacity 160ms ease',
    opacity: loadState === 'loading' ? 0.3 : 1,
    cursor: dragging ? 'grabbing' : 'grab',
  };
  const lbBtnCls = (activeBtn = false) =>
    `ef-pressable px-1.5 sm:px-2 py-1 ef-mono text-[11px] font-bold border whitespace-nowrap cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
      activeBtn
        ? 'ef-active-accent bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
        : 'bg-[rgba(255,255,255,0.06)] border-[rgba(255,255,255,0.18)] text-white hover:border-[#f3c704]'
    }`;
  const retryImage = () => {
    setLoadState('loading');
    setNaturalSize(null);
    setRetrySeq(v => v + 1);
  };

  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="图片灯箱"
      className="ef-anim-fade fixed inset-0 z-[350] w-screen h-[100dvh] flex flex-col overflow-hidden bg-[rgba(12,14,18,0.94)] backdrop-blur-md text-[#f3f4f6] select-none touch-none overscroll-contain"
    >
      <div
        onClick={e => e.stopPropagation()}
        className="shrink-0 flex items-center justify-between gap-2 px-3 sm:px-5 pb-2 bg-[rgba(18,20,25,0.88)] border-b border-white/12 backdrop-blur-md"
        style={{ paddingTop: 'max(8px, env(safe-area-inset-top))' }}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="ef-mono text-[11px] sm:text-[12px] font-extrabold text-[#f3c704] tabular-nums whitespace-nowrap">
            {idx + 1} / {total}
          </span>
          {current.alt && (
            <span className="text-[11.5px] font-bold text-white/70 truncate min-w-0">{current.alt}</span>
          )}
        </div>
        <CloseRedButton onClick={onClose} />
      </div>

      <div
        ref={stageRef}
        onMouseDown={handleStageMouseDown}
        onDoubleClick={handleStageDoubleClick}
        onClick={handleStageClick}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
        className={`relative flex-1 min-h-0 w-full overflow-hidden flex items-center justify-center touch-none select-none ${
          dragging ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        {loadState !== 'error' && (
          <img
            key={`${idx}-${current.src}-${retrySeq}`}
            src={current.src}
            alt={current.alt || `图片 ${idx + 1}`}
            draggable={false}
            onDragStart={e => e.preventDefault()}
            onClick={e => e.stopPropagation()}
            onLoad={e => {
              const img = e.currentTarget;
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
              setLoadState('ready');
            }}
            onError={() => setLoadState('error')}
            style={imgStyle}
            className="max-w-full max-h-full object-contain cursor-grab active:cursor-grabbing"
          />
        )}

        {loadState === 'loading' && (
          <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center">
            <span className="ef-mono text-[11px] font-bold px-3 py-1.5 border border-white/20 bg-[rgba(18,20,25,0.82)] text-white/80">
              正在加载图像...
            </span>
          </div>
        )}

        {loadState === 'error' && (
          <div className="absolute inset-0 z-20 grid place-items-center pointer-events-none">
            <div
              onClick={e => e.stopPropagation()}
              className="pointer-events-auto flex flex-col items-center gap-3 px-6 py-5 border border-white/20 bg-[rgba(18,20,25,0.94)] text-center"
            >
              <div className="ef-mono text-[12px] font-bold text-[#ff6b86]">图像加载失败</div>
              <div className="max-w-[300px] text-[11.5px] text-white/65 break-all">{current.src}</div>
              <button type="button" onClick={retryImage} className={lbBtnCls()}>
                ↻ 重试
              </button>
            </div>
          </div>
        )}
      </div>

      <div
        onClick={e => e.stopPropagation()}
        className="shrink-0 border-t border-white/12 bg-[rgba(18,20,25,0.92)] backdrop-blur-md px-3 sm:px-5 pt-2.5 flex items-center gap-2 flex-nowrap overflow-x-auto ef-hide-sb"
        style={{ paddingBottom: 'calc(10px + env(safe-area-inset-bottom))' }}
      >
        <div className="inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 border border-[rgba(255,255,255,0.16)] bg-[rgba(255,255,255,0.04)]">
          <span className="hidden sm:inline ef-mono text-[10px] font-bold text-white/55 pr-1.5 border-r border-[rgba(255,255,255,0.14)] mr-0.5">
            旋转
          </span>
          <button type="button" onClick={() => rotateBy(-90)} className={lbBtnCls()}>
            ↺90°
          </button>
          <button type="button" onClick={() => rotateBy(90)} className={lbBtnCls()}>
            ↻90°
          </button>
          <button type="button" onClick={toggleFlip} className={lbBtnCls(flipX)}>
            ⇄翻转
          </button>
        </div>

        <div className="inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 border border-[rgba(255,255,255,0.16)] bg-[rgba(255,255,255,0.04)]">
          <span className="hidden sm:inline ef-mono text-[10px] font-bold text-white/55 pr-1.5 border-r border-[rgba(255,255,255,0.14)] mr-0.5">
            视图
          </span>
          <button
            type="button"
            onClick={() => changeViewMode('fit')}
            className={lbBtnCls(viewMode === 'fit')}
          >
            适应
          </button>
          <button
            type="button"
            onClick={() => changeViewMode('fillWidth')}
            className={lbBtnCls(viewMode === 'fillWidth')}
          >
            铺满宽
          </button>
          <button
            type="button"
            onClick={() => changeViewMode('original')}
            className={lbBtnCls(viewMode === 'original')}
          >
            1:1
          </button>
        </div>

        <div className="ml-auto inline-flex shrink-0 items-center gap-2">
          <div className="inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 border border-[rgba(255,255,255,0.16)] bg-[rgba(255,255,255,0.04)]">
            <span className="hidden sm:inline ef-mono text-[10px] font-bold text-white/55 pr-1.5 border-r border-[rgba(255,255,255,0.14)] mr-0.5">
              缩放
            </span>
            <button
              type="button"
              disabled={zoom <= MIN_ZOOM}
              onClick={() => stepZoom(-1)}
              className={lbBtnCls()}
            >
              −
            </button>
            <span className="ef-mono text-[11px] font-bold min-w-[40px] text-center tabular-nums">
              {Math.round(zoom)}%
            </span>
            <button
              type="button"
              disabled={zoom >= MAX_ZOOM}
              onClick={() => stepZoom(1)}
              className={lbBtnCls()}
            >
              +
            </button>
          </div>

          {total > 1 && (
            <div className="inline-flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => switchImage(idxRef.current - 1)}
                className={lbBtnCls()}
              >
                ← 上一张
              </button>
              <button
                type="button"
                onClick={() => switchImage(idxRef.current + 1)}
                className={lbBtnCls()}
              >
                下一张 →
              </button>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
