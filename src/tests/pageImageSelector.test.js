import test from 'node:test';
import assert from 'node:assert/strict';

import { PageImageSelector } from '../ui/pageImageSelector.js';
import { ImageCapture } from '../images/imageCapture.js';

function setup(t) {
  const document = new EventTarget();
  const window = new EventTarget();
  const coarsePointer = new EventTarget();
  const frames = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  let nextFrame = 0;
  let nextInterval = 0;

  class FakeElement extends EventTarget {
    constructor(localName) {
      super();
      this.localName = localName;
      this.ownerDocument = document;
      this.children = [];
      this.alt = '';
      this.textContent = '';
      this.checked = false;
      this.attributes = new Map();
      this.writes = 0;
      this.style = new Proxy({}, {
        set: (style, key, value) => {
          this.writes++;
          style[key] = value;
          return true;
        },
      });
    }

    get isConnected() {
      return this === document.documentElement || Boolean(this.parentElement?.isConnected);
    }

    append(...children) {
      for (const child of children) {
        child.remove();
        child.parentElement = this;
        this.children.push(child);
      }
    }

    remove() {
      if (!this.parentElement) return;
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentElement = null;
    }

    attachShadow() {
      this.shadowRoot = new FakeElement('shadow');
      return this.shadowRoot;
    }

    matches(selector) {
      return selector.split(', ').some((part) => {
        if (part === '*') return true;
        if (part.startsWith('#')) return this.id === part.slice(1);
        if (part === 'a[href]') return this.localName === 'a' && this.attributes.has('href');
        if (part === '[role="img"]') return this.getAttribute('role') === 'img';
        if (part === '[style*="background" i]') return /background/i.test(this.getAttribute('style') ?? '');
        if (part.startsWith('[') && part.endsWith(']')) return this.attributes.has(part.slice(1, -1));
        return this.localName === part;
      });
    }

    querySelectorAll(selector) {
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }

    contains(node) {
      return this === node || this.children.some((child) => child.contains(node));
    }

    closest(selector) {
      for (let element = this; element; element = element.parentElement) {
        if (element.matches(selector)) return element;
      }
      return null;
    }

    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }

    setAttribute(name, value) {
      this.attributes.set(name, value);
      this.writes++;
    }

    removeAttribute(name) {
      this.attributes.delete(name);
    }

    checkVisibility() {
      return !this.hidden;
    }

    getBoundingClientRect() {
      return this.bounds;
    }

    getClientRects() {
      return this.hidden ? [] : [this.bounds];
    }
  }

  class Observer {
    constructor(notify) {
      this.notify = notify;
      this.targets = new Set();
    }

    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  }

  document.createElement = (tag) => new FakeElement(tag);
  document.documentElement = document.createElement('html');
  document.documentElement.clientWidth = document.documentElement.clientHeight = 800;
  document.body = document.createElement('body');
  document.documentElement.append(document.body);
  document.querySelectorAll = (tag) => {
    if (tag === 'dialog:modal') return document.modals ?? [];
    return document.documentElement.querySelectorAll(tag);
  };
  document.querySelector = (selector) => document.querySelectorAll(selector)[0] ?? null;
  document.getElementById = (id) => document.querySelector(`#${id}`);
  document.elementsFromPoint = (x, y) => document.querySelectorAll('img').filter(({ bounds }) => (
    x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom
  ));
  document.elementFromPoint = (x, y) => document.elementsFromPoint(x, y)[0];
  window.location = new URL('https://example.test/');
  window.getComputedStyle = (element, pseudo) => ({
    overflowX: 'visible', overflowY: 'visible', position: 'static',
    backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none',
    boxShadow: 'none', borderStyle: 'none', content: 'none',
    ...(pseudo ? element.pseudoStyles?.[pseudo] : element.style),
  });
  coarsePointer.matches = true;
  window.matchMedia = () => coarsePointer;
  window.requestAnimationFrame = (callback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  };
  window.cancelAnimationFrame = (id) => frames.delete(id);
  window.setInterval = (callback) => {
    intervals.set(++nextInterval, callback);
    return nextInterval;
  };
  window.clearInterval = (id) => intervals.delete(id);
  window.setTimeout = (callback) => {
    timeouts.set(++nextInterval, callback);
    return nextInterval;
  };
  window.clearTimeout = (id) => timeouts.delete(id);

  const globals = {
    document, window, Element: FakeElement,
    MutationObserver: Observer, IntersectionObserver: Observer, ResizeObserver: Observer,
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }

  const selected = new Set();
  const changes = [];
  const selector = new PageImageSelector({
    isDownloaderUi: (element) => (
      element?.id === 'id-panel' || element?.parentElement?.id === 'id-panel'
    ),
    getRoots: () => [document],
    getTargets: (image) => new Map(image.localName === 'img' && image.src ? [['image', { src: image.src }]] : []),
    isSelected: (src) => selected.has(src),
    onSelectionChange: ({ src }, checked) => {
      changes.push({ src, checked });
      if (checked) selected.add(src);
      else selected.delete(src);
      selector.syncSelection();
    },
  });

  function appendImage(left = 0, src = 'image.png') {
    const image = document.createElement('img');
    image.src = src;
    image.bounds = { left, top: 0, right: left + 100, bottom: 100 };
    document.body.append(image);
    return image;
  }

  function flush() {
    const pendingTimeouts = [...timeouts.values()];
    timeouts.clear();
    pendingTimeouts.forEach((callback) => callback());
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((callback) => callback());
  }

  function tick() {
    for (const callback of [...intervals.values()]) callback();
    flush();
  }

  return { document, window, selector, frames, intervals, changes, selected, appendImage, flush, tick };
}

function getControl(selector, image) {
  return selector.controls.get(image)?.values().next().value;
}

test('the downloader panel hides a checkbox in place while refreshes coalesce', (t) => {
  const { document, window, selector, frames, appendImage, flush } = setup(t);
  const image = appendImage();
  selector.start();
  selector.intersectionObserver.notify([{ target: image, isIntersecting: true }]);
  window.dispatchEvent(new Event('scroll'));
  window.dispatchEvent(new Event('resize'));
  assert.equal(frames.size, 1);
  flush();

  const control = getControl(selector, image);
  assert.equal(control.label.style.left, '76px');
  assert.equal(control.label.style.width, '18px');
  assert.equal(control.label.style.top, '6px');
  const writes = control.label.writes + control.input.writes;
  document.elementsFromPoint = () => [selector.host, image];
  selector.scheduleRefresh();
  flush();
  assert.equal(getControl(selector, image), control);
  assert.equal(control.label.writes + control.input.writes, writes);

  const panel = document.createElement('div');
  panel.id = 'id-panel';
  panel.style.backgroundColor = 'rgb(255, 255, 255)';
  panel.bounds = { left: 92, top: 0, right: 180, bottom: 60 };
  document.body.append(panel);
  document.elementsFromPoint = (x) => x >= panel.bounds.left ? [panel, image] : [selector.host, image];
  selector.mutationObserver.notify([{ type: 'attributes', target: panel }]);
  flush();
  assert.equal(getControl(selector, image), control);
  assert.equal(control.label.hidden, true);
  assert.equal(control.left, 76);
  assert.equal(control.top, 6);
  assert.equal(control.size, 18);

  panel.bounds = { left: 110, top: 0, right: 198, bottom: 60 };
  selector.mutationObserver.notify([{ type: 'attributes', target: panel }]);
  flush();
  assert.equal(control.label.hidden, false);
  assert.equal(control.left, 76);

  document.elementsFromPoint = () => [image];
  image.bounds = { left: 0, top: -10, right: 100, bottom: 90 };
  window.dispatchEvent(new Event('scroll'));
  flush();
  assert.equal(getControl(selector, image), control);
  assert.equal(control.label.style.top, '6px');

  image.bounds = { left: 0, top: 0, right: 100, bottom: 100 };
  window.dispatchEvent(new Event('scroll'));
  flush();
  assert.equal(control.label.style.left, '76px');
  assert.equal(control.label.style.top, '6px');
});

test('a site window conceals only the controls behind it without displacing them', (t) => {
  const { document, selector, appendImage, flush } = setup(t);
  const background = appendImage();
  const neighbor = appendImage(120, 'neighbor.png');
  const popup = document.createElement('div');
  const foreground = appendImage(0, 'foreground.png');
  popup.style.position = 'fixed';
  popup.style.backgroundColor = 'rgb(255, 255, 255)';
  popup.append(foreground);
  let open = false;
  popup.hidden = foreground.hidden = true;
  document.body.append(popup);
  document.elementsFromPoint = (x, y) => {
    if (x >= 120) return [neighbor];
    if (open && x >= 70 && y < 50) return [foreground, popup, background];
    return [background];
  };

  selector.start();
  flush();
  const control = getControl(selector, background);
  const neighborControl = getControl(selector, neighbor);
  control.input.checked = true;
  control.input.dispatchEvent(new Event('change'));
  assert.equal(control.left, 76);
  assert.equal(neighborControl.left, 196);

  open = true;
  popup.hidden = foreground.hidden = false;
  selector.scheduleRefresh();
  flush();
  assert.equal(control.label.hidden, true);
  assert.equal(control.left, 76);
  assert.equal(neighborControl.label.hidden, false);
  assert.equal(neighborControl.left, 196);
  assert.equal(getControl(selector, foreground)?.label.hidden, false);
  assert.equal(getControl(selector, foreground)?.left, 76);

  open = false;
  popup.hidden = foreground.hidden = true;
  selector.scheduleRefresh();
  flush();
  assert.equal(control.label.hidden, false);
  assert.equal(control.left, 76);
  assert.equal(control.input.checked, true);
});

test('image additions, moves, viewport exits and removals update the observed controls', (t) => {
  const { document, window, selector, frames, appendImage, flush } = setup(t);
  selector.start();
  const image = appendImage();
  const wrapper = document.createElement('div');
  wrapper.append(image);
  document.body.append(wrapper);
  const childListChange = (addedNodes, removedNodes) => selector.mutationObserver.notify([
    { type: 'childList', target: document.body, addedNodes, removedNodes },
  ]);
  childListChange([wrapper], []);
  flush();
  assert.ok(selector.intersectionObserver.targets.has(image));
  selector.intersectionObserver.notify([{ target: image, isIntersecting: true }]);
  flush();
  assert.equal(selector.controls.size, 1);

  document.body.append(image);
  childListChange([image], [image]);
  flush();
  assert.equal(selector.controls.size, 1);

  selector.intersectionObserver.notify([{ target: image, isIntersecting: false }]);
  flush();
  assert.equal(selector.controls.size, 0);
  assert.ok(selector.intersectionObserver.targets.has(image));
  assert.ok(!selector.resizeObserver.targets.has(image));

  image.remove();
  childListChange([], [image]);
  flush();
  assert.ok(!selector.intersectionObserver.targets.has(image));
  selector.stop();
  assert.equal(frames.size, 0);
  assert.equal(selector.mutationObserver.targets.size, 0);
  assert.equal(selector.resizeObserver.targets.size, 0);
  assert.equal(selector.host, null);
  window.dispatchEvent(new Event('scroll'));
  assert.equal(frames.size, 0);
});

test('repeated feed mutations only reread changed targets and added subtrees', (t) => {
  const { document, selector, appendImage, flush, tick } = setup(t);
  const existing = appendImage();
  const other = appendImage(200);
  const video = document.createElement('video');
  document.body.append(video);
  let fullScans = 0;
  const getRoots = selector.getRoots;
  selector.getRoots = () => {
    fullScans++;
    return getRoots();
  };
  const reads = [];
  const getTargets = selector.getTargets;
  selector.getTargets = (element) => {
    reads.push(element);
    return getTargets(element);
  };
  selector.start();
  flush();
  reads.length = 0;

  for (let index = 0; index < 20; index++) {
    selector.mutationObserver.notify([{ type: 'attributes', attributeName: 'style', target: video }]);
  }
  const added = appendImage(400, 'new.png');
  selector.mutationObserver.notify([
    { type: 'childList', target: document.body, addedNodes: [added], removedNodes: [] },
    { type: 'attributes', attributeName: 'src', target: existing },
  ]);
  existing.src = 'replacement.png';
  flush();

  assert.equal(fullScans, 1);
  assert.equal(reads.filter((element) => element === video).length, 1);
  assert.ok(!reads.includes(other));
  assert.equal(getControl(selector, existing).src, 'replacement.png');
  assert.equal(getControl(selector, added).src, 'new.png');
  tick();
  assert.equal(fullScans, 2);

  reads.length = 0;
  selector.mutationObserver.notify([{ type: 'attributes', target: video }]);
  selector.scheduleRefresh();
  selector.stop();
  flush();
  assert.deepEqual(reads, []);
});

test('a large discovery scan yields after a bounded batch and stops promptly', (t) => {
  const { document, selector, flush } = setup(t);
  t.mock.method(performance, 'now', () => 0);
  for (let index = 0; index < 400; index++) document.body.append(document.createElement('div'));
  const readTargets = selector.getTargets;
  let reads = 0;
  selector.getTargets = (element) => {
    reads++;
    return readTargets(element);
  };

  selector.start();
  assert.ok(reads > 0 && reads <= 120);
  const initialReads = reads;
  flush();
  assert.ok(reads > initialReads && reads < 400);
  selector.stop();
  const stoppedReads = reads;
  flush();
  assert.equal(reads, stoppedReads);
});

test('resolved formats update only the elements that are waiting for them', (t) => {
  const { selector, appendImage, flush } = setup(t);
  const pending = appendImage(0, 'pending');
  const other = appendImage(200, 'other.png');
  let resolved = false;
  const reads = [];
  const getTargets = selector.getTargets;
  selector.getTargets = (element, posterVisible, onPendingFormat) => {
    reads.push(element);
    if (element === pending && !resolved) {
      onPendingFormat(pending.src);
      return new Map();
    }
    return getTargets(element, posterVisible);
  };
  selector.start();
  flush();
  assert.equal(getControl(selector, pending), undefined);
  assert.equal(getControl(selector, other).src, 'other.png');
  reads.length = 0;

  resolved = true;
  selector.scheduleFormatUpdate('pending');
  flush();
  assert.deepEqual(reads, [pending]);
  assert.equal(getControl(selector, pending).src, 'pending');
});

test('selection syncs duplicate URLs and rejects a click after an image node changes source', (t) => {
  const { window, selector, appendImage, changes, selected, flush } = setup(t);
  const image = appendImage();
  const duplicate = appendImage(150);
  selector.start();
  selector.intersectionObserver.notify([image, duplicate].map((target) => ({ target, isIntersecting: true })));
  flush();
  const control = getControl(selector, image);
  const other = getControl(selector, duplicate);
  const click = (input) => {
    input.checked = !input.checked;
    input.dispatchEvent(new Event('change'));
  };

  click(control.input);
  assert.equal(other.input.checked, true);
  image.src = 'replacement.png';
  image.alt = 'Replacement';
  window.dispatchEvent(new Event('scroll'));
  click(control.input);
  assert.deepEqual(changes, [{ src: 'image.png', checked: true }]);
  assert.equal(control.input.checked, true);
  flush();
  assert.equal(getControl(selector, image), control);
  assert.equal(control.input.checked, false);
  assert.equal(control.input.attributes.get('aria-label'), '选择图片：Replacement');
  assert.equal(other.input.checked, true);

  selector.stop();
  assert.deepEqual([...selected], ['image.png']);
});

test('overlapping image targets keep their checkboxes independently clickable when covered', (t) => {
  const { document, selector, appendImage, flush, selected } = setup(t);
  const image = appendImage();
  const card = document.createElement('div');
  const other = appendImage(0, 'other.png');
  const cover = document.createElement('div');
  cover.style.backgroundColor = 'rgb(0, 0, 0)';
  card.append(image, other, cover);
  document.body.append(card);
  document.elementsFromPoint = () => [cover, other, image];

  selector.start();
  flush();
  const first = getControl(selector, image);
  const second = getControl(selector, other);
  assert.equal(first.left, 76);
  assert.equal(first.top, 6);
  assert.ok(Math.abs(first.left - second.left) >= 18 || Math.abs(first.top - second.top) >= 18);
  for (const { input } of [first, second]) {
    input.checked = true;
    input.dispatchEvent(new Event('change'));
  }
  assert.deepEqual([...selected], ['image.png', 'other.png']);
});

test('a card overlay with a bottom gradient leaves its thumbnail selectable above the gradient', (t) => {
  const { document, selector, appendImage, flush } = setup(t);
  const image = appendImage();
  const overlay = document.createElement('div');
  overlay.bounds = image.bounds;
  overlay.style.position = 'absolute';
  const shade = {
    content: '""', position: 'absolute', bottom: '0px', width: '100%', height: '48px',
    pointerEvents: 'none', backgroundImage: 'linear-gradient(transparent, rgba(0, 0, 0, 0.55))',
  };
  overlay.pseudoStyles = { '::before': shade };
  const badge = document.createElement('div');
  badge.style.backgroundColor = 'rgb(0, 0, 0)';
  document.body.append(overlay, badge);
  document.elementsFromPoint = (x, y) => x >= 68 && y < 35 ? [badge, overlay, image] : [overlay, image];

  selector.start();
  selector.intersectionObserver.notify([{ target: image, isIntersecting: true }]);
  flush();
  const control = getControl(selector, image);
  assert.ok(control.left > 49 && control.left <= 50);
  assert.equal(control.top, 6);

  Object.assign(shade, { height: '100%', backgroundImage: 'none', backgroundColor: 'rgb(0, 0, 0)' });
  selector.scheduleRefresh();
  flush();
  assert.equal(control.left, 76);
  assert.equal(control.top, 6);
});

test('the overlay follows a native modal and restores the covered image selection when it closes', (t) => {
  const { document, selector, appendImage, flush } = setup(t);
  const tile = appendImage();
  const displayed = appendImage(150);
  const modal = document.createElement('dialog');
  modal.append(displayed);
  document.body.append(modal);
  selector.start();
  selector.intersectionObserver.notify([tile, displayed].map((target) => ({ target, isIntersecting: true })));
  flush();
  const { input } = getControl(selector, tile);
  input.checked = true;
  input.dispatchEvent(new Event('change'));

  document.modals = [modal];
  const pageHits = document.elementsFromPoint;
  document.elementsFromPoint = (x, y) => x < 100 ? [modal] : pageHits(x, y);
  selector.scheduleRefresh();
  flush();
  assert.equal(selector.controls.size, 1);
  assert.ok(selector.controls.has(displayed));
  assert.equal(selector.controls.has(tile), false);
  assert.equal(selector.host.parentElement, modal);

  modal.hidden = true;
  displayed.hidden = true;
  document.elementsFromPoint = pageHits;
  selector.scheduleRefresh();
  flush();
  assert.deepEqual([...selector.controls.keys()], [tile]);
  assert.ok(getControl(selector, tile).input.checked);
  assert.equal(selector.host.parentElement, document.documentElement);
});

test('the periodic scan finds additions, repairs missed viewport changes, and prunes removals', (t) => {
  const { document, selector, intervals, appendImage, flush, tick } = setup(t);
  const removed = appendImage();
  const moved = appendImage(150);
  moved.bounds = { left: 150, top: 900, right: 250, bottom: 1000 };
  selector.start();
  flush();
  assert.deepEqual([...selector.controls.keys()], [removed]);

  removed.remove();
  moved.bounds = { left: 150, top: 120, right: 250, bottom: 220 };
  const added = appendImage(300);
  tick();
  assert.deepEqual([...selector.controls.keys()], [moved, added]);
  assert.ok(!selector.intersectionObserver.targets.has(removed));
  assert.ok(selector.intersectionObserver.targets.has(added));
  assert.ok(selector.resizeObserver.targets.has(moved));
  assert.equal(getControl(selector, moved).label.style.top, '126px');

  document.hidden = true;
  const hiddenAddition = appendImage(450);
  tick();
  assert.ok(!selector.intersectionObserver.targets.has(hiddenAddition));
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  flush();
  assert.ok(selector.controls.has(hiddenAddition));

  selector.stop();
  assert.equal(intervals.size, 0);
  tick();
  assert.equal(selector.controls.size, 0);
});

test('a lazy thumbnail gets one checkbox for the largest candidate when the image URL is available', (t) => {
  const { selector, appendImage, flush } = setup(t);
  const capture = new ImageCapture();
  selector.getTargets = (element) => capture.getPageImageTargets(element);
  const image = appendImage(0, '');
  selector.start();
  selector.intersectionObserver.notify([{ target: image, isIntersecting: true }]);
  flush();
  assert.equal(selector.controls.size, 0);

  image.setAttribute('data-srcset', '/thumb.jpg 320w, /full.jpg 1024w');
  selector.mutationObserver.notify([{ type: 'attributes', target: image }]);
  flush();
  assert.equal(getControl(selector, image)?.src, 'https://example.test/full.jpg');
});

test('stylesheet backgrounds and separate layers are captured and gain separate controls', (t) => {
  const { document, selector, flush, tick, changes } = setup(t);
  const capture = new ImageCapture();
  selector.getTargets = (element) => capture.getPageImageTargets(element);
  const card = document.createElement('div');
  card.setAttribute('class', 'card');
  card.setAttribute('aria-label', 'Mountain');
  card.bounds = { left: 0, top: 240, right: 100, bottom: 340 };
  const caption = document.createElement('span');
  card.append(caption);
  document.body.append(card);
  document.elementsFromPoint = () => [caption, card];
  selector.start();
  flush();
  assert.equal(selector.controls.size, 0);

  card.style.backgroundImage = 'linear-gradient(transparent, black), url("/mountain.jpg"), url("/cloud.jpg")';
  tick();
  const control = getControl(selector, card);
  assert.equal(control.src, 'https://example.test/mountain.jpg');
  assert.equal(control.label.style.left, '76px');
  assert.equal(control.label.style.top, '246px');
  const layers = [...selector.controls.get(card).values()];
  assert.equal(layers[1].src, 'https://example.test/cloud.jpg');
  assert.notEqual(layers[0].label.style.left, layers[1].label.style.left);
  assert.deepEqual(capture.getAllImages().map(({ src }) => src), layers.map(({ src }) => src));

  card.style.backgroundImage = 'url("/valley.jpg")';
  tick();
  assert.equal(selector.controls.get(card).size, 1);
  const updated = getControl(selector, card);
  updated.input.checked = true;
  updated.input.dispatchEvent(new Event('change'));
  assert.deepEqual(changes, [{ src: 'https://example.test/valley.jpg', checked: true }]);
});

test('one checkbox selects the original while capture retains the preview resource', (t) => {
  const { document, selector, appendImage, flush, changes } = setup(t);
  const capture = new ImageCapture();
  selector.getTargets = (element) => capture.getPageImageTargets(element);
  const image = appendImage(0, '/preview.jpg');
  image.currentSrc = image.src;
  image.setAttribute('data-original', '/original.jpg');
  const second = appendImage(120, '/other-preview.jpg');
  const wrapper = document.createElement('div');
  wrapper.setAttribute('data-original', '/original.jpg');
  wrapper.append(second);
  document.body.append(wrapper);
  selector.start();
  flush();

  assert.deepEqual(capture.getAllImages().map(({ src }) => src).sort(), [
    'https://example.test/original.jpg', 'https://example.test/other-preview.jpg', 'https://example.test/preview.jpg',
  ]);
  assert.equal(selector.controls.get(image).size, 1);
  const control = getControl(selector, image);
  control.input.checked = true;
  control.input.dispatchEvent(new Event('change'));
  assert.deepEqual(changes, [{ src: 'https://example.test/original.jpg', checked: true }]);
  assert.ok(getControl(selector, second).input.checked);
});

test('a picture uses a larger captured candidate from the matching responsive source', (t) => {
  const { document, selector, appendImage, flush } = setup(t);
  const capture = new ImageCapture();
  selector.getTargets = (element) => capture.getPageImageTargets(element);
  const picture = document.createElement('picture');
  const active = document.createElement('source');
  active.srcset = '/wide.jpg 1200w, /current.jpg 300w';
  const unrelated = document.createElement('source');
  unrelated.srcset = '/different.jpg 1800w';
  const image = appendImage(0, '/fallback.jpg');
  image.currentSrc = '/current.jpg';
  picture.append(unrelated, active, image);
  document.body.append(picture);
  selector.start();
  flush();

  assert.equal(selector.controls.size, 1);
  assert.equal(getControl(selector, image).src, 'https://example.test/wide.jpg');
  assert.ok(capture.getAllImages().some(({ src }) => src === getControl(selector, image).src));
});

test('a narrow visible strip and full coverage both keep the full-size checkbox at the upper right', (t) => {
  const { document, window, selector, appendImage, flush, changes } = setup(t);
  const image = appendImage();
  const panel = document.createElement('div');
  panel.style.backgroundColor = 'rgb(255, 255, 255)';
  let exposedWidth = 4;
  document.elementsFromPoint = (x) => x < exposedWidth ? [image] : [panel, image];
  selector.start();
  flush();

  const control = getControl(selector, image);
  assert.equal(control.size, 18);
  assert.equal(control.left, 76);
  assert.equal(control.top, 6);
  control.input.checked = true;
  control.input.dispatchEvent(new Event('change'));
  exposedWidth = 0;
  window.dispatchEvent(new Event('scroll'));
  flush();
  assert.equal(getControl(selector, image).left, 76);
  assert.ok(getControl(selector, image).input.checked);
  exposedWidth = 30;
  window.dispatchEvent(new Event('scroll'));
  flush();
  assert.ok(control.left > 11 && control.left <= 12);
  assert.equal(control.top, 6);
  assert.ok(control.input.checked);
  assert.equal(changes.length, 1);
});

test('a clear region inside the image can hold the full-size checkbox', (t) => {
  const { document, selector, appendImage, flush } = setup(t);
  const image = appendImage();
  const cover = document.createElement('div');
  cover.style.backgroundColor = 'rgb(0, 0, 0)';
  document.body.append(cover);
  document.elementsFromPoint = (x, y) => (
    x >= 30 && x < 55 && y >= 30 && y < 55 ? [image] : [cover, image]
  );

  selector.start();
  flush();
  const { left, top, size } = getControl(selector, image);
  assert.equal(size, 18);
  assert.ok(left >= 30 && left + size <= 55);
  assert.ok(top >= 30 && top + size <= 55);
});

test('opaque coverage has a bounded hit-test cost per image', (t) => {
  const { document, selector, appendImage, flush } = setup(t);
  const cover = document.createElement('div');
  cover.style.backgroundColor = 'rgb(0, 0, 0)';
  document.body.append(cover);
  let topHits = 0;
  let stackHits = 0;
  document.elementFromPoint = () => { topHits++; return cover; };
  document.elementsFromPoint = () => { stackHits++; return [cover]; };
  for (let index = 0; index < 6; index++) appendImage(index * 110);

  selector.start();
  flush();
  assert.equal(selector.controls.size, 6);
  assert.ok(topHits > 0 && topHits <= 6 * 148);
  assert.equal(stackHits, 0);
});

test('placement resumes across frames when its time budget is exhausted', (t) => {
  const { selector, appendImage, flush, frames } = setup(t);
  for (let index = 0; index < 7; index++) appendImage(index * 110);
  selector.start();
  flush();
  let time = 0;
  t.mock.method(performance, 'now', () => { time += 2; return time; });

  selector.queueRefresh();
  flush();
  assert.ok(selector.placementWork);
  assert.equal(frames.size, 1);
  for (let frame = 0; frame < 6 && frames.size; frame++) flush();
  assert.equal(selector.placementWork, null);
  assert.equal(selector.controls.size, 7);
});

test('SVG URLs are captured without controls while raster SVG references and visible posters get controls', (t) => {
  const { document, selector, flush } = setup(t);
  const capture = new ImageCapture();
  selector.getTargets = (element, posterVisible) => capture.getPageImageTargets(element, posterVisible);
  const svgImage = document.createElement('image');
  svgImage.href = { baseVal: '/drawing.png' };
  svgImage.bounds = { left: 0, top: 0, right: 100, bottom: 100 };
  const video = document.createElement('video');
  video.setAttribute('poster', '/poster.jpg');
  video.bounds = { left: 150, top: 0, right: 250, bottom: 100 };
  const audio = document.createElement('audio');
  audio.setAttribute('poster', '/audio.jpg');
  const svg = document.createElement('img');
  svg.src = '/drawing.svg#views';
  svg.bounds = { left: 280, top: 0, right: 380, bottom: 100 };
  document.body.append(svgImage, video, audio, svg);
  document.elementsFromPoint = (x) => [x < 100 ? svgImage : x < 260 ? video : svg];
  selector.start();
  flush();

  assert.equal(capture.getAllImages().length, 4);
  assert.deepEqual([...selector.controls.keys()], [svgImage, video]);
  video.currentTime = 2;
  selector.rescan();
  flush();
  assert.deepEqual([...selector.controls.keys()], [svgImage]);
});

test('capture keeps all responsive URLs and gives intrinsic dimensions only to the displayed URL', (t) => {
  const { document, appendImage } = setup(t);
  const capture = new ImageCapture();
  document.baseURI = 'https://example.test/sub/';
  const thumbnail = 'https://i0.hdslb.com/bfs/archive/cover.jpg@100w.webp?token=keep#view';
  const highQuality = 'https://i0.hdslb.com/bfs/archive/cover.jpg@3840w.webp?token=keep#view';
  const gif = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
  const image = appendImage(0, 'default');
  image.currentSrc = thumbnail;
  image.srcset = thumbnail + ' 100w, ' + gif + ' 200w, later.jpg 800w';
  image.setAttribute('data-srcset', 'small.png 1x, large.png 2x');
  image.naturalWidth = 100;
  image.naturalHeight = 80;

  const images = new Map(capture.getAllImages().map((item) => [item.src, item]));
  assert.deepEqual([...images.keys()].sort(), [
    thumbnail, highQuality, gif, 'https://example.test/sub/default', 'https://example.test/sub/later.jpg',
    'https://example.test/sub/small.png', 'https://example.test/sub/large.png',
  ].sort());
  assert.equal(images.get(thumbnail).width, 100);
  assert.equal(images.get(highQuality).width, 0);
  assert.equal(images.get(gif).width, 0);
  assert.equal(capture.getPageImageTargets(image).get('image').src, highQuality);
});

test('deep scans include open shadows, readable frames, generated images and canvas snapshots', (t) => {
  const { document, window, appendImage } = setup(t);
  const capture = new ImageCapture();
  const host = document.createElement('div');
  const shadow = host.attachShadow();
  const shadowImage = appendImage(0, '/shadow.png');
  shadow.append(shadowImage);
  const frame = document.createElement('iframe');
  const framed = appendImage(0, '/frame.png');
  framed.remove();
  frame.contentDocument = { querySelectorAll: () => [framed] };
  const canvas = document.createElement('canvas');
  canvas.width = 10;
  canvas.height = 8;
  let snapshotCount = 0;
  canvas.toDataURL = () => 'data:image/png;base64,' + ++snapshotCount;
  const getStyle = window.getComputedStyle;
  window.getComputedStyle = (element, pseudo) => host === element && pseudo === '::before'
    ? { content: 'url("/generated.png")' }
    : getStyle(element, pseudo);
  document.body.append(host, frame, canvas);

  assert.deepEqual(capture.getAllImages(), []);
  capture.setDeep(true);
  const result = capture.getAllImages();
  assert.deepEqual(result.map(({ src }) => src).sort(), [
    'data:image/png;base64,1', 'https://example.test/frame.png',
    'https://example.test/generated.png', 'https://example.test/shadow.png',
  ]);
  assert.equal(result.find(({ type }) => type === 'canvas').width, 10);
  capture.getAllImages();
  assert.equal(snapshotCount, 1);
  capture.getAllImages({ refreshCanvases: true });
  assert.equal(snapshotCount, 2);
});

test('size changes apply immediately and remain capped by a tiny image', (t) => {
  const { selector, appendImage, flush } = setup(t);
  const full = appendImage();
  const tiny = appendImage(120);
  tiny.bounds = { left: 120, top: 0, right: 123, bottom: 2 };
  selector.start();
  flush();
  assert.equal(getControl(selector, full).label.style.width, '18px');
  assert.equal(getControl(selector, tiny).label.style.width, '2px');

  selector.setCheckboxSize(48);
  flush();
  assert.equal(getControl(selector, full).label.style.width, '48px');
  assert.equal(getControl(selector, tiny).label.style.width, '2px');
});
