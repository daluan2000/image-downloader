import { addStyle } from './ui/dom.js';
import { config } from './runtime/config.js';
import { logger } from './runtime/logger.js';
import { getItem, setItem } from './runtime/storage.js';
import { createRateLimiter } from './runtime/rateLimit.js';

function isTopWindow() {
  try {
    return window.top === window.self;
  } catch {
    return false;
  }
}

/**
 * 图片批量下载器 - Tampermonkey 脚本
 * 功能：捕获页面图片，支持批量下载
 */

export const USERSCRIPT_HEADER = `// @name         Image Downloader
// @namespace    http://tampermonkey.net/
// @version      1.2.8
// @description  图片批量下载器 - 捕获页面图片并支持批量下载
// @match        https://*/*
// @match        http://*/*
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_listValues
// @grant        GM_download`;

// 注入样式
import styles from './ui/styles.css?raw';
if (isTopWindow()) {
  addStyle(styles);
}

// 加载各个模块
import { initFloatingButton, showPanel, hidePanel, togglePanel } from './ui/floatingButton.js';
import { ImageCapture } from './images/imageCapture.js';
import { ImageSelector } from './ui/imageSelector.js';
import { DEFAULT_CHECKBOX_SIZE, normalizeCheckboxSize, PageImageSelector } from './ui/pageImageSelector.js';
import { getImageDedupKey } from './images/imageUrl.js';
import { getNestedImageRoot } from './images/imageSources.js';
import { BatchDownloader } from './images/batchDownloader.js';
import { createPanel } from './ui/panel.js';
import { getActiveEnhancerName, getEnhancerDisplayName } from './images/imageEnhancers.js';
import { ImageCollection, sortImagesByDomPath } from './images/imageCollection.js';
import { AutoCaptureController } from './images/autoCapture.js';
import { ImageDimensionResolver } from './images/imageDimensionResolver.js';
import {
  DEFAULT_SIZE_FILTER,
  filterImagesBySize,
  isKnownImageSize,
  isSizeFilterActive,
  normalizeStoredSizeFilter,
  validateSizeFilter,
} from './images/imageSizeFilter.js';

const SHORTCUT_KEY = 'i'; // 默认使用 Ctrl+Shift+I 触发
const DOWNLOADED_HISTORY_KEY =
  config.imageDownloader?.storageKeys?.downloadHistory || 'imageDownloader_download_history';
const GIF_QUALITY_MODE_KEY =
  config.imageDownloader?.storageKeys?.gifQualityMode || 'imageDownloader_gif_quality_mode';
const SIZE_FILTER_KEY =
  config.imageDownloader?.storageKeys?.sizeFilter || 'imageDownloader_size_filter';
const PAGE_SELECTION_ENABLED_KEY =
  config.imageDownloader?.storageKeys?.pageSelectionEnabled || 'imageDownloader_page_selection_enabled';
const DEEP_CAPTURE_KEY = config.imageDownloader.storageKeys.deepCapture;
const PAGE_CHECKBOX_SIZE_KEY = config.imageDownloader.storageKeys.pageCheckboxSize;

function normalizeGifQualityMode(mode) {
  return mode === 'low' ? 'low' : 'high';
}

(function () {
  'use strict';

  // 仅在顶层窗口初始化，避免 iframe 页面出现重复窗口
  if (!isTopWindow()) {
    return;
  }

  // 防止重复加载
  if (window.__imageDownloaderInitialized) {
    return;
  }
  window.__imageDownloaderInitialized = true;

  // 全局状态
  let currentImages = [];
  const selectedImages = new Map();
  const downloadHistory = [];
  let useHighQualityGif = true;
  let sizeFilter = { ...DEFAULT_SIZE_FILTER };
  let activeDownloads = 0;
  let latestDownloadId = 0;
  const imageCapture = new ImageCapture();
  const imageCollection = new ImageCollection();

  function updateDownloadedCount(downloadedCountText) {
    if (!downloadedCountText) return;
    downloadedCountText.textContent = `历史下载数: ${downloadHistory.length}`;
  }

  function normalizeHistoryRecord(record) {
    if (record && typeof record === 'object' && typeof record.url === 'string' && record.url) {
      return {
        url: record.url,
        downloadedAt: typeof record.downloadedAt === 'string' ? record.downloadedAt : null,
      };
    }

    return null;
  }

  async function loadDownloadHistory(downloadedCountText) {
    try {
      const storedHistory = await getItem(DOWNLOADED_HISTORY_KEY, []);

      if (Array.isArray(storedHistory)) {
        storedHistory.forEach((record) => {
          const normalized = normalizeHistoryRecord(record);
          if (normalized) {
            downloadHistory.push(normalized);
          }
        });
      }

      updateDownloadedCount(downloadedCountText);
      logger.info('已加载下载历史', { count: downloadHistory.length });
    } catch (error) {
      logger.error('读取下载历史失败', error);
      updateDownloadedCount(downloadedCountText);
    }
  }

  async function saveDownloadHistory() {
    try {
      await setItem(DOWNLOADED_HISTORY_KEY, downloadHistory);
      logger.debug('下载历史已保存', { count: downloadHistory.length });
    } catch (error) {
      logger.error('保存下载历史失败', error);
    }
  }

  // 监听快捷键
  function setupShortcutKey(onCapture) {
    document.addEventListener('keydown', (e) => {
      const key = String(e.key || '').toLowerCase();

      // Ctrl+Shift+I 触发
      if (e.ctrlKey && e.shiftKey && key === SHORTCUT_KEY) {
        e.preventDefault();

        // 确保面板显示
        const panel = document.getElementById('id-panel');
        if (!panel || panel.style.display === 'none' || panel.style.display === '') {
          showPanel();
        }

        onCapture();
      }
    });
  }

  // 初始化
  async function init() {
    logger.info('imageDownloader 初始化开始', { logLevel: config.logLevel });

  // 创建面板
  const panel = createPanel();

  // 检测当前网站是否支持增强
  const activeEnhancer = getActiveEnhancerName();
  const enhancerStatus = panel.querySelector('#id-enhancer-status');
  if (activeEnhancer) {
    const displayName = getEnhancerDisplayName(activeEnhancer);
    enhancerStatus.textContent = `✨ 当前网站已启用增强：${displayName}`;
    enhancerStatus.classList.add('active');
  } else {
    enhancerStatus.textContent = '';
    enhancerStatus.classList.remove('active');
  }

  // 初始化悬浮按钮
  initFloatingButton({
    onToggle: togglePanel,
  });

  // 初始状态：面板关闭
  hidePanel();

  // 获取元素引用
  const grid = panel.querySelector('.id-image-grid');
  const selectAllBtn = panel.querySelector('#id-select-all');
  const selectNoneBtn = panel.querySelector('#id-select-none');
  const downloadBtn = panel.querySelector('#id-download');
  const clearStorageBtn = panel.querySelector('#id-clear-storage');
  const clearCapturedBtn = panel.querySelector('#id-clear-captured');
  const captureBtn = panel.querySelector('#id-capture');
  const autoCaptureToggle = panel.querySelector('#id-auto-capture-toggle');
  const deepCaptureToggle = panel.querySelector('#id-deep-capture-toggle');
  const pageSelectionToggle = panel.querySelector('#id-page-selection-toggle');
  const pageCheckboxSizeInput = panel.querySelector('#id-page-checkbox-size');
  const pageCheckboxSizeValue = panel.querySelector('#id-page-checkbox-size-value');
  deepCaptureToggle.disabled = true;
  pageSelectionToggle.disabled = true;
  pageCheckboxSizeInput.disabled = true;
  const prefixInput = panel.querySelector('#id-prefix');
  const gifQualityToggle = panel.querySelector('#id-gif-quality-toggle');
  const minWidthInput = panel.querySelector('#id-min-width');
  const maxWidthInput = panel.querySelector('#id-max-width');
  const minHeightInput = panel.querySelector('#id-min-height');
  const maxHeightInput = panel.querySelector('#id-max-height');
  const includeUnknownToggle = panel.querySelector('#id-include-unknown');
  const resetSizeFilterBtn = panel.querySelector('#id-reset-size-filter');
  const sizeFilterSummary = panel.querySelector('#id-size-filter-summary');
  const sizeFilterError = panel.querySelector('#id-size-filter-error');
  const statusText = panel.querySelector('.id-status');
  const downloadedCountText = panel.querySelector('#id-downloaded-count');

  const sizeInputs = {
    minWidth: minWidthInput,
    maxWidth: maxWidthInput,
    minHeight: minHeightInput,
    maxHeight: maxHeightInput,
  };
  const scheduleSizeFilter = createRateLimiter(applySizeFilterFromControls, { wait: 250, maxWait: 1000 });
  const pendingDimensions = new Set();
  const scheduleDimensionRender = createRateLimiter(renderDimensionUpdates, { wait: 250, maxWait: 1000 });

  await loadDownloadHistory(downloadedCountText);

  try {
    const storedFilter = await getItem(SIZE_FILTER_KEY, DEFAULT_SIZE_FILTER);
    sizeFilter = normalizeStoredSizeFilter(storedFilter);
  } catch (error) {
    logger.warn('读取尺寸筛选设置失败，使用默认设置', error);
    sizeFilter = { ...DEFAULT_SIZE_FILTER };
  }

  syncSizeFilterControls();

  try {
    const storedMode = normalizeGifQualityMode(await getItem(GIF_QUALITY_MODE_KEY, 'high'));
    useHighQualityGif = storedMode !== 'low';
  } catch (error) {
    logger.warn('读取 GIF 画质模式失败，使用默认清晰模式', error);
    useHighQualityGif = true;
  }

  if (gifQualityToggle) {
    gifQualityToggle.checked = useHighQualityGif;
    gifQualityToggle.addEventListener('change', async () => {
      useHighQualityGif = Boolean(gifQualityToggle.checked);

      try {
        await setItem(GIF_QUALITY_MODE_KEY, useHighQualityGif ? 'high' : 'low');
      } catch (error) {
        logger.warn('保存 GIF 画质模式失败', error);
      }

      statusText.textContent = useHighQualityGif
        ? '动态图画质：清晰（更慢、更大）'
        : '动态图画质：标准（更快、更小）';
    });
  }

  let imageSelector = null;

  const dimensionResolver = new ImageDimensionResolver({
    concurrency: 4,
    timeout: 15000,
    onResolved: (src, width, height) => {
      handleDimensionsResolved(src, width, height);
    },
  });

  // 初始化图片选择器
  imageSelector = new ImageSelector({
    grid,
    onSelectionChange: (selected, { source } = {}) => {
      if (source === 'render') return;
      selectedImages.clear();
      for (const image of selected) {
        selectedImages.set(getImageDedupKey(image.src), image);
      }
      renderFilteredImages({ fromGrid: true });
    },
    onDimensionsResolved: (src, width, height) => {
      handleDimensionsResolved(src, width, height);
    },
  });

  const pageImageSelector = new PageImageSelector({
    isDownloaderUi: (element) => imageCapture.isDownloaderUiElement(element),
    getNestedRoot: (element) => imageCapture.deep ? getNestedImageRoot(element) : null,
    getTargets: (element, posterVisible, onPendingFormat) => (
      imageCapture.getPageImageTargets(element, posterVisible, onPendingFormat)
    ),
    getDimensions: (src) => {
      const image = imageCollection.get(src);
      if (isKnownImageSize(image)) return image;
      const dimensions = dimensionResolver.resolvedCache.get(src);
      if (dimensions) return dimensions;
      dimensionResolver.enqueue([{ src }]);
      return null;
    },
    isSelected: (src) => selectedImages.has(getImageDedupKey(src)),
    onSelectionChange: (target, checked) => {
      const { src } = target;
      const key = getImageDedupKey(src);
      if (checked) {
        if (!imageCollection.get(src)) {
          imageCollection.merge([imageCapture.createImageInfo(target)]);
          currentImages = imageCollection.getSortedImages();
        }
        selectedImages.set(key, imageCollection.get(src));
      } else {
        selectedImages.delete(key);
      }
      renderFilteredImages();
    },
  });
  imageCapture.onImageFormatChanged = pageImageSelector.scheduleFormatUpdate;

  function syncPageSelectionMode() {
    if (pageSelectionToggle.checked) {
      pageImageSelector.start();
    } else {
      pageImageSelector.stop();
    }
  }

  function syncDeepCaptureMode(enabled) {
    deepCaptureToggle.checked = enabled;
    imageCapture.setDeep(enabled);
    pageImageSelector.rescan();
  }

  function syncPageCheckboxSize(value, { immediate = true } = {}) {
    const size = normalizeCheckboxSize(value);
    pageCheckboxSizeInput.value = String(size);
    pageCheckboxSizeValue.textContent = size + ' px';
    pageImageSelector.setCheckboxSize(size, { immediate });
    return size;
  }

  async function loadPageSetting(key, defaultValue) {
    try {
      return await getItem(key, defaultValue);
    } catch (error) {
      logger.warn('读取网页图片设置失败', error);
      return defaultValue;
    }
  }

  syncDeepCaptureMode((await loadPageSetting(DEEP_CAPTURE_KEY, false)) === true);
  syncPageCheckboxSize(await loadPageSetting(PAGE_CHECKBOX_SIZE_KEY, DEFAULT_CHECKBOX_SIZE));
  deepCaptureToggle.addEventListener('change', async () => {
    const enabled = deepCaptureToggle.checked;
    syncDeepCaptureMode(enabled);
    try {
      await setItem(DEEP_CAPTURE_KEY, enabled);
    } catch (error) {
      logger.warn('保存深度捕捉设置失败', error);
      statusText.textContent = '保存深度捕捉设置失败';
    }
  });
  pageCheckboxSizeInput.addEventListener('input', () => {
    syncPageCheckboxSize(pageCheckboxSizeInput.valueAsNumber, { immediate: false });
  });
  pageCheckboxSizeInput.addEventListener('change', async () => {
    const size = syncPageCheckboxSize(pageCheckboxSizeInput.valueAsNumber);
    try {
      await setItem(PAGE_CHECKBOX_SIZE_KEY, size);
    } catch (error) {
      logger.warn('保存复选框大小失败', error);
      statusText.textContent = '保存复选框大小失败';
    }
  });
  deepCaptureToggle.disabled = false;
  pageCheckboxSizeInput.disabled = false;

  try {
    pageSelectionToggle.checked = (await getItem(PAGE_SELECTION_ENABLED_KEY, false)) === true;
  } catch (error) {
    pageSelectionToggle.checked = false;
    logger.warn('读取网页选图设置失败', error);
  }
  syncPageSelectionMode();
  pageSelectionToggle.addEventListener('change', async () => {
    syncPageSelectionMode();
    try {
      await setItem(PAGE_SELECTION_ENABLED_KEY, pageSelectionToggle.checked);
    } catch (error) {
      logger.warn('保存网页选图设置失败', error);
      statusText.textContent = '保存网页选图设置失败';
    }
  });
  pageSelectionToggle.disabled = false;

  function syncSizeFilterControls() {
    for (const [key, input] of Object.entries(sizeInputs)) {
      input.value = sizeFilter[key] ?? '';
    }
    includeUnknownToggle.checked = sizeFilter.includeUnknown;
  }

  function readSizeFilterControls() {
    return {
      minWidth: minWidthInput.value,
      maxWidth: maxWidthInput.value,
      minHeight: minHeightInput.value,
      maxHeight: maxHeightInput.value,
      includeUnknown: includeUnknownToggle.checked,
    };
  }

  function showSizeFilterErrors(errors = {}) {
    for (const [key, input] of Object.entries(sizeInputs)) {
      input.classList.toggle('is-invalid', Boolean(errors[key]));
      input.setAttribute('aria-invalid', errors[key] ? 'true' : 'false');
    }

    const message = Object.values(errors)[0] || '';
    sizeFilterError.textContent = message;
    sizeFilterError.classList.toggle('is-visible', Boolean(message));
  }

  async function saveSizeFilter() {
    try {
      await setItem(SIZE_FILTER_KEY, sizeFilter);
    } catch (error) {
      logger.warn('保存尺寸筛选设置失败', error);
    }
  }

  function getPanelImages() {
    const retained = [];
    for (const [key, image] of selectedImages) {
      const fresh = imageCollection.get(key);
      if (fresh) selectedImages.set(key, fresh);
      else retained.push(image);
    }
    return retained.length ? sortImagesByDomPath([...currentImages, ...retained]) : currentImages;
  }

  function updateSizeFilterSummary(images = getPanelImages(), visibleCount = null) {
    if (!sizeFilterSummary) return;

    const displayed = visibleCount ?? filterImagesBySize(images, sizeFilter, selectedImages).length;
    const unknown = images.filter((image) => !isKnownImageSize(image)).length;
    sizeFilterSummary.textContent = `展示 ${displayed}/${images.length} · 尺寸未知 ${unknown}`;
  }

  function renderFilteredImages({ fromGrid = false, preserveScroll = true } = {}) {
    const images = getPanelImages();
    const visibleImages = filterImagesBySize(images, sizeFilter, selectedImages);
    const previous = imageSelector.resources;
    const sameImages = previous.length === visibleImages.length
      && visibleImages.every((image, i) => previous[i] === image);
    if (!fromGrid || !sameImages) {
      scheduleDimensionRender.cancel();
      pendingDimensions.clear();
      imageSelector.render(visibleImages, { selectedKeys: selectedImages, preserveScroll });
    }
    updateSizeFilterSummary(images, visibleImages.length);
    updateDownloadButton();
    dimensionResolver.enqueue(images);
  }

  function renderDimensionUpdates() {
    if (isSizeFilterActive(sizeFilter)) {
      renderFilteredImages();
    } else {
      imageSelector.refreshDimensions(pendingDimensions);
      pendingDimensions.clear();
      updateSizeFilterSummary();
    }
  }

  function handleDimensionsResolved(src, width, height) {
    let updated = imageCollection.updateDimensions(src, width, height);
    const key = getImageDedupKey(src);
    const retained = selectedImages.get(key);
    if (retained && (retained.width !== width || retained.height !== height)) {
      Object.assign(retained, { width, height });
      updated = true;
    }
    pageImageSelector.scheduleRefresh();

    if (!updated) return;
    pendingDimensions.add(key);
    scheduleDimensionRender();
  }

  function applySizeFilterFromControls() {
    const validation = validateSizeFilter(readSizeFilterControls());
    if (!validation.valid) {
      showSizeFilterErrors(validation.errors);
      return false;
    }

    showSizeFilterErrors();
    sizeFilter = validation.settings;
    renderFilteredImages();
    saveSizeFilter();
    return true;
  }

  function resetSizeFilter() {
    scheduleSizeFilter.cancel();

    sizeFilter = { ...DEFAULT_SIZE_FILTER };
    syncSizeFilterControls();
    showSizeFilterErrors();
    renderFilteredImages();
    saveSizeFilter();
  }

  function scanAndUpdate({ replace = false, source = 'manual' } = {}) {
    const scannedImages = imageCapture.getAllImages({ refreshCanvases: source !== 'auto' });
    const result = replace
      ? imageCollection.replace(scannedImages)
      : imageCollection.merge(scannedImages);

    if (result.changed || replace) {
      currentImages = imageCollection.getSortedImages();
      renderFilteredImages({ preserveScroll: !replace });
    } else {
      updateSizeFilterSummary();
      dimensionResolver.enqueue(getPanelImages());
    }
    if (source !== 'auto') pageImageSelector.rescan();

    logger.info('图片捕获完成', {
      source,
      scanned: scannedImages.length,
      added: result.added,
      updated: result.updated,
      total: imageCollection.size,
    });

    return result;
  }

  const autoCaptureSettings = config.imageDownloader?.autoCapture || {};
  const autoCaptureController = new AutoCaptureController({
    minScanInterval: autoCaptureSettings.minScanInterval,
    maxScanWait: autoCaptureSettings.maxScanWait,
    fallbackInterval: autoCaptureSettings.fallbackInterval,
    onScan: () => {
      const result = scanAndUpdate({ source: 'auto' });
      if (activeDownloads === 0) {
        statusText.textContent = result.added > 0
          ? `自动捕获中：累计 ${imageCollection.size} 张，本轮新增 ${result.added} 张`
          : `自动捕获中：累计 ${imageCollection.size} 张`;
      }
    },
    onError: (error) => {
      logger.error('自动捕获失败', error);
      if (activeDownloads === 0) statusText.textContent = '自动捕获扫描失败，将继续重试';
    },
  });

  function runManualCapture(source = 'manual') {
    const isAutoCapturing = autoCaptureController.active;
    logger.info('开始手动捕获图片', { source, isAutoCapturing });
    const result = scanAndUpdate({ replace: !isAutoCapturing, source });
    statusText.textContent = isAutoCapturing
      ? `自动捕获中：累计 ${imageCollection.size} 张，本轮新增 ${result.added} 张`
      : `已捕获 ${imageCollection.size} 张图片`;
  }

  const scheduleManualCapture = createRateLimiter(runManualCapture, { wait: 500, maxWait: 1000, leading: true });
  setupShortcutKey(() => scheduleManualCapture('shortcut'));

  // 捕获图片
  captureBtn.addEventListener('click', () => {
    scheduleManualCapture('button');
  });

  Object.values(sizeInputs).forEach((input) => {
    input.addEventListener('input', () => scheduleSizeFilter());
  });

  includeUnknownToggle.addEventListener('change', () => {
    scheduleSizeFilter.cancel();
    applySizeFilterFromControls();
  });

  resetSizeFilterBtn.addEventListener('click', resetSizeFilter);

  autoCaptureToggle.addEventListener('change', () => {
    if (autoCaptureToggle.checked) {
      statusText.textContent = `自动捕获中：累计 ${imageCollection.size} 张`;
      autoCaptureController.start();
      logger.info('自动捕获已开启');
      return;
    }

    autoCaptureController.stop();
    statusText.textContent = `自动捕获已停止，共捕获 ${imageCollection.size} 张图片`;
    logger.info('自动捕获已停止', { count: imageCollection.size });
  });

  // 全选
  selectAllBtn.addEventListener('click', () => {
    imageSelector.selectAll();
  });

  // 全不选
  selectNoneBtn.addEventListener('click', () => {
    imageSelector.selectNone();
  });

  clearCapturedBtn.addEventListener('click', () => {
    scheduleManualCapture.cancel();
    dimensionResolver.reset();
    imageCollection.clear();
    currentImages = [];
    selectedImages.clear();
    renderFilteredImages({ preserveScroll: false });
    statusText.textContent = autoCaptureController.active
      ? '已清空捕获，自动捕获将继续累计'
      : '已清空捕获图片';
    logger.info('已清空当前捕获图片');
  });

  clearStorageBtn.addEventListener('click', async () => {
    const confirmed = window.confirm('确认清除当前脚本的存储记录吗？');
    if (!confirmed) return;

    downloadHistory.length = 0;

    scheduleSizeFilter.cancel();

    try {
      await setItem(PAGE_SELECTION_ENABLED_KEY, false);
      pageSelectionToggle.checked = false;
      syncPageSelectionMode();
      await setItem(DEEP_CAPTURE_KEY, false);
      syncDeepCaptureMode(false);
      await setItem(PAGE_CHECKBOX_SIZE_KEY, DEFAULT_CHECKBOX_SIZE);
      syncPageCheckboxSize(DEFAULT_CHECKBOX_SIZE);
      await setItem(DOWNLOADED_HISTORY_KEY, []);
      sizeFilter = { ...DEFAULT_SIZE_FILTER };
      await setItem(SIZE_FILTER_KEY, sizeFilter);
      syncSizeFilterControls();
      showSizeFilterErrors();
      renderFilteredImages();
      updateDownloadedCount(downloadedCountText);
      statusText.textContent = '存储已清除';
      logger.info('图片脚本存储已清除');
    } catch (error) {
      statusText.textContent = '清除存储失败';
      logger.error('清除图片脚本存储失败', error);
    }
  });

  // 下载
  downloadBtn.addEventListener('click', () => {
    if (selectedImages.size === 0) {
      alert('请先选择要下载的图片');
      return;
    }

    const imagesToDownload = Array.from(selectedImages.values());
    const prefix = prefixInput.value || getDefaultPrefix();

    logger.info('开始下载选中图片', {
      count: imagesToDownload.length,
      prefix,
    });
    activeDownloads++;
    const downloadId = ++latestDownloadId;
    const showProgress = createRateLimiter((current, total) => {
      if (downloadId === latestDownloadId) statusText.textContent = `下载中: ${current}/${total}`;
    }, { wait: 250, maxWait: 1000, leading: true });

    const downloader = new BatchDownloader({
      prefix,
      animatedGifHighQuality: useHighQualityGif,
      onProgress: showProgress,
      onComplete: async (success, failed, successUrls = []) => {
        showProgress.cancel();
        activeDownloads--;
        if (downloadId === latestDownloadId) statusText.textContent = `完成: 成功 ${success}, 失败 ${failed}`;

        if (successUrls.length > 0) {
          const now = new Date().toISOString();
          successUrls.forEach((url) => {
            if (typeof url === 'string' && url) {
              downloadHistory.push({
                url,
                downloadedAt: now,
              });
            }
          });

          updateDownloadedCount(downloadedCountText);
          await saveDownloadHistory();
        }

        logger.info('下载流程完成', {
          success,
          failed,
          historyAdded: successUrls.length,
          historyTotal: downloadHistory.length,
        });
      },
    });

    downloader.download(imagesToDownload);
  });

  // 更新下载按钮状态
  function updateDownloadButton() {
    pageImageSelector.syncSelection();

    const count = selectedImages.size;
    downloadBtn.disabled = count === 0;
    downloadBtn.textContent = count === 0 ? '下载选中' : `下载选中 (${count})`;
  }

  // 获取默认前缀（日期时间格式）
  function getDefaultPrefix() {
    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    return `${month}${day}${hours}${minutes}`;
  }

  updateDownloadButton();
  updateSizeFilterSummary();
  logger.info('imageDownloader 初始化完成', {
    downloadedCount: downloadHistory.length,
  });
  }

  function startInit() {
    init().catch((error) => {
      logger.error('imageDownloader 初始化失败', error);
    });
  }

  // 页面加载完成后初始化
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startInit);
  } else {
    startInit();
  }
})();
