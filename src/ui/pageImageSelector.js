import { LAZY_IMAGE_ATTRIBUTES } from '../images/imageCapture.js';
import { getComposedParent, getElementWindow } from '../images/imageSources.js';
import { createRateLimiter } from '../runtime/rateLimit.js';
import {
  clipImageBounds, getHitContexts, getTargetBounds, hasArea, hitPointInFrame, intersectBounds, projectBounds,
} from './pageImageGeometry.js';

export const DEFAULT_CHECKBOX_SIZE = 18;
export const MIN_CHECKBOX_SIZE = 8;
export const MAX_CHECKBOX_SIZE = 48;

export function normalizeCheckboxSize(value) {
  return Number.isFinite(value)
    ? Math.max(MIN_CHECKBOX_SIZE, Math.min(MAX_CHECKBOX_SIZE, Math.round(value)))
    : DEFAULT_CHECKBOX_SIZE;
}

const CHECKBOX_INSET = 6;
const RESCAN_INTERVAL = 1500;
const SCAN_SLICE_MS = 5;
const SCAN_YIELD_MS = 32;
const SCAN_SLICE_LIMIT = 120;
const PLACEMENT_SLICE_MS = 6;
const DOWNLOADER_CONTROL_IDS = new Set(['id-panel', 'id-floating-btn']);
const CONTROL_EVENTS = [
  'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend',
  'click', 'dblclick', 'auxclick', 'keydown', 'keyup', 'input', 'change',
];
const PAGE_LAYOUT_EVENTS = [
  'load', 'error', 'toggle', 'click', 'pointerover', 'pointerout', 'focusin', 'focusout',
  'transitionrun', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'animationcancel',
];
const SOURCE_EVENTS = ['load', 'error', 'loadeddata', 'play', 'seeked', 'emptied'];
const OBSERVED_ATTRIBUTES = [
  'src', 'srcset', 'sizes', 'media', 'type', 'href', 'xlink:href', 'poster', 'rel', 'data', ...LAZY_IMAGE_ATTRIBUTES,
  'id', 'class', 'style', 'hidden', 'open', 'popover', 'inert', 'width', 'height', 'alt',
  'role', 'aria-label', 'title', 'aria-modal', 'aria-hidden', 'aria-expanded', 'data-state',
];
const SOURCE_CONTAINERS = 'picture, a[href], [data-original], [data-src-hq]';
const CONTAINER_IMAGES = 'img, input[type="image"]';
const STYLESHEET_ELEMENTS = new Set(['style', 'link', 'base']);
const CHECKBOX_STYLE = `
  label {
    position: absolute;
    display: block;
    contain: paint;
  }
  .overflow {
    position: fixed;
    right: 8px;
    bottom: 8px;
    display: grid;
    grid-template-columns: repeat(4, max-content);
    gap: 4px;
    max-height: 30vh;
    padding: 4px;
    overflow: auto;
    pointer-events: auto;
    background: #fff;
    border: 1px solid #354058;
    border-radius: 4px;
  }
  .overflow[hidden] { display: none; }
  .overflow label { position: relative; }
  input, span {
    position: absolute;
    inset: 0;
    box-sizing: border-box;
  }
  input {
    z-index: 1;
    width: 100%;
    height: 100%;
    margin: 0;
    opacity: 0;
    pointer-events: auto;
    cursor: pointer;
    color-scheme: light;
  }
  span {
    display: grid;
    place-items: center;
    border: var(--stroke) solid #354058;
    border-radius: 22%;
    background: #fff;
  }
  input:hover + span {
    border-color: #5147be;
  }
  input:checked + span {
    border-color: #5147be;
    background: #5147be;
  }
  input:checked + span::after {
    content: '';
    box-sizing: border-box;
    width: 35%;
    height: 60%;
    border: solid #fff;
    border-width: 0 var(--stroke) var(--stroke) 0;
    transform: translateY(-12%) rotate(45deg);
  }
  input:focus-visible + span {
    outline: 2px solid #302780;
    outline-offset: -2px;
  }
  @media (forced-colors: active) {
    input { opacity: 1; }
    input:focus-visible { outline: 2px solid Highlight; }
    span { display: none; }
  }
`;

function canPlaceCheckbox(left, top, size, hitsImage) {
  const right = left + size;
  const bottom = top + size;
  const sampleInset = Math.min(0.001, size / 4);
  return hitsImage(left + size / 2, top + size / 2)
    && hitsImage(left + sampleInset, top + sampleInset)
    && hitsImage(right - sampleInset, top + sampleInset)
    && hitsImage(left + sampleInset, bottom - sampleInset)
    && hitsImage(right - sampleInset, bottom - sampleInset);
}

function fitsInBounds(left, top, size, bounds) {
  return left >= bounds.left && top >= bounds.top && left + size <= bounds.right && top + size <= bounds.bottom;
}

function getViewport() {
  const visualViewport = window.visualViewport;
  const root = document.documentElement;
  const left = visualViewport?.offsetLeft ?? 0;
  const top = visualViewport?.offsetTop ?? 0;
  return {
    left, top,
    right: left + (visualViewport?.width ?? root.clientWidth),
    bottom: top + (visualViewport?.height ?? root.clientHeight),
  };
}

function isInViewport(element, bounds, viewport) {
  return Boolean(bounds && hasArea(intersectBounds(projectBounds(bounds, element.ownerDocument), viewport)));
}

function hasVisibleAncestors(element, cache) {
  if (!element) return true;
  if (cache.has(element)) return cache.get(element);
  const { opacity, display } = getElementWindow(element).getComputedStyle(element);
  const visible = opacity !== '0' && display !== 'none' && hasVisibleAncestors(getComposedParent(element), cache);
  cache.set(element, visible);
  return visible;
}

function isVisible(element, ancestorCache = new Map()) {
  if (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return false;
  const { display, visibility, opacity } = getElementWindow(element).getComputedStyle(element);
  return display !== 'none' && visibility !== 'hidden' && visibility !== 'collapse' && opacity !== '0'
    && hasVisibleAncestors(getComposedParent(element), ancestorCache);
}

function isTransparent(style) {
  return style.backgroundImage === 'none'
    && style.backgroundColor === 'rgba(0, 0, 0, 0)'
    && (!style.backdropFilter || style.backdropFilter === 'none')
    && style.boxShadow === 'none'
    && style.borderStyle === 'none';
}

function createImageHitTest(image, host, pseudo, transparentHits) {
  const getTransparency = (hit) => {
    if (!transparentHits.has(hit)) {
      const view = getElementWindow(hit);
      const style = view.getComputedStyle(hit);
      const alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(style.backgroundColor)?.[1];
      const noGeneratedContent = () => ['::before', '::after'].every((pseudo) => {
        const pseudoStyle = view.getComputedStyle(hit, pseudo);
        return pseudoStyle.content === 'none' || pseudoStyle.content === 'normal'
          || (pseudoStyle.content === '""' && isTransparent(pseudoStyle));
      });
      const transparentBox = ['a', 'div', 'span', 'section', 'article', 'p', 'figcaption'].includes(hit.localName)
        && isTransparent(style) && noGeneratedContent();
      const hasText = Array.from(hit.childNodes ?? []).some((node) => node.nodeType === 3 && node.textContent.trim());
      const transparent = style.opacity === '0' || (transparentBox && !hasText);
      const translucent = transparentBox || (style.opacity && Number(style.opacity) < 1)
        || (Number(alpha) > 0 && Number(alpha) < 1 && style.backgroundImage === 'none' && noGeneratedContent());
      transparentHits.set(hit, transparent ? 2 : translucent ? 1 : 0);
    }
    return transparentHits.get(hit);
  };

  const pointerEventsNone = getElementWindow(image).getComputedStyle(image, pseudo || null).pointerEvents === 'none';
  const hitsTarget = (hit) => hit === image || (pointerEventsNone && hit.contains(image));
  const contexts = [...getHitContexts(image), { boundary: image }];
  const getVisibility = (x, y) => {
    let root = document;
    let visibility = 2;
    for (const { root: next, boundary, frame } of contexts) {
      const matches = (hit) => hit === boundary || (!next && hitsTarget(hit));
      const top = root.elementFromPoint?.(x, y);
      if (!top || !matches(top)) {
        if (top && top !== host && !getTransparency(top)) return 0;
        let matched = false;
        for (const hit of root.elementsFromPoint?.(x, y) || []) {
          if (hit === host) continue;
          if (matches(hit)) {
            matched = true;
            break;
          }
          visibility = Math.min(visibility, getTransparency(hit));
          if (!visibility) return 0;
        }
        if (!matched) return 0;
      }
      if (frame) ({ x, y } = hitPointInFrame(boundary, x, y));
      root = next;
    }
    return visibility;
  };

  const samples = new Map();
  return (x, y, allowTranslucent = false) => {
    if (!samples.has(y)) samples.set(y, new Map());
    const row = samples.get(y);
    if (!row.has(x)) row.set(x, getVisibility(x, y));
    return row.get(x) >= (allowTranslucent ? 1 : 2);
  };
}

function overlaps(left, top, size, occupied) {
  return occupied.some((box) => (
    left < box.right && left + size > box.left &&
    top < box.bottom && top + size > box.top
  ));
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

function* sampleAxis(start, end) {
  const steps = Math.max(1, Math.min(4, Math.ceil(Math.abs(end - start) / 8)));
  for (let index = 0; index <= steps; index++) {
    yield start + (end - start) * index / steps;
  }
}

function getCheckboxPosition(bounds, viewport, maxSize, hitsImage, occupied) {
  const width = bounds.right - bounds.left;
  const height = bounds.bottom - bounds.top;
  const size = Math.min(maxSize, width, height);
  const insetX = Math.min(CHECKBOX_INSET, width - size);
  const insetY = Math.min(CHECKBOX_INSET, height - size);
  const right = bounds.right - size - insetX;
  const left = bounds.left + insetX;
  const top = bounds.top + insetY;
  const bottom = bounds.bottom - size - insetY;
  const fits = (x, y) => !overlaps(x, y, size, occupied) && canPlaceCheckbox(x, y, size, hitsImage);
  for (const [x, y] of [[right, top], [left, top], [right, bottom], [left, bottom]]) {
    if (fits(x, y)) return { left: x, top: y, size };
  }
  // One bounded pass locates exposed areas before trying a smaller box.
  const marginX = Math.min(0.5, width / 2);
  const marginY = Math.min(0.5, height / 2);
  const visible = (x, y) => hitsImage(x, y, true);
  let exposedPoint = null;
  let unoccupiedPoint = null;
  for (const y of sampleAxis(bounds.top + marginY, bounds.bottom - marginY)) {
    for (const x of sampleAxis(bounds.right - marginX, bounds.left + marginX)) {
      if (!visible(x, y)) continue;
      const candidateLeft = clamp(x - size / 2, bounds.left, bounds.right - size);
      const candidateTop = clamp(y - size / 2, bounds.top, bounds.bottom - size);
      if (fits(candidateLeft, candidateTop)) return { left: candidateLeft, top: candidateTop, size };
      exposedPoint ??= { x, y };
      if (!overlaps(x, y, 0, occupied)) unoccupiedPoint ??= { x, y };
    }
  }
  const point = unoccupiedPoint ?? exposedPoint;
  if (!point) return null;
  const position = findVisibleBox(point.x, point.y, bounds, size, visible, unoccupiedPoint ? occupied : []);
  if (!overlaps(position.left, position.top, position.size, occupied)) return position;
  return getOverlayPosition(point.x, point.y, viewport, position.size, occupied);
}

function findVisibleBox(x, y, bounds, maxSize, hitsImage, occupied) {
  const anchorBox = (size, anchorX, anchorY) => ({
    left: clamp(x - size * anchorX, bounds.left, bounds.right - size),
    top: clamp(y - size * anchorY, bounds.top, bounds.bottom - size),
    size,
  });
  let low = 0;
  let high = maxSize;
  let best = anchorBox(Math.min(maxSize, 0.25), 0.5, 0.5);
  const anchors = [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]];
  for (let step = 0; step < 9; step += 1) {
    const size = (low + high) / 2;
    const candidate = anchors.map(([ax, ay]) => anchorBox(size, ax, ay))
      .find(({ left, top }) => !overlaps(left, top, size, occupied) && canPlaceCheckbox(left, top, size, hitsImage));
    if (candidate) {
      best = candidate;
      low = size;
    } else {
      high = size;
    }
  }
  return best;
}

function getOverlayPosition(x, y, viewport, size, occupied) {
  size = Math.min(size, viewport.right - viewport.left, viewport.bottom - viewport.top);
  const left = clamp(x - size / 2, viewport.left, viewport.right - size);
  const top = clamp(y - size / 2, viewport.top, viewport.bottom - size);
  if (!overlaps(left, top, size, occupied)) return { left, top, size };

  // Try the closest open slot when several controls share the same visible area.
  const xs = [left, viewport.left, viewport.right - size];
  const ys = [top, viewport.top, viewport.bottom - size];
  for (const box of occupied) {
    xs.push(box.left - size, box.right);
    ys.push(box.top - size, box.bottom);
  }
  xs.sort((a, b) => Math.abs(a - left) - Math.abs(b - left));
  ys.sort((a, b) => Math.abs(a - top) - Math.abs(b - top));
  const candidateXs = [...new Set(xs)].slice(0, 8);
  const candidateYs = [...new Set(ys)].slice(0, 8);
  for (const candidateTop of candidateYs) {
    for (const candidateLeft of candidateXs) {
      if (fitsInBounds(candidateLeft, candidateTop, size, viewport)
        && !overlaps(candidateLeft, candidateTop, size, occupied)) {
        return { left: candidateLeft, top: candidateTop, size };
      }
    }
  }
  return { overflow: true, size };
}

export class PageImageSelector {
  constructor({
    isDownloaderUi,
    getRoots = () => [document],
    getNestedRoot = () => null,
    getTargets,
    getDimensions = () => null,
    isSelected,
    onSelectionChange,
  }) {
    this.isDownloaderUi = isDownloaderUi;
    this.getRoots = getRoots;
    this.getNestedRoot = getNestedRoot;
    this.getTargets = getTargets;
    this.getDimensions = getDimensions;
    this.isSelected = isSelected;
    this.onSelectionChange = onSelectionChange;
    this.observedImages = new Set();
    this.visibleImages = new Set();
    this.controls = new Map();
    this.targets = new Map();
    this.positionedImages = new Set();
    this.observedRoots = new Map();
    this.playedMedia = new WeakSet();
    this.checkboxSize = DEFAULT_CHECKBOX_SIZE;
    this.pendingTargets = new Map();
    this.pendingContainers = new Set();
    this.formatElements = new Map();
    this.needsFullScan = false;
    this.needsPrune = false;
    this.host = null;
    this.frame = null;
    this.placementWork = null;
    this.refreshRequested = false;
    this.rescanTimer = null;
    this.scanTimer = null;
    this.fullScan = null;
    this.localScan = null;

    this.queueRefresh = () => {
      if (!this.host || document.hidden) return;
      this.refreshRequested = true;
      this.queuePlacementFrame();
    };
    this.refreshLater = createRateLimiter(this.queueRefresh, { wait: 80, maxWait: 300 });
    this.scheduleRefresh = () => {
      if (this.host && !document.hidden) this.refreshLater();
    };
    this.updateLater = createRateLimiter(() => this.updatePendingTargets(), { wait: 250, maxWait: 1000 });

    this.rescan = () => {
      if (!this.host || document.hidden) return;
      this.placementWork = null;
      this.clearPendingTargets();
      this.formatElements.clear();
      this.stopScanning();
      const roots = new Set(this.getRoots());
      if (!this.observedRoots.size) this.observeRoots([...roots]);
      this.fullScan = this.scanRoots(roots);
      this.scanSlice();
    };

    this.scheduleRescan = () => {
      if (!this.host || document.hidden) return;
      this.needsFullScan = true;
      this.updateLater();
    };
    this.scheduleFormatUpdate = (src) => {
      const elements = this.formatElements.get(src);
      this.formatElements.delete(src);
      if (!this.host || document.hidden || !elements) return;
      for (const element of elements) this.markTarget(element);
      this.updateLater();
    };
  }

  readTargets(element) {
    const posterVisible = element.paused !== false && !(element.currentTime > 0)
      && !element.played?.length && !this.playedMedia.has(element);
    return this.getTargets(element, posterVisible, (src) => {
      if (!this.formatElements.has(src)) this.formatElements.set(src, new Set());
      this.formatElements.get(src).add(element);
    });
  }

  setCheckboxSize(value, { immediate = false } = {}) {
    this.checkboxSize = normalizeCheckboxSize(value);
    this.scheduleRefresh();
    if (immediate) this.refreshLater.flush();
  }

  clearPendingTargets() {
    this.updateLater.cancel();
    this.pendingTargets.clear();
    this.pendingContainers.clear();
    this.needsFullScan = false;
    this.needsPrune = false;
  }

  markTarget(element, includeDescendants = false) {
    if (!element?.localName || this.isDownloaderUi(element)) return;
    if (includeDescendants || !this.pendingTargets.has(element)) {
      this.pendingTargets.set(element, includeDescendants);
    }
  }

  updatePendingTargets() {
    if (!this.host || document.hidden) return;
    if (this.needsFullScan && !this.fullScan) {
      this.rescan();
      return;
    }
    if (this.localScan || (!this.pendingTargets.size && !this.pendingContainers.size && !this.needsPrune)) return;
    this.localScan = this.scanChangedElements(this.pendingTargets, this.pendingContainers);
    this.pendingTargets = new Map();
    this.pendingContainers = new Set();
    if (this.scanTimer === null) this.scanSlice();
  }

  *scanRoots(roots) {
    for (const root of roots) {
      for (const element of root.querySelectorAll('*')) {
        yield element;
        const nested = this.getNestedRoot(element);
        if (nested && element.isConnected && !this.isDownloaderUi(element)) roots.add(nested);
      }
    }
    return [...roots];
  }

  *scanChangedElements(changed, containers) {
    const seen = new Set();
    for (const container of containers) {
      if (!container.isConnected) continue;
      for (const image of container.querySelectorAll(CONTAINER_IMAGES)) {
        if (!seen.has(image)) yield image;
        seen.add(image);
      }
    }
    for (const [element, includeDescendants] of changed) {
      if (!seen.has(element)) yield element;
      seen.add(element);
      if (!includeDescendants || !element.isConnected) continue;
      for (const descendant of element.querySelectorAll('*')) {
        if (!seen.has(descendant)) yield descendant;
        seen.add(descendant);
      }
    }
  }

  scanSlice() {
    if (!this.host || document.hidden) return;
    const deadline = performance.now() + SCAN_SLICE_MS;
    const viewport = getViewport();
    let refresh = false;
    let finished = false;
    for (let count = 0; count < SCAN_SLICE_LIMIT && (count === 0 || performance.now() < deadline); count++) {
      const local = Boolean(this.localScan);
      const scan = this.localScan ?? this.fullScan;
      if (!scan) break;
      const { value, done } = scan.next();
      if (done) {
        if (local) {
          this.localScan = null;
          if (this.needsPrune) {
            this.pruneTargets();
            this.needsPrune = false;
          }
          if (this.pendingTargets.size || this.pendingContainers.size) this.updateLater();
        } else {
          this.fullScan = null;
          this.observeRoots(value);
          this.pruneTargets();
          this.rescanTimer = window.setInterval(this.rescan, RESCAN_INTERVAL);
          if (this.needsFullScan) this.updateLater();
        }
        finished = true;
        continue;
      }
      const element = value;
      if (!element.isConnected || this.isDownloaderUi(element)) {
        this.removeTargets(element);
        continue;
      }
      this.updateTargets(element);
      if (this.targets.has(element)) {
        const visible = isInViewport(element, element.getBoundingClientRect(), viewport);
        refresh ||= visible && !this.visibleImages.has(element);
        this.setInViewport(element, visible);
      }
    }
    if (finished) {
      this.refreshLater.cancel();
      this.queueRefresh();
    } else if (refresh) {
      this.scheduleRefresh();
    }
    if (this.localScan || this.fullScan) {
      this.scanTimer = window.setTimeout(() => {
        this.scanTimer = null;
        this.scanSlice();
      }, SCAN_YIELD_MS);
    }
  }

  stopScanning() {
    window.clearTimeout(this.scanTimer);
    window.clearInterval(this.rescanTimer);
    this.scanTimer = null;
    this.rescanTimer = null;
    this.localScan = null;
    this.fullScan = null;
  }

  pruneTargets() {
    for (const element of this.targets.keys()) {
      const root = element.getRootNode?.() ?? element.ownerDocument;
      if (!element.isConnected || (!this.fullScan && !this.observedRoots.has(root))) this.removeTargets(element);
    }
  }

  updateTargets(element) {
    const targets = this.readTargets(element);
    if (!targets.size) {
      this.removeTargets(element);
      return;
    }
    this.targets.set(element, targets);
    if ([...targets.values()].some(({ pseudo }) => pseudo)) this.positionedImages.add(element);
    else this.positionedImages.delete(element);
    this.observeImage(element);
  }

  removeTargets(element) {
    this.targets.delete(element);
    this.positionedImages.delete(element);
    this.unobserveImage(element);
  }

  handleMutations(mutations) {
    if (!this.host || document.hidden) return;
    let update = false;
    let refresh = false;
    for (const { target, addedNodes, removedNodes, type, attributeName } of mutations) {
      const element = target.nodeType === 3 ? target.parentElement : target;
      if (this.isDownloaderUi(element)) {
        if (type === 'attributes' && DOWNLOADER_CONTROL_IDS.has(element.id)) refresh = true;
        continue;
      }
      if (!element) continue;
      if (STYLESHEET_ELEMENTS.has(element.localName)) {
        this.needsFullScan = update = true;
        continue;
      }
      if (type === 'childList') {
        const added = [...addedNodes].filter((node) => node.localName && !this.isDownloaderUi(node));
        const removed = [...removedNodes].filter((node) => node.localName && !this.isDownloaderUi(node));
        if (!added.length && !removed.length) {
          refresh ||= [...addedNodes, ...removedNodes].some((node) => node.nodeType === 3);
          continue;
        }
        if (removed.length) this.needsPrune = true;
        for (const node of added) this.markTarget(node, true);
        if ([...added, ...removed].some((node) => STYLESHEET_ELEMENTS.has(node.localName))) {
          this.needsFullScan = true;
        }
        const container = element.closest?.(SOURCE_CONTAINERS);
        if (container) this.pendingContainers.add(container);
      } else if (type === 'attributes') {
        if (element.localName === 'source' && element.parentElement?.localName === 'picture') {
          this.pendingContainers.add(element.parentElement);
        }
        if ((element.localName === 'a' && ['href', 'type'].includes(attributeName))
          || ['data-original', 'data-src-hq'].includes(attributeName)) {
          this.pendingContainers.add(element);
        }
      } else {
        refresh = true;
        continue;
      }
      this.markTarget(element);
      update = true;
    }
    if (refresh) this.scheduleRefresh();
    if (update) this.updateLater();
  }

  observeRoots(roots) {
    if (roots.length === this.observedRoots.size && roots.every((root) => this.observedRoots.has(root))) return;
    this.mutationObserver.disconnect();
    for (const [root, controller] of this.observedRoots) {
      if (!roots.includes(root)) {
        controller.abort();
        this.observedRoots.delete(root);
      }
    }
    for (const root of roots) {
      this.mutationObserver.observe(root.documentElement || root, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: OBSERVED_ATTRIBUTES,
      });
      if (this.observedRoots.has(root)) continue;
      const controller = new AbortController();
      this.observedRoots.set(root, controller);
      const options = { capture: true, passive: true, signal: controller.signal };
      if (root !== document) root.addEventListener('scroll', this.scheduleRefresh, options);
      for (const type of new Set([...PAGE_LAYOUT_EVENTS, ...SOURCE_EVENTS])) {
        root.addEventListener(type, this.onPageEvent, options);
      }
    }
  }

  start() {
    if (this.host) return;

    const host = document.createElement('div');
    host.id = 'id-page-image-overlay';
    host.style.cssText = `
      all: initial !important;
      display: block !important;
      position: fixed !important;
      inset: 0 !important;
      overflow: hidden !important;
      pointer-events: none !important;
      z-index: 2147483645 !important;
    `;
    this.host = host;
    this.root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CHECKBOX_STYLE;
    this.overflow = document.createElement('div');
    this.overflow.className = 'overflow';
    this.overflow.hidden = true;
    this.root.append(style, this.overflow);
    CONTROL_EVENTS.forEach((type) => {
      this.root.addEventListener(type, (event) => event.stopPropagation());
    });
    document.documentElement.append(host);

    this.resizeObserver = new ResizeObserver(this.scheduleRefresh);
    this.resizeObserver.observe(document.documentElement);
    this.resizeObserver.observe(document.body);

    this.intersectionObserver = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!this.observedImages.has(target)) continue;
        this.setInViewport(target, isIntersecting);
      }
      this.scheduleRefresh();
    });
    this.mutationObserver = new MutationObserver((mutations) => this.handleMutations(mutations));

    this.listeners = new AbortController();
    const options = { capture: true, passive: true, signal: this.listeners.signal };
    window.addEventListener('scroll', this.scheduleRefresh, options);
    window.addEventListener('resize', this.scheduleRefresh, options);
    window.addEventListener('resize', this.scheduleRescan, options);
    window.addEventListener('popstate', this.scheduleRescan, options);
    window.navigation?.addEventListener('currententrychange', this.scheduleRescan, options);
    window.visualViewport?.addEventListener('scroll', this.scheduleRefresh, options);
    window.visualViewport?.addEventListener('resize', this.scheduleRefresh, options);
    document.fonts?.addEventListener('loadingdone', this.scheduleRefresh, options);
    document.addEventListener('visibilitychange', this.rescan, options);
    document.addEventListener('fullscreenchange', this.scheduleRefresh, options);
    this.onPageEvent = (event) => {
      const { target } = event;
      if (this.isDownloaderUi(target)) {
        if (DOWNLOADER_CONTROL_IDS.has(target.id)) this.scheduleRefresh();
        return;
      }
      if (event.type === 'play') this.playedMedia.add(target);
      if (event.type === 'emptied') this.playedMedia.delete(target);
      if (['loadeddata', 'play', 'seeked', 'emptied'].includes(event.type)
        && !target.getAttribute?.('poster')) return;
      if (SOURCE_EVENTS.includes(event.type) && target.localName && !document.hidden) {
        if (STYLESHEET_ELEMENTS.has(target.localName) || ['frame', 'iframe'].includes(target.localName)) {
          this.scheduleRescan();
        } else {
          this.markTarget(target);
          this.updateLater();
        }
      } else {
        this.scheduleRefresh();
      }
    };
    this.rescan();
  }

  stop() {
    if (!this.host) return;

    this.listeners.abort();
    this.intersectionObserver.disconnect();
    this.resizeObserver.disconnect();
    this.mutationObserver.disconnect();
    for (const controller of this.observedRoots.values()) controller.abort();
    this.observedRoots.clear();
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    this.stopScanning();
    this.clearPendingTargets();
    this.refreshLater.cancel();

    this.host.remove();
    this.host = null;
    this.root = null;
    this.frame = null;
    this.placementWork = null;
    this.refreshRequested = false;
    this.observedImages.clear();
    this.visibleImages.clear();
    this.controls.clear();
    this.targets.clear();
    this.positionedImages.clear();
    this.formatElements.clear();
    this.playedMedia = new WeakSet();
  }

  observeImage(image) {
    if (this.observedImages.has(image) || !image.isConnected || this.isDownloaderUi(image)) return;
    this.observedImages.add(image);
    this.intersectionObserver.observe(image);
  }

  unobserveImage(image) {
    if (!this.observedImages.delete(image)) return;
    this.intersectionObserver.unobserve(image);
    this.setInViewport(image, false);
  }

  setInViewport(image, visible) {
    if (this.visibleImages.has(image) === visible) return;
    if (visible) {
      this.visibleImages.add(image);
      this.resizeObserver.observe(image);
    } else {
      this.visibleImages.delete(image);
      this.resizeObserver.unobserve(image);
    }
  }

  syncSelection() {
    for (const controls of this.controls.values()) {
      for (const control of controls.values()) this.syncControlSelection(control);
    }
  }

  syncControlSelection({ input, src }) {
    const checked = this.isSelected(src);
    if (input.checked !== checked) input.checked = checked;
  }

  syncHost() {
    const dialogs = [...document.querySelectorAll('dialog:modal')];
    const dialog = dialogs.reverse().find((item) => isVisible(item) && item.getClientRects().length);
    const container = dialog ?? document.fullscreenElement ?? document.documentElement;
    if (this.host.parentElement === container) return;
    if (this.host.matches(':popover-open')) this.host.hidePopover();
    container.append(this.host);
    if (dialog && this.host.showPopover) {
      this.host.setAttribute('popover', 'manual');
      this.host.showPopover();
    } else {
      this.host.removeAttribute('popover');
    }
  }

  queuePlacementFrame() {
    if (this.frame !== null) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      if (!this.host || document.hidden) return;
      if (!this.placementWork) {
        this.placementWork = this.collectPlacements();
        this.refreshRequested = false;
      }
      const deadline = performance.now() + PLACEMENT_SLICE_MS;
      do {
        const { done, value } = this.placementWork.next();
        if (done) {
          this.placementWork = null;
          this.applyPlacements(value);
          break;
        }
      } while (performance.now() < deadline);
      if (this.placementWork || this.refreshRequested) this.queuePlacementFrame();
    });
  }

  *collectPlacements() {
    this.syncHost();
    const viewport = getViewport();
    const clipCache = new Map();
    const ancestorCache = new Map();
    const transparentHits = new Map();
    const placements = new Map();
    const occupied = [];
    for (const id of DOWNLOADER_CONTROL_IDS) {
      const box = document.getElementById(id)?.getBoundingClientRect();
      if (box && hasArea(box)) occupied.push(box);
    }
    const candidates = new Set([...this.visibleImages, ...this.positionedImages]);
    for (const image of candidates) {
      yield;
      if (!image.isConnected) continue;
      const elementBounds = image.getBoundingClientRect();
      const inViewport = isInViewport(image, elementBounds, viewport);
      const targets = this.targets.get(image);
      if ((!inViewport && !this.positionedImages.has(image)) || !targets || !isVisible(image, ancestorCache)) continue;
      const alt = (image.alt || image.getAttribute('aria-label') || image.title)?.trim();
      const name = alt ? `选择图片：${alt}` : '选择图片';
      const slots = new Map();
      for (const [slot, target] of targets) {
        const imageBounds = getTargetBounds(image, target, this.getDimensions, elementBounds);
        if (!hasArea(imageBounds)) continue;
        const visibleBounds = intersectBounds(imageBounds, viewport);
        if (!hasArea(visibleBounds)) continue;
        const bounds = clipImageBounds(image, visibleBounds, clipCache);
        if (!hasArea(bounds)) continue;
        const hitsImage = createImageHitTest(image, this.host, target.pseudo, transparentHits);
        const position = getCheckboxPosition(bounds, viewport, this.checkboxSize, hitsImage, occupied);
        if (!position) continue;
        if (!position.overflow) {
          const { left, top, size } = position;
          occupied.push({ left, top, right: left + size, bottom: top + size });
        }
        const label = targets.size === 1 ? name : `${name}（${slots.size + 1}/${targets.size}）`;
        slots.set(slot, { ...position, src: target.src, name: label });
      }
      if (slots.size) placements.set(image, slots);
    }
    return placements;
  }

  applyPlacements(placements) {
    for (const [image, controls] of this.controls) {
      const slots = placements.get(image);
      for (const [slot, { label }] of controls) {
        if (image.isConnected && slots?.has(slot) && this.targets.get(image)?.get(slot)?.src === slots.get(slot).src) continue;
        label.remove();
        controls.delete(slot);
      }
      if (!controls.size) this.controls.delete(image);
    }

    let hasOverflow = false;
    for (const [image, slots] of placements) {
      if (!image.isConnected || !this.targets.has(image)) continue;
      for (const [slot, position] of slots) {
        if (this.targets.get(image).get(slot)?.src !== position.src) continue;
        this.updateControl(image, slot, position);
        hasOverflow ||= Boolean(position.overflow);
      }
    }
    this.overflow.hidden = !hasOverflow;
  }

  updateControl(image, slot, { left, top, size, src, name, overflow }) {
    const control = this.controls.get(image)?.get(slot) ?? this.createControl(image, slot);
    control.src = src;
    const { input, label } = control;
    if (control.name !== name) {
      input.setAttribute('aria-label', name);
      control.name = name;
    }
    this.syncControlSelection(control);
    const parent = overflow ? this.overflow : this.root;
    if (label.parentNode !== parent && label.parentElement !== parent) parent.append(label);
    if (control.left !== left) label.style.left = left === undefined ? '' : `${left}px`;
    if (control.top !== top) label.style.top = top === undefined ? '' : `${top}px`;
    if (control.size !== size) {
      label.style.width = `${size}px`;
      label.style.height = `${size}px`;
      label.style.setProperty?.('--stroke', Math.min(2, size / 5) + 'px');
    }
    control.left = left;
    control.top = top;
    control.size = size;
  }

  createControl(image, slot) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    const indicator = document.createElement('span');
    indicator.setAttribute('aria-hidden', 'true');
    label.append(input, indicator);
    const control = { label, input, src: '' };
    input.addEventListener('change', () => {
      if (this.controls.get(image)?.get(slot) !== control) return;
      const current = image.isConnected ? this.readTargets(image).get(slot) : null;
      if (!current || current.src !== control.src) {
        this.syncControlSelection(control);
        this.markTarget(image);
        this.updateLater();
        return;
      }
      this.onSelectionChange(current, input.checked);
    });
    if (!this.controls.has(image)) this.controls.set(image, new Map());
    this.controls.get(image).set(slot, control);
    return control;
  }
}
