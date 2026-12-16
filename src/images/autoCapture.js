import { createRateLimiter } from '../runtime/rateLimit.js';

const DOWNLOADER_UI_SELECTOR = '#id-panel, #id-floating-btn, #id-page-image-overlay';

function isDownloaderUiNode(node) {
  if (!(node instanceof Element)) return false;
  return Boolean(node.closest(DOWNLOADER_UI_SELECTOR));
}

export class AutoCaptureController {
  constructor(options) {
    this.onScan = options.onScan;
    this.onError = options.onError || (() => {});
    this.fallbackInterval = options.fallbackInterval || 1000;
    this.active = false;
    this.scanning = false;
    this.pendingScan = null;
    this.generation = 0;
    this.fallbackTimer = null;
    this.observer = null;
    this.scheduleScan = createRateLimiter(() => this.runScan(), {
      wait: options.minScanInterval || 250,
      maxWait: options.maxScanWait || 1000,
    });

    this.handleScroll = () => this.requestScan();
    this.handleVisibilityChange = () => {
      if (document.hidden) this.scheduleScan.cancel();
      else this.requestScan({ immediate: true });
    };
    this.handlePageHide = () => this.stop();
  }

  start() {
    if (this.active) return false;
    this.active = true;

    window.addEventListener('scroll', this.handleScroll, true);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('pagehide', this.handlePageHide, { once: true });

    this.observer = new MutationObserver((mutations) => {
      const hasPageMutation = mutations.some((mutation) => {
        if (isDownloaderUiNode(mutation.target)) return false;
        return Array.from(mutation.addedNodes || []).some((node) => !isDownloaderUiNode(node)) ||
          mutation.type === 'attributes';
      });

      if (hasPageMutation) this.requestScan();
    });

    this.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'src', 'srcset', 'href', 'poster', 'style', 'class',
        'data-src', 'data-original', 'data-lazy', 'data-srcset',
        'data-image', 'data-ks-lazyload', 'data-url', 'data-ks-observersrc',
      ],
    });

    this.fallbackTimer = window.setInterval(() => this.requestScan(), this.fallbackInterval);
    this.requestScan({ immediate: true });
    return true;
  }

  stop() {
    if (!this.active) return false;
    this.active = false;
    this.generation++;
    window.removeEventListener('scroll', this.handleScroll, true);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('pagehide', this.handlePageHide);
    this.observer?.disconnect();
    this.observer = null;

    this.scheduleScan.cancel();
    if (this.fallbackTimer !== null) {
      window.clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    this.pendingScan = null;
    return true;
  }

  requestScan({ immediate = false } = {}) {
    if (!this.active || document.hidden) return;
    if (this.scanning) {
      this.pendingScan = { immediate: immediate || Boolean(this.pendingScan?.immediate) };
      return;
    }
    this.scheduleScan();
    if (immediate) this.scheduleScan.flush();
  }

  async runScan() {
    if (!this.active || document.hidden || this.scanning) return;
    this.scanning = true;
    const generation = this.generation;

    try {
      await this.onScan();
    } catch (error) {
      if (generation === this.generation) this.onError(error);
    } finally {
      this.scanning = false;
      const pending = this.pendingScan;
      this.pendingScan = null;
      if (pending) this.requestScan(pending);
    }
  }
}
