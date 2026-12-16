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
        if (part === 'a[href]') return this.localName === 'a' && this.attributes.has('href');
        if (part === '[role="img"]') return this.getAttribute('role') === 'img';
        if (part === '[style*="background" i]') return /background/i.test(this.getAttribute('style') ?? '');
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
    if (tag.startsWith('dialog:modal, ')) return document.modals ?? [];
    return document.documentElement.querySelectorAll(tag);
  };
  document.querySelector = (selector) => document.querySelectorAll(selector)[0] ?? null;
  document.elementsFromPoint = (x, y) => document.querySelectorAll('img').filter(({ bounds }) => (
    x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom
  ));
  document.elementFromPoint = (x, y) => document.elementsFromPoint(x, y)[0];
  window.location = new URL('https://example.test/');
  window.getComputedStyle = (element) => ({
    overflowX: 'visible', overflowY: 'visible', position: 'static',
    backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none',
    boxShadow: 'none', borderStyle: 'none', content: 'none', ...element.style,
  });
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
    getSource: (image) => image.src,
    isSelected: (src) => selected.has(src),
    onSelectionChange: (src, checked) => {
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
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((callback) => callback());
  }

  function tick() {
    for (const callback of intervals.values()) callback();
    flush();
  }

  return { document, window, selector, frames, intervals, changes, selected, appendImage, flush, tick };
}

test('refresh coalesces events and the checkbox hides without moving to another corner', (t) => {
  const { document, window, selector, frames, appendImage, flush } = setup(t);
  const image = appendImage();
  selector.start();
  selector.intersectionObserver.notify([{ target: image, isIntersecting: true }]);
  window.dispatchEvent(new Event('scroll'));
  window.dispatchEvent(new Event('resize'));
  assert.equal(frames.size, 1);
  flush();

  const control = selector.controls.get(image);
  assert.equal(control.label.style.left, '76px');
  assert.equal(control.label.style.width, '18px');
  assert.equal(control.label.style.top, '6px');
  const writes = control.label.writes + control.input.writes;
  document.elementsFromPoint = () => [selector.host, image];
  selector.scheduleRefresh();
  flush();
  assert.equal(selector.controls.get(image), control);
  assert.equal(control.label.writes + control.input.writes, writes);

  const panel = document.createElement('div');
  panel.id = 'id-panel';
  document.elementsFromPoint = (x) => x >= 70 ? [panel, image] : [selector.host, image];
  selector.mutationObserver.notify([{ type: 'attributes', target: panel }]);
  flush();
  assert.equal(selector.controls.size, 0);

  document.elementsFromPoint = () => [image];
  image.bounds = { left: 0, top: -10, right: 100, bottom: 90 };
  window.dispatchEvent(new Event('scroll'));
  flush();
  assert.equal(selector.controls.size, 0);

  image.bounds = { left: 0, top: 0, right: 100, bottom: 100 };
  window.dispatchEvent(new Event('scroll'));
  flush();
  assert.equal(selector.controls.get(image).label.style.left, '76px');
  assert.equal(selector.controls.get(image).label.style.top, '6px');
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
  assert.ok(!selector.intersectionObserver.targets.has(image));
  selector.stop();
  assert.equal(frames.size, 0);
  assert.equal(selector.mutationObserver.targets.size, 0);
  assert.equal(selector.resizeObserver.targets.size, 0);
  assert.equal(selector.host, null);
  window.dispatchEvent(new Event('scroll'));
  assert.equal(frames.size, 0);
});

test('selection syncs duplicate URLs and rejects a click after an image node changes source', (t) => {
  const { selector, appendImage, changes, selected, flush } = setup(t);
  const image = appendImage();
  const duplicate = appendImage(150);
  selector.start();
  selector.intersectionObserver.notify([image, duplicate].map((target) => ({ target, isIntersecting: true })));
  flush();
  const control = selector.controls.get(image);
  const other = selector.controls.get(duplicate);
  const click = (input) => {
    input.checked = !input.checked;
    input.dispatchEvent(new Event('change'));
  };

  click(control.input);
  assert.equal(other.input.checked, true);
  image.src = 'replacement.png';
  image.alt = 'Replacement';
  click(control.input);
  assert.deepEqual(changes, [{ src: 'image.png', checked: true }]);
  assert.equal(control.input.checked, true);
  flush();
  assert.equal(selector.controls.get(image), control);
  assert.equal(control.input.checked, false);
  assert.equal(control.input.attributes.get('aria-label'), '选择图片：Replacement');
  assert.equal(other.input.checked, true);

  selector.stop();
  assert.deepEqual([...selected], ['image.png']);
});

test('a transparent hit target within the same card leaves the thumbnail selectable', (t) => {
  const { document, selector, appendImage, flush } = setup(t);
  const image = appendImage();
  const card = document.createElement('div');
  const link = document.createElement('a');
  link.bounds = image.bounds;
  card.append(image, link);
  document.body.append(card);
  document.elementsFromPoint = () => [link, image];

  selector.start();
  selector.intersectionObserver.notify([{ target: image, isIntersecting: true }]);
  flush();
  assert.ok(selector.controls.has(image));

  link.style.backgroundColor = 'rgb(0, 0, 0)';
  selector.scheduleRefresh();
  flush();
  assert.equal(selector.controls.size, 0);
});

test('modal scope hides background controls even when the backdrop passes through pointer events', (t) => {
  const { document, selector, appendImage, flush } = setup(t);
  const tile = appendImage();
  const displayed = appendImage(150);
  const modal = document.createElement('div');
  modal.append(displayed);
  document.body.append(modal);
  selector.start();
  selector.intersectionObserver.notify([tile, displayed].map((target) => ({ target, isIntersecting: true })));
  flush();
  const { input } = selector.controls.get(tile);
  input.checked = true;
  input.dispatchEvent(new Event('change'));

  document.modals = [modal];
  selector.scheduleRefresh();
  flush();
  assert.deepEqual([...selector.controls.keys()], [displayed]);

  modal.hidden = true;
  displayed.hidden = true;
  selector.scheduleRefresh();
  flush();
  assert.deepEqual([...selector.controls.keys()], [tile]);
  assert.ok(selector.controls.get(tile).input.checked);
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
  assert.equal(selector.controls.get(moved).label.style.top, '126px');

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

test('a lazy thumbnail gains a checkbox when its source list becomes available', (t) => {
  const { selector, appendImage, flush } = setup(t);
  const capture = new ImageCapture();
  selector.getSource = (image) => capture.getImageElementSrc(image);
  const image = appendImage(0, 'data:image/gif;base64,placeholder');
  selector.start();
  selector.intersectionObserver.notify([{ target: image, isIntersecting: true }]);
  flush();
  assert.equal(selector.controls.size, 0);

  image.setAttribute('data-srcset', '/thumb.jpg 320w, /full.jpg 1024w');
  selector.mutationObserver.notify([{ type: 'attributes', target: image }]);
  flush();
  assert.equal(selector.controls.get(image)?.src, 'https://example.test/thumb.jpg');
});

test('background cards gain and update a checkbox when their computed image changes', (t) => {
  const { document, selector, flush, tick, changes } = setup(t);
  const capture = new ImageCapture();
  selector.getSource = (element) => capture.getBackgroundImageSrc(element);
  const card = document.createElement('div');
  card.setAttribute('role', 'img');
  card.setAttribute('aria-label', 'Mountain');
  card.bounds = { left: 0, top: 240, right: 100, bottom: 340 };
  const caption = document.createElement('span');
  card.append(caption);
  document.body.append(card);
  document.elementsFromPoint = () => [caption, card];
  selector.start();
  flush();
  assert.equal(selector.controls.size, 0);

  card.style.backgroundImage = 'linear-gradient(transparent, black), url("/mountain.jpg")';
  tick();
  const control = selector.controls.get(card);
  assert.equal(control.src, 'https://example.test/mountain.jpg');
  assert.equal(control.label.style.left, '76px');
  assert.equal(control.label.style.top, '246px');

  card.style.backgroundImage = 'url("/valley.jpg")';
  tick();
  assert.equal(selector.controls.get(card), control);
  control.input.checked = true;
  control.input.dispatchEvent(new Event('change'));
  assert.deepEqual(changes, [{ src: 'https://example.test/valley.jpg', checked: true }]);
});
