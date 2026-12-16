import { enhanceImageUrl } from './imageEnhancers.js';
import { ImageFormatResolver } from './imageFormatResolver.js';
import {
  getComposedParent, getElementWindow, parseCssImages, parseSrcset, splitCssLayers, walkImageRoots,
} from './imageSources.js';
import { normalizeCapturedImageUrl } from './imageUrl.js';

const DOWNLOADER_UI_SELECTOR = '#id-panel, #id-floating-btn, #id-page-image-overlay';
const ORIGINAL_ATTRIBUTES = ['data-original', 'data-src-hq'];
export const LAZY_IMAGE_ATTRIBUTES = [
  'data-src', 'data-original', 'data-lazy', 'data-srcset', 'data-lazy-src', 'data-src-hq',
  'data:image', 'data-image', 'data-ks-lazyload', 'data-url', 'data-ks-observersrc',
];

const visibleImageTypes = new Set(['img', 'svg-image', 'embedded-image', 'canvas', 'media-poster', 'background', 'css-image']);
const IMAGE_LINK_PATH = /\.(?:apng|avif|bmp|gif|heic|heif|ico|jpe?g|jfif|jxl|png|svgz?|tiff?|a?webp)(?:[?#]|$)/i;

function isImageElement(element) {
  return element.localName === 'img'
    || (element.localName === 'input' && element.getAttribute('type')?.toLowerCase() === 'image');
}

function getSvgHref(element) {
  return element.href?.baseVal || element.getAttribute('href') || element.getAttribute('xlink:href');
}

function getSrcset(element) {
  return parseSrcset(element.srcset || element.getAttribute('srcset'));
}

function getLazySrcset(element) {
  return parseSrcset(element.getAttribute('data-srcset'));
}

function isSupportedCssMime(mime) {
  return !mime || /^image\/(?:svg\+xml|png|apng|gif|jpeg|jfif|bmp|x-icon|vnd\.microsoft\.icon|webp|avif)$/i.test(mime);
}

export class ImageCapture {
  constructor() {
    this.deep = false;
    this.canvasSnapshots = new WeakMap();
    this.formats = new ImageFormatResolver(() => this.onImageFormatChanged?.());
  }

  setDeep(enabled) {
    this.deep = Boolean(enabled);
  }

  getRoots() {
    return walkImageRoots(document, this.deep, (element) => this.isDownloaderUiElement(element));
  }

  *getElements() {
    for (const root of this.getRoots()) {
      yield* root.querySelectorAll('*');
    }
  }

  getAllImages({ refreshCanvases = false } = {}) {
    const imagesByUrl = new Map();
    this.pathSegmentCache = new WeakMap();
    try {
      for (const element of this.getElements()) {
        for (const candidate of this.getImageCandidates(element, { capture: true, refreshCanvases })) {
          const image = this.createImageInfo(candidate, element);
          const previous = imagesByUrl.get(image.src);
          if (previous && !image.width) {
            image.width = previous.width;
            image.height = previous.height;
          }
          imagesByUrl.set(image.src, image);

          const enhanced = this.getEnhancedSrc(candidate.src);
          if (enhanced && !imagesByUrl.has(enhanced)) {
            imagesByUrl.set(enhanced, this.createImageInfo({ type: 'enhanced', src: enhanced }, element));
          }
        }
      }
    } finally {
      this.pathSegmentCache = null;
    }
    return [...imagesByUrl.values()];
  }

  getImageCandidates(element, { capture = false, refreshCanvases = false } = {}) {
    if (this.isDownloaderUiElement(element)) return [];

    const candidates = [];
    const add = (url, type, details = {}) => {
      const src = this.getImageSrc(url, element);
      if (src) candidates.push({ src, type, ...details });
    };
    const addSrcset = (entries, type, mime) => {
      for (const { url, density, unit } of entries) add(url, type, { density, unit, mime });
    };

    const { localName } = element;
    if (isImageElement(element)) {
      const displayed = this.getImageElementSrc(element);
      add(displayed, 'img', { slot: 'image', displayed: true });
      if (capture) {
        add(element.src || element.getAttribute('src'), 'img');
        addSrcset(getSrcset(element), 'source');
      }
      const linked = this.getLinkedOriginal(element);
      if (linked) add(linked.src, 'linked-image', { mime: linked.mime });
    } else if (localName === 'image') {
      add(getSvgHref(element), 'svg-image', { slot: 'image', displayed: true });
    } else if (localName === 'object' || localName === 'embed') {
      const mime = element.getAttribute('type');
      if (/^image\//i.test(mime)) {
        const attribute = localName === 'object' ? 'data' : 'src';
        add(element.getAttribute(attribute), 'embedded-image', { slot: 'image', displayed: true, mime });
      }
    } else if (capture && localName === 'source' && element.parentElement?.localName === 'picture') {
      addSrcset(getSrcset(element), 'source', element.type || element.getAttribute('type'));
    } else if (localName === 'video' || (capture && localName === 'audio')) {
      add(element.getAttribute('poster'), 'media-poster', { slot: 'image', displayed: true });
    } else if (capture && localName === 'link' && element.matches('link[rel*="icon"], link[rel*="image"], link[as="image"]')) {
      add(element.href, 'icon');
      addSrcset(parseSrcset(element.getAttribute('imagesrcset')), 'source');
    }

    const view = getElementWindow(element);
    const addCss = (style, property, type, pseudo = '') => {
      const value = style[property];
      if (!value || value === 'none' || style.display === 'none') return;
      splitCssLayers(value).forEach((layer, index) => {
        const images = parseCssImages(layer);
        const active = images.filter(({ mime }) => isSupportedCssMime(mime))
          .sort((a, b) => a.density - b.density);
        const displayed = active.find(({ density }) => density >= (view.devicePixelRatio || 1)) || active.at(-1);
        for (const image of images) {
          add(image.url, type, {
            slot: (pseudo || 'element') + ':' + property + ':' + index,
            pseudo, property, layerIndex: index, density: image.density,
            mime: image.mime, displayed: image === displayed,
          });
        }
      });
    };
    const style = view.getComputedStyle(element);
    addCss(style, 'backgroundImage', 'background');

    if (this.deep) {
      if (capture && localName === 'svg' && !element.ownerSVGElement) {
        add(this.snapshotSvg(element), 'inline-svg');
      } else if (localName === 'canvas') {
        add(this.snapshotCanvas(element, refreshCanvases), 'canvas', { slot: 'image', displayed: true });
      } else if (localName === 'use' && capture) {
        const href = getSvgHref(element);
        if (href && !href.startsWith('#')) add(href, 'svg-image');
      }
      addCss(style, 'content', 'css-image');
      addCss(style, 'borderImageSource', 'css-image');
      if (style.display === 'list-item') addCss(style, 'listStyleImage', 'css-image');
      for (const pseudo of ['::before', '::after']) {
        const pseudoStyle = view.getComputedStyle(element, pseudo);
        if (!pseudoStyle.content || ['none', 'normal'].includes(pseudoStyle.content)) continue;
        if (!capture && ['hidden', 'collapse'].includes(pseudoStyle.visibility)) continue;
        addCss(pseudoStyle, 'backgroundImage', 'background', pseudo);
        addCss(pseudoStyle, 'content', 'css-image', pseudo);
        addCss(pseudoStyle, 'borderImageSource', 'css-image', pseudo);
      }
    }

    if (!capture) return candidates;

    for (const attribute of LAZY_IMAGE_ATTRIBUTES) {
      if (attribute === 'data-srcset') {
        addSrcset(getLazySrcset(element), 'lazy', element.localName === 'source' ? element.type : undefined);
      } else {
        add(element.getAttribute(attribute), 'lazy');
      }
    }
    return candidates;
  }

  getImageElementSrc(image) {
    for (const value of [image.currentSrc, image.src, image.getAttribute('src')]) {
      const src = this.getImageSrc(value, image);
      if (src) return src;
    }
    for (const attribute of LAZY_IMAGE_ATTRIBUTES) {
      const value = attribute === 'data-srcset' ? getLazySrcset(image)[0]?.url : image.getAttribute(attribute);
      const src = this.getImageSrc(value, image);
      if (src) return src;
    }
    return null;
  }

  getPageImageTargets(element, posterVisible = true, onPendingFormat) {
    const candidates = this.getImageCandidates(element);
    const targets = new Map();
    const probeSvg = Boolean(element.ownerDocument?.defaultView);
    const isRaster = (src, mime) => this.formats.canSelect(src, mime, probeSvg, onPendingFormat);
    for (const visual of candidates) {
      const { slot, src, type, mime } = visual;
      if (!visual.displayed || !visibleImageTypes.has(type) || targets.has(slot)) continue;
      if (type === 'media-poster' && (element.localName !== 'video' || !posterVisible)) continue;
      if (type === 'img' && element.complete && element.naturalWidth === 0) continue;
      if (!isRaster(src, mime)) continue;

      const sameSlot = candidates.filter((candidate) => candidate.slot === slot);
      const onlyBackground = type === 'background' && !visual.pseudo
        && !candidates.some((candidate) => candidate.slot && candidate.slot !== slot);
      let original = type === 'img' || onlyBackground ? this.getExplicitOriginal(element) : null;
      if (!original && type === 'img') original = this.getWrapperOriginal(element);
      const enhanced = this.getEnhancedSrc(src);
      const linked = candidates.find(({ type }) => type === 'linked-image');
      let preferred = src;
      if (original !== src && isRaster(original)) {
        preferred = original;
      } else if (linked && linked.src !== src && isRaster(linked.src, linked.mime)) {
        preferred = linked.src;
      } else if (isRaster(enhanced)) {
        preferred = enhanced;
      } else if (type === 'img') {
        preferred = this.getPreferredResponsiveSrc(element, src, isRaster);
      } else if (sameSlot.length > 1) {
        const best = sameSlot
          .filter((candidate) => isSupportedCssMime(candidate.mime) && isRaster(candidate.src, candidate.mime))
          .sort((a, b) => b.density - a.density)[0];
        if (best) preferred = best.src;
      }
      targets.set(slot, { ...visual, src: preferred, displayedSrc: src, element });
    }
    return targets;
  }

  getExplicitOriginal(element) {
    for (const attribute of ORIGINAL_ATTRIBUTES) {
      const src = this.getImageSrc(element.getAttribute(attribute), element);
      if (src) return src;
    }
    return null;
  }

  getWrapperOriginal(image) {
    const wrapper = image.parentElement?.closest('[data-original], [data-src-hq]');
    if (!wrapper) return null;
    const previews = wrapper.querySelectorAll('img');
    const { backgroundImage } = getElementWindow(wrapper).getComputedStyle(wrapper);
    if (previews.length === 1 && previews[0] === image && (!backgroundImage || backgroundImage === 'none')) {
      return this.getExplicitOriginal(wrapper);
    }
    return null;
  }

  getLinkedOriginal(image) {
    const link = image.closest('a[href]');
    if (!link) return null;
    const images = link.querySelectorAll('img, input[type="image"]');
    if (images.length !== 1 || images[0] !== image) return null;
    const src = this.getImageSrc(link.href || link.getAttribute('href'), link);
    const mime = link.getAttribute('type');
    return src && (/^image\//i.test(mime) || IMAGE_LINK_PATH.test(src) || src.startsWith('data:image/'))
      ? { src, mime }
      : null;
  }

  getPreferredResponsiveSrc(image, displayedSrc, isRaster) {
    const picture = image.parentElement?.localName === 'picture' ? image.parentElement : null;
    const view = getElementWindow(image);
    const lists = [];
    for (const source of picture?.children ?? []) {
      if (source.localName !== 'source' || (source.media && !view.matchMedia(source.media).matches)) continue;
      lists.push([source, getSrcset(source)], [source, getLazySrcset(source)]);
    }
    lists.push([image, getSrcset(image)], [image, getLazySrcset(image)]);

    for (const [element, entries] of lists) {
      const candidates = entries.map((entry) => ({ ...entry, src: this.getImageSrc(entry.url, element) }));
      const displayed = candidates.find(({ src }) => src === displayedSrc);
      if (!displayed) continue;
      const best = candidates
        .filter(({ src, unit }) => unit === displayed.unit && isRaster(src, element.type))
        .sort((a, b) => b.density - a.density)[0];
      if (best?.density > displayed.density) return best.src;
      return displayedSrc;
    }
    const lazyImage = this.getImageSrc(image.getAttribute('data-src'), image);
    if (displayedSrc.startsWith('data:') && image.naturalWidth <= 2 && image.naturalHeight <= 2) {
      const lazy = getLazySrcset(image).sort((a, b) => b.density - a.density)
        .map(({ url }) => this.getImageSrc(url, image)).find((src) => isRaster(src));
      return lazy || (isRaster(lazyImage) ? lazyImage : displayedSrc);
    }
    if (displayedSrc === this.getImageSrc(image.src, image)) {
      const responsive = getSrcset(image).sort((a, b) => b.density - a.density)
        .map(({ url }) => this.getImageSrc(url, image)).find((src) => isRaster(src));
      return responsive || displayedSrc;
    }
    return displayedSrc;
  }

  getImageSrc(url, element) {
    if (typeof url !== 'string' || !url.trim()) return null;
    const src = normalizeCapturedImageUrl(url.trim(), element?.baseURI || element?.ownerDocument?.baseURI || window.location.href);
    if (!src || !/^(?:https?:|blob:|data:image\/)/i.test(src)) return null;
    return src;
  }

  getEnhancedSrc(src) {
    if (!/^https?:/i.test(src)) return null;
    const fragment = src.indexOf('#');
    const base = fragment < 0 ? src : src.slice(0, fragment);
    const enhanced = enhanceImageUrl(base);
    if (enhanced === base) return null;
    const candidate = this.getImageSrc(enhanced + (fragment < 0 ? '' : src.slice(fragment)));
    return candidate !== src ? candidate : null;
  }

  snapshotSvg(svg) {
    if (!svg.cloneNode || typeof XMLSerializer === 'undefined') return null;
    const clone = svg.cloneNode(true);
    const originals = [svg, ...svg.querySelectorAll('*')];
    const copies = [clone, ...clone.querySelectorAll('*')];
    const view = getElementWindow(svg);
    const box = svg.getBoundingClientRect();
    if (box.width > 0 && box.height > 0) {
      const width = clone.getAttribute('width');
      const height = clone.getAttribute('height');
      if (!width || width.endsWith('%')) clone.setAttribute('width', String(box.width));
      if (!height || height.endsWith('%')) clone.setAttribute('height', String(box.height));
    }
    const properties = ['display', 'visibility', 'color', 'fill', 'fill-opacity', 'stroke',
      'stroke-width', 'stroke-opacity', 'opacity', 'font-family', 'font-size', 'font-weight',
      'filter', 'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end'];
    const documentUrl = svg.ownerDocument.URL.split('#', 1)[0];
    const references = new Set();
    const localize = (value) => value.replace(/url\(["']?([^"')]+)["']?\)/g, (match, url) => {
      if (!url.startsWith('#') && url.split('#', 1)[0] !== documentUrl) return match;
      const fragment = url.slice(url.indexOf('#') + 1);
      if (!fragment || !url.includes('#')) return match;
      references.add(fragment);
      return 'url(#' + fragment + ')';
    });
    for (const [index, original] of originals.entries()) {
      const computed = view.getComputedStyle(original);
      for (const property of properties) {
        const value = computed.getPropertyValue(property);
        if (value) copies[index].style?.setProperty(property, localize(value));
      }
      const href = getSvgHref(original);
      if (href?.startsWith('#')) references.add(href.slice(1));
    }
    const root = svg.getRootNode();
    const defs = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'defs');
    for (const id of references) {
      const definition = root.getElementById?.(id);
      if (!definition || svg.contains(definition) || definition.contains(svg)) continue;
      const copy = definition.cloneNode(true);
      defs.append(copy);
      for (const child of [copy, ...copy.querySelectorAll('*')]) {
        const href = getSvgHref(child);
        if (href?.startsWith('#')) references.add(href.slice(1));
      }
    }
    if (defs.children.length) clone.prepend(defs);
    const serialized = new XMLSerializer().serializeToString(clone);
    return 'data:image/svg+xml,' + encodeURIComponent(serialized);
  }

  snapshotCanvas(canvas, refresh) {
    const { width, height } = canvas;
    if (!width || !height || !canvas.toDataURL) return null;
    const cached = this.canvasSnapshots.get(canvas);
    if (!refresh && cached?.width === width && cached.height === height) return cached.src;
    let src = null;
    try {
      const data = canvas.toDataURL('image/png');
      if (data.startsWith('data:image/')) src = data;
    } catch {
      // Canvas export is unavailable when cross-origin drawing has tainted it.
    }
    this.canvasSnapshots.set(canvas, { width, height, src });
    return src;
  }

  createImageInfo(candidate, element = candidate.element) {
    const { src, type, displayed } = candidate;
    const matchesDisplay = displayed && (!candidate.displayedSrc || candidate.displayedSrc === src);
    const width = matchesDisplay && type === 'img' ? element.naturalWidth : type === 'canvas' ? element.width : 0;
    const height = matchesDisplay && type === 'img' ? element.naturalHeight : type === 'canvas' ? element.height : 0;
    return {
      src, type,
      alt: element?.alt || '',
      width: Number(width) || 0,
      height: Number(height) || 0,
      fileSize: null,
      element,
      ...this.getDomMetadata(element),
    };
  }

  isDownloaderUiElement(element) {
    for (let current = element; current?.closest; current = current.getRootNode?.().host) {
      if (current.closest(DOWNLOADER_UI_SELECTOR)) return true;
    }
    return false;
  }

  getDomMetadata(element) {
    const domPath = [];
    for (let node = element; node?.localName; node = getComposedParent(node)) {
      domPath.push(this.getPathSegment(node));
    }
    return { domPath: domPath.reverse() };
  }

  getPathSegment(element) {
    const cached = this.pathSegmentCache?.get(element);
    if (cached) return cached;

    const tagName = String(element.tagName || element.localName).toLowerCase();
    let siblingIndex = 1;
    for (let sibling = element.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.tagName === element.tagName) siblingIndex += 1;
    }
    const segment = tagName + ':nth-of-type(' + siblingIndex + ')';
    this.pathSegmentCache?.set(element, segment);
    return segment;
  }
}
