/**
 * 图片捕获模块
 * 获取当前页面中的所有图片
 */
import { enhanceImageUrl } from './imageEnhancers.js';
import { normalizeCapturedImageUrl } from './imageUrl.js';

const DOWNLOADER_UI_SELECTOR = '#id-panel, #id-floating-btn, #id-page-image-overlay';
const CAPTURE_TYPES = ['img', 'svg-image', 'background', 'source', 'lazy', 'media-poster', 'icon'];
const ORIGINAL_ATTRIBUTES = ['data-original', 'data-src-hq'];
export const LAZY_IMAGE_ATTRIBUTES = [
  'data-src', 'data-original', 'data-lazy', 'data-srcset', 'data-lazy-src', 'data-src-hq',
  'data:image', 'data-ks-lazyload', 'data-url', 'data-ks-observersrc',
];

function getLazyImageValue(element, attribute) {
  const value = element.getAttribute(attribute)?.trim();
  if (value && attribute === 'data-srcset') {
    if (value.startsWith('data:')) return value.split(/\s+/, 1)[0];
    return value.split(/[,\s]/, 1)[0];
  }
  return value;
}

function getSrcsetEntries(srcset = '') {
  return srcset.split(',').map((entry) => {
    const [url, descriptor] = entry.trim().split(/\s+/);
    const size = /^(\d+(?:\.\d+)?)([wx])$/.exec(descriptor);
    return { url, value: Number(size?.[1] ?? 1), unit: size?.[2] ?? 'x' };
  });
}

export class ImageCapture {
  /**
   * 获取当前页面所有图片
   * @returns {Array} 图片列表
   */
  getAllImages() {
    const imagesByUrl = new Map();
    // 同一轮中大量图片通常共享祖先，缓存可避免重复计算 path 片段。
    this.pathSegmentCache = new WeakMap();
    const candidatesByType = new Map(CAPTURE_TYPES.map((type) => [type, []]));
    for (const element of document.querySelectorAll('*')) {
      for (const candidate of this.getImageCandidates(element)) {
        candidatesByType.get(candidate.type).push({ ...candidate, element });
      }
    }
    for (const candidates of candidatesByType.values()) {
      for (const { src, type, element } of candidates) {
        imagesByUrl.set(src, this.createImageInfo(src, type, element));
      }
    }
    return [...imagesByUrl.values()];
  }

  getImageCandidates(element) {
    if (this.isDownloaderUiElement(element)) return [];

    const candidates = [];
    const { localName } = element;
    const add = (src, type) => {
      if (this.isValidImage(src)) candidates.push({ src, type });
    };
    if (localName === 'img') {
      add(this.getImageElementSrc(element), 'img');
    } else if (localName === 'image') {
      add(this.getImageSrc(element.href?.baseVal || element.getAttribute('href') || element.getAttribute('xlink:href')), 'svg-image');
    } else if (localName === 'source') {
      add(this.getImageSrc(getSrcsetEntries(element.srcset)[0].url), 'source');
    } else if (localName === 'video' || localName === 'audio') {
      add(this.getImageSrc(element.getAttribute('poster')), 'media-poster');
    } else if (localName === 'link' && element.matches('link[rel*="icon"], link[rel*="image"]')) {
      add(this.getImageSrc(element.href), 'icon');
    }

    const { backgroundImage } = window.getComputedStyle(element);
    if (backgroundImage && backgroundImage !== 'none') {
      for (const url of this.extractUrls(backgroundImage)) {
        add(this.getImageSrc(url), 'background');
      }
    }
    for (const attribute of LAZY_IMAGE_ATTRIBUTES) {
      const value = getLazyImageValue(element, attribute);
      if (value) add(this.getImageSrc(value), 'lazy');
    }
    return candidates;
  }

  getImageElementSrc(img) {
    if (this.isDownloaderUiElement(img)) return null;

    for (const value of [img.currentSrc, img.src]) {
      const src = this.getImageSrc(value);
      if (this.isValidImage(src)) return src;
    }

    for (const attribute of LAZY_IMAGE_ATTRIBUTES) {
      const src = this.getImageSrc(getLazyImageValue(img, attribute));
      if (this.isValidImage(src)) return src;
    }
    return null;
  }

  getPageImageTargets(element, posterVisible = true) {
    const candidates = this.getImageCandidates(element);
    const targets = new Map();
    const visual = candidates.find(({ type }) => (
      type === 'img' || type === 'svg-image' ||
      (type === 'media-poster' && element.localName === 'video' && posterVisible)
    ));
    if (visual) {
      const src = visual.type === 'img' ? this.getPreferredImageSrc(element, visual.src) : visual.src;
      targets.set('image', src);
    }

    const urls = new Set(visual ? [visual.src, targets.get('image')] : []);
    const backgrounds = new Set(candidates.filter(({ type }) => type === 'background').map(({ src }) => src));
    const originalBackground = !visual && backgrounds.size === 1 ? this.getExplicitOriginal(element) : null;
    for (const src of backgrounds) {
      if (!urls.has(src)) targets.set(`background:${src}`, originalBackground || src);
    }
    return targets;
  }

  getExplicitOriginal(element) {
    for (const attribute of ORIGINAL_ATTRIBUTES) {
      const src = this.getImageSrc(getLazyImageValue(element, attribute));
      if (this.isValidImage(src)) return src;
    }
    return null;
  }

  getPreferredImageSrc(image, displayedSrc) {
    const picture = image.parentElement?.localName === 'picture' ? image.parentElement : null;
    let original = this.getExplicitOriginal(image);
    const wrapper = image.parentElement?.closest('[data-original], [data-src-hq]');
    if (!original && wrapper) {
      const previews = wrapper.querySelectorAll('img');
      const background = window.getComputedStyle(wrapper).backgroundImage;
      if (previews.length === 1 && previews[0] === image && (!background || background === 'none')) {
        original = this.getExplicitOriginal(wrapper);
      }
    }
    if (original) return original;

    const sources = picture ? [...picture.children].filter((child) => child.localName === 'source') : [];
    const lists = sources
      .filter((source) => !source.media || window.matchMedia(source.media).matches)
      .map((source) => getSrcsetEntries(source.srcset));
    const lazySrcset = image.getAttribute('data-srcset');
    if (lazySrcset && !lazySrcset.startsWith('data:')) lists.push(getSrcsetEntries(lazySrcset));
    const matchingLists = lists.flatMap((entries) => {
      const current = entries.find(({ url }) => this.getImageSrc(url) === displayedSrc);
      return current ? [{ current, first: entries[0] }] : [];
    });
    if (matchingLists.length === 1) {
      const [{ first, current }] = matchingLists;
      const captured = this.getImageSrc(first.url);
      if (first.unit === current.unit && first.value > current.value && this.isValidImage(captured)) {
        return captured;
      }
    }
    return displayedSrc;
  }

  /**
   * 从 URL 中提取真实路径
   * @param {string} url - 可能包含参数的 URL
   * @returns {string|null} 清理后的 URL
   */
  getImageSrc(url) {
    if (!url || typeof url !== 'string') return null;

    // 跳过 data URI（除非是 SVG）
    if (url.startsWith('data:')) {
      // 只保留 SVG data URI
      if (!url.startsWith('data:image/svg')) {
        return null;
      }
    }

    // 跳过 base64
    if (url.includes(';base64,')) {
      return null;
    }

    // 跳过空 URL
    if (!url.trim()) return null;

    // 跳过占位符/默认图
    const placeholderPatterns = [
      'placeholder', 'default', 'blank', 'transparent',
      'data:image/gif', 'loading', 'lazy'
    ];
    if (placeholderPatterns.some(p => url.toLowerCase().includes(p)) && !url.match(/\.(jpg|jpeg|png|webp|gif|svg|awebp|avif|bmp)/i)) {
      return null;
    }

    // 清理 URL，保留查询参数（对于字节等平台很重要）
    let cleanUrl = url.split('#')[0].trim();

    // 统一协议相对地址和页面相对地址，避免同一资源产生多个 URL 形式。
    cleanUrl = normalizeCapturedImageUrl(cleanUrl, window.location.href);
    if (!cleanUrl) return null;

    // 应用网站特定的增强规则
    cleanUrl = enhanceImageUrl(cleanUrl);

    return cleanUrl;
  }

  /**
   * 从 CSS 属性中提取 URL
   * @param {string} bgImage - background-image 属性值
   * @returns {string[]} URL 列表
   */
  extractUrls(bgImage) {
    const urls = [];
    const regex = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/g;
    let match;
    while ((match = regex.exec(bgImage)) !== null) {
      urls.push(match[1] ?? match[2] ?? match[3]);
    }
    return urls;
  }

  /**
   * 检查是否是有效图片 URL
   * @param {string} src - 图片 URL
   * @returns {boolean}
   */
  isValidImage(src) {
    if (!src || typeof src !== 'string') return false;

    const value = src.trim();
    if (!value) return false;

    const lowerValue = value.toLowerCase();

    // 明确排除非资源协议
    if (
      lowerValue.startsWith('javascript:') ||
      lowerValue.startsWith('vbscript:') ||
      lowerValue.startsWith('mailto:') ||
      lowerValue.startsWith('tel:')
    ) {
      return false;
    }

    // data URL 仅保留 image 类型
    if (lowerValue.startsWith('data:')) {
      return lowerValue.startsWith('data:image/');
    }

    // blob URL 由页面上下文生成，按有效图片处理
    if (lowerValue.startsWith('blob:')) {
      return true;
    }

    // 仅校验资源协议，不按域名/后缀做过滤
    try {
      const parsed = new URL(value, window.location.href);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  /**
   * 创建图片信息对象
   * @param {string} src - 图片地址
   * @param {string} type - 图片类型
   * @param {HTMLElement} element - 来源元素
   * @returns {object} 图片信息
   */
  createImageInfo(src, type, element) {
    const domMetadata = this.getDomMetadata(element);
    const naturalWidth = Number(element?.naturalWidth);
    const naturalHeight = Number(element?.naturalHeight);

    return {
      src,
      type,
      alt: element?.alt || '',
      width: Number.isFinite(naturalWidth) && naturalWidth > 0 ? naturalWidth : 0,
      height: Number.isFinite(naturalHeight) && naturalHeight > 0 ? naturalHeight : 0,
      fileSize: null,
      element: element,
      ...domMetadata,
    };
  }

  /**
   * 排除下载器自身的面板、悬浮按钮和其中生成的缩略图。
   */
  isDownloaderUiElement(element) {
    return Boolean(element?.closest?.(DOWNLOADER_UI_SELECTOR));
  }

  /**
   * 创建带同级序号的结构化 DOM path。
   */
  getDomMetadata(element) {
    if (!(element instanceof Element)) {
      return {
        domPath: [],
      };
    }

    const nodes = [];
    let current = element;
    while (current instanceof Element) {
      nodes.push(current);
      current = current.parentElement;
    }
    nodes.reverse();

    return {
      domPath: nodes.map((node) => this.getPathSegment(node)),
    };
  }

  getPathSegment(element) {
    const cached = this.pathSegmentCache?.get(element);
    if (cached) return cached;

    const tagName = String(element.tagName || 'element').toLowerCase();
    let siblingIndex = 1;
    let sibling = element.previousElementSibling;

    while (sibling) {
      if (sibling.tagName === element.tagName) siblingIndex += 1;
      sibling = sibling.previousElementSibling;
    }

    const segment = `${tagName}:nth-of-type(${siblingIndex})`;
    this.pathSegmentCache?.set(element, segment);
    return segment;
  }

  /**
   * 获取图片文件大小
   * @param {string} url - 图片 URL
   * @returns {Promise<number>} 文件大小（字节）
   */
  async getFileSize(url) {
    try {
      const response = await fetch(url, { method: 'HEAD' });
      const contentLength = response.headers.get('content-length');
      return contentLength ? parseInt(contentLength, 10) : null;
    } catch {
      return null;
    }
  }

  /**
   * 格式化文件大小
   * @param {number} bytes - 字节数
   * @returns {string} 格式化后的字符串
   */
  formatFileSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }
}
