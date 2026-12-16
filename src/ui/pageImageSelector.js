import { LAZY_IMAGE_ATTRIBUTES } from '../images/imageCapture.js';

const CHECKBOX_SIZE = 18;
const TOUCH_CHECKBOX_SIZE = 28;
const MIN_CHECKBOX_SIZE = 18;
const CHECKBOX_INSET = 6;
const RESCAN_INTERVAL = 1500;
const IMAGE_TARGET_SELECTOR = 'img, [role="img"], [style*="background" i], a[href]';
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
    width: ${CHECKBOX_SIZE}px;
    height: ${CHECKBOX_SIZE}px;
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

function visitTargets(node, visit) {
  if (node.matches?.(IMAGE_TARGET_SELECTOR)) visit(node);
  node.querySelectorAll?.(IMAGE_TARGET_SELECTOR).forEach(visit);
}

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

function canFitCheckbox(bounds) {
  return bounds && bounds.right - bounds.left >= MIN_CHECKBOX_SIZE
    && bounds.bottom - bounds.top >= MIN_CHECKBOX_SIZE;
}

function isVisible(element) {
  return element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })
    ?? window.getComputedStyle(element).visibility === 'visible';
}

function getSelectionScope() {
  const dialogs = document.querySelectorAll('dialog:modal, [aria-modal="true"]:not([aria-hidden="true"])');
  for (let index = dialogs.length - 1; index >= 0; index--) {
    const dialog = dialogs[index];
    if (isVisible(dialog) && dialog.getClientRects().length) return dialog;
  }
  return null;
}

function isTransparent(style) {
  return style.backgroundImage === 'none'
    && style.backgroundColor === 'rgba(0, 0, 0, 0)'
    && (!style.backdropFilter || style.backdropFilter === 'none')
    && style.boxShadow === 'none'
    && style.borderStyle === 'none';
}

function getCheckboxPosition(image, imageRect, viewport, clipCache, maxSize, host) {
  if (!isVisible(image)) return null;

  const width = imageRect.right - imageRect.left;
  const height = imageRect.bottom - imageRect.top;
  const size = Math.min(maxSize, width, height);
  if (size < MIN_CHECKBOX_SIZE) return null;

  const left = imageRect.right - size - Math.min(CHECKBOX_INSET, width - size);
  const top = imageRect.top + Math.min(CHECKBOX_INSET, height - size);
  if (!fitsInBounds(left, top, size, viewport)) return null;

  const parent = image.parentElement;
  const link = image.closest('a[href]');
  const transparentHits = new Map();
  const canSeeThrough = (hit) => {
    if (transparentHits.has(hit)) return transparentHits.get(hit);
    // A stretched click target can sit on top of a thumbnail inside the same card.
    const sameLink = link?.contains(hit);
    const sibling = hit.parentElement === parent && parent !== document.body && parent !== document.documentElement;
    let transparent = false;
    if ((sameLink || sibling) && ['a', 'div', 'span'].includes(hit.localName) && !hit.textContent.trim()) {
      const style = window.getComputedStyle(hit);
      const rect = hit.getBoundingClientRect();
      const inImage = rect.left >= imageRect.left - 1 && rect.top >= imageRect.top - 1
        && rect.right <= imageRect.right + 1 && rect.bottom <= imageRect.bottom + 1;
      if (inImage && style.position !== 'fixed' && isTransparent(style)) {
        transparent = ['::before', '::after'].every((pseudo) => {
          const pseudoStyle = window.getComputedStyle(hit, pseudo);
          return pseudoStyle.content === 'none' || pseudoStyle.content === 'normal'
            || (pseudoStyle.content === '""' && isTransparent(pseudoStyle));
        });
      }
    }
    transparentHits.set(hit, transparent);
    return transparent;
  };

  let wrapperCanExposeImage;
  const hitsWrapper = (hit) => {
    if (!hit?.contains(image)) return false;
    wrapperCanExposeImage ??= window.getComputedStyle(image).pointerEvents === 'none'
      && fitsInBounds(left, top, size, clipImageBounds(image, imageRect, clipCache));
    return wrapperCanExposeImage;
  };
  const hitsTarget = (hit) => {
    if (hit === image) return true;
    if (image.localName === 'img' || !image.contains(hit)) return false;
    const nestedImage = hit.closest('img, [role="img"]');
    return !nestedImage || nestedImage === image || !image.contains(nestedImage);
  };
  const hitsImage = (x, y) => {
    const top = document.elementFromPoint(x, y);
    if (!top) return false;
    if (hitsTarget(top) || hitsWrapper(top)) return true;
    if (top !== host && !canSeeThrough(top)) return false;
    for (const hit of document.elementsFromPoint(x, y)) {
      if (hit === host) continue;
      if (hitsTarget(hit) || hitsWrapper(hit)) return true;
      if (!canSeeThrough(hit)) return false;
    }
    return false;
  };
  return canPlaceCheckbox(left, top, size, hitsImage) ? { left, top, size } : null;
}

export class PageImageSelector {
  constructor({ isDownloaderUi, getSource, isSelected, onSelectionChange }) {
    this.isDownloaderUi = isDownloaderUi;
    this.getSource = getSource;
    this.isSelected = isSelected;
    this.onSelectionChange = onSelectionChange;
    this.observedImages = new Set();
    this.visibleImages = new Set();
    this.controls = new Map();
    this.host = null;
    this.frame = null;
    this.rescanTimer = null;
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
      const candidates = new Set(document.querySelectorAll(IMAGE_TARGET_SELECTOR));
      for (const image of this.observedImages) {
        if (!candidates.has(image) || this.isDownloaderUi(image)) this.unobserveImage(image);
      }
      for (const image of candidates) this.observeImage(image);
      this.recheckVisibility = true;
      this.scheduleRefresh();
    };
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
    this.root.append(style);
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
    const observeTarget = (element) => this.observeImage(element);
    this.mutationObserver = new MutationObserver((mutations) => {
      let pageChanged = false;
      for (const { target, addedNodes, removedNodes, type } of mutations) {
        const element = target instanceof Element ? target : target.parentElement;
        if (this.isDownloaderUi(element)) {
          if (type === 'attributes' && DOWNLOADER_CONTROL_IDS.has(element.id)) pageChanged = true;
          continue;
        }
        pageChanged = true;
        if (type === 'attributes') {
          if (element.matches(IMAGE_TARGET_SELECTOR)) observeTarget(element);
          else this.unobserveImage(element);
        }
        if (type !== 'childList') continue;
        for (const node of addedNodes) visitTargets(node, observeTarget);
        for (const node of removedNodes) {
          visitTargets(node, (image) => {
            if (!image.isConnected || this.isDownloaderUi(image)) this.unobserveImage(image);
          });
        }
      }
      if (pageChanged) this.scheduleRefresh();
    });
    this.mutationObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'src', 'srcset', 'sizes', 'media', 'href', ...LAZY_IMAGE_ATTRIBUTES,
        'id', 'class', 'style', 'hidden', 'open', 'popover', 'inert', 'width', 'height', 'alt',
        'role', 'aria-label', 'title', 'aria-modal', 'aria-hidden', 'aria-expanded', 'data-state',
      ],
    });

    this.listeners = new AbortController();
    const options = { capture: true, passive: true, signal: this.listeners.signal };
    window.addEventListener('scroll', this.scheduleRefresh, options);
    window.addEventListener('resize', this.scheduleRefresh, options);
    window.addEventListener('popstate', this.scheduleRefresh, options);
    window.navigation?.addEventListener('currententrychange', this.scheduleRefresh, options);
    window.visualViewport?.addEventListener('scroll', this.scheduleRefresh, options);
    window.visualViewport?.addEventListener('resize', this.scheduleRefresh, options);
    this.coarsePointer.addEventListener('change', this.scheduleRefresh, options);
    document.fonts?.addEventListener('loadingdone', this.scheduleRefresh, options);
    document.addEventListener('visibilitychange', this.rescan, options);
    const onPageEvent = (event) => {
      const { target } = event;
      if (!this.isDownloaderUi(target) || DOWNLOADER_CONTROL_IDS.has(target.id)) this.scheduleRefresh();
    };
    for (const type of PAGE_LAYOUT_EVENTS) {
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

    this.host.remove();
    this.host = null;
    this.root = null;
    this.frame = null;
    this.rescanTimer = null;
    this.recheckVisibility = false;
    this.observedImages.clear();
    this.visibleImages.clear();
    this.controls.clear();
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
    for (const control of this.controls.values()) {
      this.syncControlSelection(control);
    }
  }

  syncControlSelection({ input, src }) {
    const checked = this.isSelected(src);
    if (input.checked !== checked) input.checked = checked;
  }

  refresh() {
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
    const scope = getSelectionScope();
    const recheckVisibility = this.recheckVisibility;
    this.recheckVisibility = false;
    const clipCache = new Map();
    const placements = new Map();
    const candidates = recheckVisibility ? this.observedImages : this.visibleImages;
    for (const image of candidates) {
      if (!image.isConnected) continue;
      const bounds = image.getBoundingClientRect();
      const inViewport = canFitCheckbox(intersectBounds(bounds, viewport));
      if (recheckVisibility) this.setInViewport(image, inViewport);
      if (!inViewport || (scope && !scope.contains(image))) continue;
      const src = this.getSource(image);
      if (!src) continue;
      const position = getCheckboxPosition(image, bounds, viewport, clipCache, maxSize, this.host);
      if (!position) continue;
      const alt = (image.alt || image.getAttribute('aria-label') || image.title)?.trim();
      const name = alt ? `选择图片：${alt}` : '选择图片';
      placements.set(image, { ...position, src, name });
    }

    for (const [image, { label }] of this.controls) {
      if (placements.has(image)) continue;
      label.remove();
      this.controls.delete(image);
    }

    for (const [image, { left, top, size, src, name }] of placements) {
      const control = this.controls.get(image) ?? this.createControl(image);
      control.src = src;
      const { input, label } = control;
      if (control.name !== name) {
        input.setAttribute('aria-label', name);
        control.name = name;
      }
      this.syncControlSelection(control);
      if (control.left !== left) label.style.left = `${left}px`;
      if (control.top !== top) label.style.top = `${top}px`;
      if (control.size !== size) {
        label.style.width = `${size}px`;
        label.style.height = `${size}px`;
      }
      control.left = left;
      control.top = top;
      control.size = size;
    }
  }

  createControl(image) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    const indicator = document.createElement('span');
    indicator.setAttribute('aria-hidden', 'true');
    label.append(input, indicator);
    const control = { label, input, src: '' };
    input.addEventListener('change', () => {
      if (this.controls.get(image) !== control) return;
      const currentSrc = image.isConnected ? this.getSource(image) : null;
      if (!currentSrc || currentSrc !== control.src) {
        this.syncControlSelection(control);
        this.scheduleRefresh();
        return;
      }
      this.onSelectionChange(currentSrc, input.checked);
    });
    this.controls.set(image, control);
    this.root.append(label);
    return control;
  }
}
