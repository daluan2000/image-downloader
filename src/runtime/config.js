/**
 * 全局配置模块
 * 存放图片下载脚本的配置信息
 */

export const config = {
  // API 配置
  apiBaseUrl: '',

  // 日志配置
  logLevel: 'info', // debug, info, warn, error

  // 功能开关
  enableAutoRun: true,
  enableNotifications: true,

  // 存储键名前缀
  storagePrefix: 'userscript_',

  // imageDownloader 专用配置
  imageDownloader: {
    storageKeys: {
      downloadHistory: 'imageDownloader_download_history',
      gifQualityMode: 'imageDownloader_gif_quality_mode',
      sizeFilter: 'imageDownloader_size_filter',
      pageSelectionEnabled: 'imageDownloader_page_selection_enabled',
      pageCheckboxSize: 'imageDownloader_page_checkbox_size',
      deepCapture: 'imageDownloader_deep_capture',
    },
    autoCapture: {
      minScanInterval: 250,
      maxScanWait: 1000,
      fallbackInterval: 1000,
    },
  },
};

/**
 * 获取完整存储键名
 * @param {string} key - 基础键名
 * @returns {string} - 带前缀的完整键名
 */
export function getStorageKey(key) {
  return config.storagePrefix + key;
}

/**
 * 更新配置
 * @param {object} options - 配置项
 */
export function updateConfig(options) {
  Object.assign(config, options);
}
