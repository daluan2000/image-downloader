import { getComposedParent, getElementWindow, getFrameElement, splitCssLayers } from '../images/imageSources.js';

export function intersectBounds(bounds, clip) {
  return {
    left: Math.max(bounds.left, clip.left),
    top: Math.max(bounds.top, clip.top),
    right: Math.min(bounds.right, clip.right),
    bottom: Math.min(bounds.bottom, clip.bottom),
  };
}

export function hasArea(bounds) {
  return Boolean(bounds && bounds.right > bounds.left && bounds.bottom > bounds.top);
}

function box(left, top, width, height) {
  return { left, top, right: left + width, bottom: top + height };
}

function scaleFor(element, bounds) {
  return {
    x: element.offsetWidth ? (bounds.right - bounds.left) / element.offsetWidth : 1,
    y: element.offsetHeight ? (bounds.bottom - bounds.top) / element.offsetHeight : 1,
  };
}

function getFrameBox(frame) {
  const rect = frame.getBoundingClientRect();
  const scale = scaleFor(frame, rect);
  const left = rect.left + (frame.clientLeft || 0) * scale.x;
  const top = rect.top + (frame.clientTop || 0) * scale.y;
  return { left, top, scale, bounds: box(left, top, frame.clientWidth * scale.x, frame.clientHeight * scale.y) };
}

export function projectBounds(bounds, ownerDocument) {
  let projected = bounds;
  for (let frame = getFrameElement(ownerDocument); frame; frame = getFrameElement(frame.ownerDocument)) {
    const { left, top, scale, bounds: frameBounds } = getFrameBox(frame);
    projected = intersectBounds({
      left: left + projected.left * scale.x,
      top: top + projected.top * scale.y,
      right: left + projected.right * scale.x,
      bottom: top + projected.bottom * scale.y,
    }, frameBounds);
  }
  return projected;
}

function getClippingBounds(element, cache) {
  if (cache.has(element)) return cache.get(element);

  const { overflowX, overflowY } = getElementWindow(element).getComputedStyle(element);
  let bounds = null;
  const clipX = overflowX && overflowX !== 'visible';
  const clipY = overflowY && overflowY !== 'visible';
  if (clipX || clipY) {
    const rect = element.getBoundingClientRect();
    if (rect) {
      const scale = scaleFor(element, rect);
      const left = rect.left + (element.clientLeft || 0) * scale.x;
      const top = rect.top + (element.clientTop || 0) * scale.y;
      // Project the measured box before extending its non-clipping axis.
      const projected = projectBounds(box(left, top, element.clientWidth * scale.x, element.clientHeight * scale.y), element.ownerDocument);
      bounds = {
        left: clipX ? projected.left : -Infinity,
        right: clipX ? projected.right : Infinity,
        top: clipY ? projected.top : -Infinity,
        bottom: clipY ? projected.bottom : Infinity,
      };
    }
  }
  cache.set(element, bounds);
  return bounds;
}

export function clipImageBounds(image, bounds, clipCache) {
  let clipped = bounds;
  for (let parent = getComposedParent(image); parent && parent !== document.documentElement; parent = getComposedParent(parent)) {
    const clip = getClippingBounds(parent, clipCache);
    if (clip) clipped = intersectBounds(clipped, clip);
  }
  return clipped;
}

function length(value, reference) {
  if (!value) return null;
  if (value.endsWith('%')) return parseFloat(value) * reference / 100;
  if (value === '0' || value.endsWith('px')) return parseFloat(value);
  return null;
}

function position(value, freeSpace, end) {
  if (value === 'center') return freeSpace / 2;
  if (value === end) return freeSpace;
  const calc = /^calc\(([-\d.]+)%\s*([+-])\s*([\d.]+)px\)$/.exec(value);
  if (calc) return Number(calc[1]) * freeSpace / 100 + Number(calc[2] + calc[3]);
  return length(value, freeSpace) ?? 0;
}

function layerValue(value, index) {
  const layers = splitCssLayers(value);
  return layers[index % layers.length];
}

function getPaddingBox(bounds, style, scale, includePadding) {
  const edge = (border, padding) => (parseFloat(border) || 0) + (includePadding ? 0 : parseFloat(padding) || 0);
  return {
    top: bounds.top + edge(style.borderTopWidth, style.paddingTop) * scale.y,
    left: bounds.left + edge(style.borderLeftWidth, style.paddingLeft) * scale.x,
    right: bounds.right - edge(style.borderRightWidth, style.paddingRight) * scale.x,
    bottom: bounds.bottom - edge(style.borderBottomWidth, style.paddingBottom) * scale.y,
  };
}

export function getPseudoBounds(element, bounds, style, view) {
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return null;
  let containing = bounds;
  if (style.position === 'fixed') {
    containing = box(0, 0, view.innerWidth, view.innerHeight);
  } else if (style.position === 'absolute') {
    const parent = view.getComputedStyle(element).position === 'static' ? element.offsetParent : element;
    containing = parent?.getBoundingClientRect() || bounds;
  }

  const availableWidth = containing.right - containing.left;
  const availableHeight = containing.bottom - containing.top;
  const width = length(style.width, availableWidth) ?? (bounds.right - bounds.left);
  const height = length(style.height, availableHeight) ?? (bounds.bottom - bounds.top);
  const right = length(style.right, availableWidth);
  const bottom = length(style.bottom, availableHeight);
  const left = length(style.left, availableWidth);
  const top = length(style.top, availableHeight);
  return box(
    left !== null ? containing.left + left : right !== null ? containing.right - right - width : bounds.left,
    top !== null ? containing.top + top : bottom !== null ? containing.bottom - bottom - height : bounds.top,
    width, height,
  );
}

function getObjectBounds(element, target, bounds, style, scale) {
  const content = getPaddingBox(bounds, style, scale, false);
  if (!style.objectFit || style.objectFit === 'fill' || style.objectFit === 'cover') return content;

  const intrinsicWidth = target.type === 'canvas' ? element.width : element.naturalWidth;
  const intrinsicHeight = target.type === 'canvas' ? element.height : element.naturalHeight;
  if (!intrinsicWidth || !intrinsicHeight) return content;

  const availableWidth = (content.right - content.left) / scale.x;
  const availableHeight = (content.bottom - content.top) / scale.y;
  const contain = Math.min(availableWidth / intrinsicWidth, availableHeight / intrinsicHeight);
  const factor = style.objectFit === 'none' ? 1 : style.objectFit === 'scale-down' ? Math.min(1, contain) : contain;
  const width = intrinsicWidth * factor * scale.x;
  const height = intrinsicHeight * factor * scale.y;
  const [x = '50%', y = '50%'] = (style.objectPosition || '').split(/\s+/).filter(Boolean);
  const left = content.left + position(x, content.right - content.left - width, 'right');
  const top = content.top + position(y, content.bottom - content.top - height, 'bottom');
  return intersectBounds(box(left, top, width, height), content);
}

function getBackgroundBounds(target, bounds, style, scale, getDimensions) {
  const index = target.layerIndex ?? 0;
  const origin = layerValue(style.backgroundOrigin, index);
  const clip = layerValue(style.backgroundClip, index);
  const boxes = {
    'border-box': bounds,
    'padding-box': getPaddingBox(bounds, style, scale, true),
    'content-box': getPaddingBox(bounds, style, scale, false),
  };
  const area = boxes[origin] || boxes['padding-box'];
  const clipBox = boxes[clip] || bounds;
  let repeat = layerValue(style.backgroundRepeat, index);
  if (repeat === 'repeat-x') repeat = 'repeat no-repeat';
  if (repeat === 'repeat-y') repeat = 'no-repeat repeat';
  if (!repeat.includes('no-repeat')) return clipBox;
  const [repeatX, repeatY = repeatX] = repeat.split(/\s+/);
  const availableWidth = (area.right - area.left) / scale.x;
  const availableHeight = (area.bottom - area.top) / scale.y;
  const [sizeX, sizeY = 'auto'] = layerValue(style.backgroundSize, index).split(/\s+/);
  const dimensions = length(sizeX, availableWidth) === null || length(sizeY, availableHeight) === null
    ? getDimensions(target.displayedSrc)
    : null;
  const intrinsicWidth = dimensions?.width / (target.density || 1);
  const intrinsicHeight = dimensions?.height / (target.density || 1);
  let width = length(sizeX, availableWidth);
  let height = length(sizeY, availableHeight);
  if ((sizeX === 'contain' || sizeX === 'cover') && intrinsicWidth && intrinsicHeight) {
    const fit = sizeX === 'contain' ? Math.min : Math.max;
    const factor = fit(availableWidth / intrinsicWidth, availableHeight / intrinsicHeight);
    width = intrinsicWidth * factor;
    height = intrinsicHeight * factor;
  }
  width ??= height && intrinsicWidth && intrinsicHeight ? height * intrinsicWidth / intrinsicHeight : intrinsicWidth;
  height ??= width && intrinsicWidth && intrinsicHeight ? width * intrinsicHeight / intrinsicWidth : intrinsicHeight;
  const restrictX = repeatX === 'no-repeat' && width > 0;
  const restrictY = repeatY === 'no-repeat' && height > 0;
  const posX = layerValue(style.backgroundPositionX, index);
  const posY = layerValue(style.backgroundPositionY, index);
  const left = area.left + position(posX, availableWidth - width, 'right') * scale.x;
  const top = area.top + position(posY, availableHeight - height, 'bottom') * scale.y;
  return intersectBounds(clipBox, {
    left: restrictX ? left : -Infinity,
    top: restrictY ? top : -Infinity,
    right: restrictX ? left + width * scale.x : Infinity,
    bottom: restrictY ? top + height * scale.y : Infinity,
  });
}

export function getTargetBounds(element, target, getDimensions, elementBounds) {
  let bounds = elementBounds;
  if (!bounds) return null;
  const view = getElementWindow(element);
  const style = view.getComputedStyle(element, target.pseudo || null);
  let scale = scaleFor(element, bounds);
  if (target.pseudo) {
    bounds = getPseudoBounds(element, bounds, style, view);
    if (!bounds) return null;
    scale = { x: 1, y: 1 };
  }
  if (target.type === 'img' || target.type === 'canvas') {
    bounds = getObjectBounds(element, target, bounds, style, scale);
  } else if (target.type === 'background') {
    bounds = getBackgroundBounds(target, bounds, style, scale, getDimensions);
  }
  return projectBounds(bounds, element.ownerDocument);
}

export function getHitContexts(element) {
  const contexts = [];
  let root = element.getRootNode?.() ?? element.ownerDocument;
  while (root) {
    const boundary = root.host ?? getFrameElement(root);
    if (!boundary) break;
    contexts.unshift({ root, boundary, frame: !root.host });
    root = boundary.getRootNode?.() ?? boundary.ownerDocument;
  }
  return contexts;
}

export function hitPointInFrame(frame, x, y) {
  const { left, top, scale } = getFrameBox(frame);
  return { x: (x - left) / scale.x, y: (y - top) / scale.y };
}
