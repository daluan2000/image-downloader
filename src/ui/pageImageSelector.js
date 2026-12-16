import { LAZY_IMAGE_ATTRIBUTES } from '../images/imageCapture.js';

const CHECKBOX_SIZE = 18;
const TOUCH_CHECKBOX_SIZE = 28;
const MIN_CHECKBOX_SIZE = 18;
const CHECKBOX_INSET = 6;
const RESCAN_INTERVAL = 1500;
const RESCAN_DELAY = 120;
const DOWNLOADER_CONTROL_IDS = new Set(['id-panel', 'id-floating-btn']);
const CONTROL_EVENTS = [
  'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend',
  'click', 'dblclick', 'auxclick', 'keydown', 'keyup', 'input', 'change',
];
const PAGE_LAYOUT_EVENTS = [
  'load', 'error', 'toggle', 'click', 'pointerover', 'pointerout', 'focusin', 'focusout',
  'transitionrun', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'animationcancel',
];
const CHECKBOX_STYLE = `
  label {
    position: absolute;
    display: block;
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
    inset: 0 0 auto auto;
    width: min(100%, ${CHECKBOX_SIZE}px);
    height: min(100%, ${CHECKBOX_SIZE}px);
    display: grid;
    place-items: center;
    border: 2px solid #354058;
    border-radius: 4px;
    background: #fff;
    box-shadow: 0 0 0 1px #fff, 0 1px 3px #0006;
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
    border-width: 0 2px 2px 0;
    transform: translateY(-12%) rotate(45deg);
  }
  input:focus-visible + span {
    outline: 2px solid #302780;
    outline-offset: 1px;
  }
  @media (forced-colors: active) {
    input { opacity: 1; }
    input:focus-visible { outline: 2px solid Highlight; }
    span { display: none; }
  }
`;

function getClippingBounds(element, cache) {
  if (cache.has(element)) return cache.get(element);

  const { overflowX, overflowY } = window.getComputedStyle(element);
  let bounds = null;
  if (overflowX !== 'visible' || overflowY !== 'visible') {
    const rect = element.getBoundingClientRect();
    const scaleX = element.offsetWidth ? rect.width / element.offsetWidth : 1;
    const scaleY = element.offsetHeight ? rect.height / element.offsetHeight : 1;
    const left = rect.left + element.clientLeft * scaleX;
    const top = rect.top + element.clientTop * scaleY;
    bounds = {
      left: overflowX === 'visible' ? -Infinity : left,
      right: overflowX === 'visible' ? Infinity : left + element.clientWidth * scaleX,
      top: overflowY === 'visible' ? -Infinity : top,
      bottom: overflowY === 'visible' ? Infinity : top + element.clientHeight * scaleY,
    };
  }

  cache.set(element, bounds);
  return bounds;
}

function intersectBounds(bounds, clip) {
  return {
    left: Math.max(bounds.left, clip.left),
    right: Math.min(bounds.right, clip.right),
    top: Math.max(bounds.top, clip.top),
    bottom: Math.min(bounds.bottom, clip.bottom),
  };
}

function clipImageBounds(image, bounds, clipCache) {
  let clipped = bounds;
  for (let parent = image.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
    const clip = getClippingBounds(parent, clipCache);
    if (clip && (clip.left > clipped.left || clip.right < clipped.right || clip.top > clipped.top || clip.bottom < clipped.bottom)) {
      clipped = intersectBounds(clipped, clip);
    }
  }
  return clipped;
}

function canPlaceCheckbox(left, top, size, hitsImage) {
  const right = left + size;
  const bottom = top + size;
  const sampleInset = 3;
  return hitsImage(left + size / 2, top + size / 2)
    && hitsImage(left + sampleInset, top + sampleInset)
    && hitsImage(right - sampleInset, top + sampleInset)
    && hitsImage(left + sampleInset, bottom - sampleInset)
    && hitsImage(right - sampleInset, bottom - sampleInset);
}

function fitsInBounds(left, top, size, bounds) {
  return left >= bounds.left && top >= bounds.top && left + size <= bounds.right && top + size <= bounds.bottom;
}

function hasArea(bounds) {
  return bounds.right > bounds.left && bounds.bottom > bounds.top;
}

function isVisible(element) {
  return element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })
    ?? window.getComputedStyle(element).visibility === 'visible';
}

function isTransparent(style) {
  return style.backgroundImage === 'none'
    && style.backgroundColor === 'rgba(0, 0, 0, 0)'
    && (!style.backdropFilter || style.backdropFilter === 'none')
    && style.boxShadow === 'none'
    && style.borderStyle === 'none';
}

function createImageHitTest(image, host) {
  const transparentHits = new Map();
  const canSeeThrough = (hit, allowTranslucent) => {
    if (!transparentHits.has(hit)) {
      const style = window.getComputedStyle(hit);
      const alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(style.backgroundColor)?.[1];
      const noGeneratedContent = () => ['::before', '::after'].every((pseudo) => {
        const pseudoStyle = window.getComputedStyle(hit, pseudo);
        return pseudoStyle.content === 'none' || pseudoStyle.content === 'normal'
          || (pseudoStyle.content === '""' && isTransparent(pseudoStyle));
      });
      const transparent = style.opacity === '0' || (
        ['a', 'div', 'span', 'section', 'article'].includes(hit.localName)
        && Array.from(hit.childNodes ?? []).every((node) => node.nodeType !== 3 || !node.textContent.trim())
        && isTransparent(style)
        && noGeneratedContent()
      );
      const translucent = (style.opacity && Number(style.opacity) < 1)
        || (Number(alpha) > 0 && Number(alpha) < 1 && style.backgroundImage === 'none' && noGeneratedContent());
      transparentHits.set(hit, { transparent, translucent });
    }
    const { transparent, translucent } = transparentHits.get(hit);
    return transparent || (allowTranslucent && translucent);
  };

  const pointerEventsNone = window.getComputedStyle(image).pointerEvents === 'none';
  const hitsTarget = (hit) => hit === image || (pointerEventsNone && hit.contains(image));
  return (x, y, allowTranslucent = false) => {
    const top = document.elementFromPoint(x, y);
    if (!top) return false;
    if (hitsTarget(top)) return true;
    if (top !== host && !canSeeThrough(top, allowTranslucent)) return false;
    for (const hit of document.elementsFromPoint(x, y)) {
      if (hit === host) continue;
      if (hitsTarget(hit)) return true;
      if (!canSeeThrough(hit, allowTranslucent)) return false;
    }
    return false;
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
  const steps = Math.max(1, Math.min(16, Math.ceil(Math.abs(end - start) / 8)));
  for (let index = 0; index <= steps; index++) {
    yield start + (end - start) * index / steps;
  }
}

function getCheckboxPosition(bounds, viewport, maxSize, hitsImage, occupied) {
  const width = bounds.right - bounds.left;
  const height = bounds.bottom - bounds.top;
  const size = Math.min(maxSize, width, height);
  if (size >= MIN_CHECKBOX_SIZE) {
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
    for (const y of sampleAxis(bounds.top, bounds.bottom - size)) {
      for (const x of sampleAxis(bounds.right - size, bounds.left)) {
        if (fits(x, y)) return { left: x, top: y, size };
      }
    }
  }

  // A visible sliver can anchor a full-size control even when the control won't fit inside it.
  const marginX = Math.min(0.5, width / 2);
  const marginY = Math.min(0.5, height / 2);
  for (const y of sampleAxis(bounds.top + marginY, bounds.bottom - marginY)) {
    for (const x of sampleAxis(bounds.right - marginX, bounds.left + marginX)) {
      if (!hitsImage(x, y, true)) continue;
      return getOverlayPosition(x, y, viewport, maxSize, occupied);
    }
  }
  return null;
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
  for (const candidateTop of new Set(ys)) {
    for (const candidateLeft of new Set(xs)) {
      if (fitsInBounds(candidateLeft, candidateTop, size, viewport)
        && !overlaps(candidateLeft, candidateTop, size, occupied)) {
        return { left: candidateLeft, top: candidateTop, size };
      }
    }
  }
  return { overflow: true, size };
}

export class PageImageSelector {
  constructor({ isDownloaderUi, getTargets, isSelected, onSelectionChange }) {
    this.isDownloaderUi = isDownloaderUi;
    this.getTargets = getTargets;
    this.isSelected = isSelected;
    this.onSelectionChange = onSelectionChange;
    this.observedImages = new Set();
    this.visibleImages = new Set();
    this.controls = new Map();
    this.targets = new Map();
    this.playedMedia = new WeakSet();
    this.host = null;
    this.frame = null;
    this.rescanTimer = null;
    this.pendingRescan = null;
    this.recheckVisibility = false;

    this.scheduleRefresh = () => {
      if (!this.host || document.hidden || this.frame !== null) return;
      this.frame = window.requestAnimationFrame(() => {
        this.frame = null;
        if (!document.hidden) this.refresh();
      });
    };

    this.rescan = () => {
      if (!this.host || document.hidden) return;
      window.clearTimeout(this.pendingRescan);
      this.pendingRescan = null;
      const targets = new Map();
      for (const element of document.querySelectorAll('*')) {
        if (this.isDownloaderUi(element)) continue;
        const images = this.readTargets(element);
        if (images.size) targets.set(element, images);
      }
      this.targets = targets;
      for (const image of this.observedImages) {
        if (!targets.has(image)) this.unobserveImage(image);
      }
      for (const image of targets.keys()) this.observeImage(image);
      this.recheckVisibility = true;
      this.scheduleRefresh();
    };

    this.scheduleRescan = () => {
      if (!this.host || document.hidden || this.pendingRescan !== null) return;
      this.pendingRescan = window.setTimeout(() => {
        this.pendingRescan = null;
        this.rescan();
      }, RESCAN_DELAY);
    };
  }

  readTargets(element) {
    const posterVisible = element.paused !== false && !(element.currentTime > 0)
      && !element.played?.length && !this.playedMedia.has(element);
    return this.getTargets(element, posterVisible);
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
    this.coarsePointer = window.matchMedia('(any-pointer: coarse)');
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
    this.mutationObserver = new MutationObserver((mutations) => {
      let rescan = false;
      let refresh = false;
      for (const { target, addedNodes, removedNodes, type } of mutations) {
        const element = target instanceof Element ? target : target.parentElement;
        if (this.isDownloaderUi(element)) {
          if (type === 'attributes' && DOWNLOADER_CONTROL_IDS.has(element.id)) refresh = true;
          continue;
        }
        if (type === 'childList') {
          const changed = [...addedNodes, ...removedNodes];
          if (changed.length && changed.every((node) => this.isDownloaderUi(node))) continue;
        }
        refresh = true;
        rescan = true;
      }
      if (refresh) this.scheduleRefresh();
      if (rescan) this.scheduleRescan();
    });
    this.mutationObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'src', 'srcset', 'sizes', 'media', 'type', 'href', 'xlink:href', 'poster', 'rel', ...LAZY_IMAGE_ATTRIBUTES,
        'id', 'class', 'style', 'hidden', 'open', 'popover', 'inert', 'width', 'height', 'alt',
        'role', 'aria-label', 'title', 'aria-modal', 'aria-hidden', 'aria-expanded', 'data-state',
      ],
    });

    this.listeners = new AbortController();
    const options = { capture: true, passive: true, signal: this.listeners.signal };
    window.addEventListener('scroll', this.scheduleRefresh, options);
    window.addEventListener('resize', this.scheduleRefresh, options);
    window.addEventListener('resize', this.scheduleRescan, options);
    window.addEventListener('popstate', this.scheduleRescan, options);
    window.navigation?.addEventListener('currententrychange', this.scheduleRescan, options);
    window.visualViewport?.addEventListener('scroll', this.scheduleRefresh, options);
    window.visualViewport?.addEventListener('resize', this.scheduleRefresh, options);
    this.coarsePointer.addEventListener('change', this.scheduleRefresh, options);
    document.fonts?.addEventListener('loadingdone', this.scheduleRefresh, options);
    document.addEventListener('visibilitychange', this.rescan, options);
    document.addEventListener('fullscreenchange', this.scheduleRefresh, options);
    const onPageEvent = (event) => {
      const { target } = event;
      if (this.isDownloaderUi(target)) {
        if (DOWNLOADER_CONTROL_IDS.has(target.id)) this.scheduleRefresh();
        return;
      }
      if (event.type === 'play') this.playedMedia.add(target);
      if (event.type === 'emptied') this.playedMedia.delete(target);
      if (['load', 'error', 'loadeddata', 'play', 'seeked', 'emptied'].includes(event.type)) this.scheduleRescan();
      this.scheduleRefresh();
    };
    for (const type of [...PAGE_LAYOUT_EVENTS, 'loadeddata', 'play', 'seeked', 'emptied']) {
      document.addEventListener(type, onPageEvent, options);
    }
    this.rescanTimer = window.setInterval(this.rescan, RESCAN_INTERVAL);
    this.rescan();
  }

  stop() {
    if (!this.host) return;

    this.listeners.abort();
    this.intersectionObserver.disconnect();
    this.resizeObserver.disconnect();
    this.mutationObserver.disconnect();
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    window.clearInterval(this.rescanTimer);
    window.clearTimeout(this.pendingRescan);

    this.host.remove();
    this.host = null;
    this.root = null;
    this.frame = null;
    this.rescanTimer = null;
    this.pendingRescan = null;
    this.recheckVisibility = false;
    this.observedImages.clear();
    this.visibleImages.clear();
    this.controls.clear();
    this.targets.clear();
    this.playedMedia = new WeakSet();
  }

  observeImage(image) {
    if (this.observedImages.has(image) || image.ownerDocument !== document || !image.isConnected || this.isDownloaderUi(image)) return;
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

  refresh() {
    this.syncHost();
    const visualViewport = window.visualViewport;
    const root = document.documentElement;
    const left = visualViewport?.offsetLeft ?? 0;
    const top = visualViewport?.offsetTop ?? 0;
    const viewport = {
      left,
      top,
      right: left + (visualViewport?.width ?? root.clientWidth),
      bottom: top + (visualViewport?.height ?? root.clientHeight),
    };
    const maxSize = this.coarsePointer.matches ? TOUCH_CHECKBOX_SIZE : CHECKBOX_SIZE;
    const recheckVisibility = this.recheckVisibility;
    this.recheckVisibility = false;
    const clipCache = new Map();
    const placements = new Map();
    const occupied = [];
    for (const id of DOWNLOADER_CONTROL_IDS) {
      const box = document.getElementById(id)?.getBoundingClientRect();
      if (box && hasArea(box)) occupied.push(box);
    }
    const candidates = recheckVisibility ? this.observedImages : this.visibleImages;
    for (const image of candidates) {
      if (!image.isConnected) continue;
      const imageBounds = intersectBounds(image.getBoundingClientRect(), viewport);
      const inViewport = hasArea(imageBounds);
      if (recheckVisibility) this.setInViewport(image, inViewport);
      const targets = this.targets.get(image);
      if (!inViewport || !targets || !isVisible(image)) continue;
      const bounds = clipImageBounds(image, imageBounds, clipCache);
      if (!hasArea(bounds)) continue;
      const hitsImage = createImageHitTest(image, this.host);
      const alt = (image.alt || image.getAttribute('aria-label') || image.title)?.trim();
      const name = alt ? `选择图片：${alt}` : '选择图片';
      const slots = new Map();
      for (const [slot, src] of targets) {
        const position = getCheckboxPosition(bounds, viewport, maxSize, hitsImage, occupied);
        if (!position) break;
        if (!position.overflow) {
          const { left, top, size } = position;
          occupied.push({ left, top, right: left + size, bottom: top + size });
        }
        const label = targets.size === 1 ? name : `${name}（${slots.size + 1}/${targets.size}）`;
        slots.set(slot, { ...position, src, name: label });
      }
      if (slots.size) placements.set(image, slots);
    }

    for (const [image, controls] of this.controls) {
      const slots = placements.get(image);
      for (const [slot, { label }] of controls) {
        if (slots?.has(slot)) continue;
        label.remove();
        controls.delete(slot);
      }
      if (!controls.size) this.controls.delete(image);
    }

    let hasOverflow = false;
    for (const [image, slots] of placements) {
      for (const [slot, position] of slots) {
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
      const currentSrc = image.isConnected ? this.readTargets(image).get(slot) : null;
      if (!currentSrc || currentSrc !== control.src) {
        this.syncControlSelection(control);
        this.scheduleRescan();
        return;
      }
      this.onSelectionChange(currentSrc, input.checked);
    });
    if (!this.controls.has(image)) this.controls.set(image, new Map());
    this.controls.get(image).set(slot, control);
    return control;
  }
}
