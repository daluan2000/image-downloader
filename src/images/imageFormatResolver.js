const SVG_MIME = /^image\/svg(?:\+xml)?(?:\s*;|$)/i;
const SVG_PATH = /\.svgz?(?:[?#]|$)/i;
const RASTER_PATH = /\.(?:apng|avif|bmp|gif|ico|jpe?g|jfif|jxl|png|tiff?|a?webp)(?:[?#]|$)/i;

function knownSvgFormat(src, mime = '') {
  if (/^data:image\//i.test(src)) return /^data:image\/svg(?:\+xml)?[;,]/i.test(src);
  const path = src.split(/[?#]/, 1)[0];
  if (SVG_PATH.test(path) || SVG_MIME.test(mime)) return true;
  if (RASTER_PATH.test(path) || /^image\//i.test(mime)) return false;
  return undefined;
}

async function probeSvgFormat(src) {
  const response = await fetch(src, {
    headers: src.startsWith('blob:') ? {} : { Range: 'bytes=0-1023' },
    signal: AbortSignal.timeout(4000),
  });
  const mime = response.headers.get('content-type') || '';
  if (SVG_MIME.test(mime) || /^image\//i.test(mime) || !response.ok) {
    void response.body?.cancel().catch(() => {});
    return SVG_MIME.test(mime);
  }

  const reader = response.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let prefix = '';
  try {
    while (prefix.length < 1024) {
      const { value, done } = await reader.read();
      if (done) break;
      prefix += decoder.decode(value.subarray(0, 1024 - prefix.length), { stream: true });
    }
    return /^\s*(?:<\?xml[^]*?\?>\s*|<!--[^]*?-->\s*|<!DOCTYPE[^]*?>\s*)*<svg[\s>]/i.test(prefix);
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export class ImageFormatResolver {
  constructor(onResolved = () => {}) {
    this.onResolved = onResolved;
    this.results = new Map();
    this.queue = [];
    this.active = 0;
  }

  canSelect(src, mime, probe = false, onPending) {
    if (!src || this.results.get(src) === true) return false;
    const known = knownSvgFormat(src, mime);
    if (known !== undefined) return !known;
    if (!probe) return true;
    if (!this.results.has(src)) {
      this.results.set(src, null);
      this.queue.push(src);
      this.pump();
    }
    if (this.results.get(src) === false) return true;
    onPending?.(src);
    return false;
  }

  pump() {
    while (this.active < 4 && this.queue.length) {
      const src = this.queue.shift();
      this.active += 1;
      probeSvgFormat(src).catch(() => false).then((isSvg) => {
        this.results.set(src, isSvg);
        this.onResolved(src);
      }).finally(() => {
        this.active -= 1;
        this.pump();
      });
    }
  }
}
