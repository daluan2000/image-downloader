import test from 'node:test';
import assert from 'node:assert/strict';

import { createRateLimiter } from '../runtime/rateLimit.js';
import { enableDraggable } from '../ui/draggable.js';
import { enableResizable } from '../ui/resizable.js';

function installClock(t) {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  const window = {
    innerWidth: 800,
    innerHeight: 800,
    setTimeout(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, due: now + delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  const previousWindow = globalThis.window;
  globalThis.window = window;
  t.after(() => { globalThis.window = previousWindow; });
  t.mock.method(performance, 'now', () => now);

  return (end) => {
    for (;;) {
      const next = [...timers].sort(([, a], [, b]) => a.due - b.due)[0];
      if (!next || next[1].due > end) break;
      const [id, { callback, due }] = next;
      now = due;
      timers.delete(id);
      callback();
    }
    now = end;
  };
}

test('the last request is used after the quiet period', (t) => {
  const advance = installClock(t);
  const calls = [];
  const schedule = createRateLimiter((value) => calls.push([performance.now(), value]), {
    wait: 250, maxWait: 1000,
  });

  schedule('first');
  advance(100);
  schedule('last');
  advance(349);
  assert.deepEqual(calls, []);
  advance(350);
  assert.deepEqual(calls, [[350, 'last']]);
});

test('continuous requests run at each deadline and the final request still runs', (t) => {
  const advance = installClock(t);
  const calls = [];
  const schedule = createRateLimiter((value) => calls.push([performance.now(), value]), {
    wait: 250, maxWait: 1000,
  });

  for (let time = 0; time <= 2100; time += 100) {
    advance(time);
    schedule(time);
  }
  assert.deepEqual(calls, [[1000, 900], [2000, 1900]]);
  advance(2350);
  assert.deepEqual(calls.at(-1), [2350, 2100]);
});

test('leading, flush and cancellation honor the latest request and leave no stale timer', (t) => {
  const advance = installClock(t);
  const calls = [];
  const schedule = createRateLimiter((value) => calls.push(value), {
    wait: 500, maxWait: 1000, leading: true,
  });

  schedule('immediate');
  advance(10);
  schedule('ignored');
  schedule('final');
  schedule.flush();
  schedule.flush();
  advance(20);
  schedule('cancelled');
  schedule.cancel();
  advance(2000);
  assert.deepEqual(calls, ['immediate', 'final']);
});

test('drag and resize commit the release coordinates before ending', (t) => {
  const advance = installClock(t);
  const document = new EventTarget();
  document.body = { style: {} };
  const previousDocument = globalThis.document;
  globalThis.document = document;
  t.after(() => { globalThis.document = previousDocument; });

  const target = new EventTarget();
  target.style = {};
  target.offsetWidth = 350;
  target.offsetHeight = 250;
  target.getBoundingClientRect = () => ({ left: 10, top: 10 });
  target.setPointerCapture = () => {};
  target.hasPointerCapture = () => false;
  const send = (element, name, x, y) => {
    element.dispatchEvent(Object.assign(new Event(name, { cancelable: true }), {
      clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0,
    }));
  };

  let finalPosition;
  const stopDrag = enableDraggable({ target, onDragEnd: () => { finalPosition = target.style.left; } });
  send(target, 'pointerdown', 10, 10);
  send(target, 'pointermove', 50, 50);
  assert.equal(target.style.left, '10px');
  send(target, 'pointerup', 60, 60);
  assert.equal(finalPosition, '60px');
  stopDrag();

  let finalSize;
  const stopResize = enableResizable({ target, onResizeEnd: () => { finalSize = target.style.width; } });
  send(target, 'mousedown', 10, 10);
  send(document, 'mousemove', 50, 50);
  assert.equal(target.style.width, undefined);
  send(document, 'mouseup', 10, 10);
  assert.equal(finalSize, '350px');
  stopResize();
  advance(100);
  assert.equal(target.style.left, '60px');
  assert.equal(target.style.width, '350px');
});
