import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourceDir = fileURLToPath(new URL('./src', import.meta.url));
const entry = resolve(sourceDir, 'scripts/imageDownloader/main.js');

function getBuildPrefix() {
  const configuredPrefix = String(process.env.BUILD_PREFIX || '').trim();
  if (configuredPrefix) {
    if (!/^[0-9A-Za-z_-]{4}$/.test(configuredPrefix)) {
      throw new Error('BUILD_PREFIX 必须为 4 个字符，只能使用字母、数字、下划线和连字符');
    }
    return configuredPrefix;
  }

  // 使用当前毫秒时间的 Base36 末 4 位，保持自动前缀简短。
  return Date.now().toString(36).slice(-4).padStart(4, '0');
}

function readableRawCss() {
  return {
    name: 'readable-raw-css',
    enforce: 'post',
    transform(code, id) {
      if (!id.endsWith('.css?raw')) return null;

      const filePath = id.slice(0, -'?raw'.length);
      const css = readFileSync(filePath, 'utf-8')
        .replace(/\\/g, '\\\\')
        .replace(/`/g, '\\`')
        .replace(/\$\{/g, '\\${');

      return {
        code: `export default \`${css}\`;`,
        map: null,
      };
    },
  };
}

function userscriptHeader() {
  return {
    name: 'userscript-header',
    generateBundle(_options, bundle) {
      const source = readFileSync(entry, 'utf-8');
      const header = source.match(/export\s+const\s+USERSCRIPT_HEADER\s*=\s*`([\s\S]*?)`;/)?.[1].trim();
      if (!header) {
        this.error('图片脚本入口缺少 USERSCRIPT_HEADER 元数据');
      }

      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && chunk.isEntry) {
          chunk.code = `// ==UserScript==\n${header}\n// ==/UserScript==\n\n${chunk.code}`;
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [readableRawCss(), userscriptHeader()],
  resolve: {
    alias: {
      '@': sourceDir,
    },
  },
  build: {
    // 保留已有构建产物。监听期间重建时覆盖本次监听的产物。
    emptyOutDir: false,
    // Userscript 产物保留正常的换行、缩进和变量名，便于检查与调试。
    minify: false,
    rollupOptions: {
      input: entry,
      output: {
        entryFileNames: `${getBuildPrefix()}-imageDownloader.user.js`,
      },
    },
  },
});
