export function getElementWindow(element) {
  return element.ownerDocument?.defaultView || window;
}

export function getFrameElement(ownerDocument) {
  try {
    return ownerDocument?.defaultView?.frameElement ?? null;
  } catch {
    return null;
  }
}

export function getComposedParent(element) {
  return element.assignedSlot || element.parentElement || element.getRootNode?.().host
    || getFrameElement(element.ownerDocument);
}

export function* walkImageRoots(root, deep, isDownloaderUi) {
  yield root;
  if (!deep) return;

  for (const element of root.querySelectorAll('*')) {
    if (isDownloaderUi(element)) continue;
    if (element.shadowRoot) yield* walkImageRoots(element.shadowRoot, deep, isDownloaderUi);
    if (element.localName === 'iframe' || element.localName === 'frame') {
      let childDocument;
      try {
        childDocument = element.contentDocument;
      } catch {
        continue;
      }
      if (childDocument) yield* walkImageRoots(childDocument, deep, isDownloaderUi);
    }
  }
}

// In srcset the URL token may contain commas, including the comma in a data URL.
export function parseSrcset(value = '') {
  const entries = [];
  let position = 0;
  const input = value || '';
  while (position < input.length) {
    while (position < input.length && /[\t\n\f\r ,]/.test(input[position])) position += 1;
    const start = position;
    while (position < input.length && !/[\t\n\f\r ]/.test(input[position])) position += 1;
    const token = input.slice(start, position);
    if (!token) break;
    if (token.endsWith(',')) {
      entries.push({ url: token.replace(/,+$/, ''), density: 1, unit: 'x' });
      continue;
    }
    const descriptorStart = position;
    while (position < input.length && input[position] !== ',') position += 1;
    const descriptor = input.slice(descriptorStart, position).trim();
    position += 1;
    const size = /^(\d+)(w)$|^(\d*\.?\d+)(x)$/.exec(descriptor);
    if (!descriptor || size) {
      const density = Number(size?.[1] ?? size?.[3] ?? 1);
      if (density > 0) entries.push({ url: token, density, unit: size?.[2] ?? size?.[4] ?? 'x' });
    }
  }
  return entries;
}

export function splitCssLayers(value = '') {
  const layers = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '\\') {
      index += 1;
    } else if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      layers.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  layers.push(value.slice(start).trim());
  return layers;
}

function unescapeCssUrl(value) {
  return value.replace(/\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\n\f\r])?|(\r\n|[\n\f\r])|(.))/gi,
    (_, hex, line, character) => {
      if (!hex) return line ? '' : character;
      const codepoint = parseInt(hex, 16);
      return String.fromCodePoint(codepoint && codepoint <= 0x10ffff ? codepoint : 0xfffd);
    });
}

function readCssUrls(value) {
  const urls = [];
  const tokens = /url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^()"'\\\s])+))\s*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi;
  for (const match of value.matchAll(tokens)) {
    const url = match[1] ?? match[2] ?? match[3];
    if (url) urls.push(unescapeCssUrl(url));
  }
  return urls;
}

export function parseCssImages(layer) {
  const imageSet = /^(?:-webkit-)?image-set\((.*)\)$/is.exec(layer);
  if (!imageSet) return readCssUrls(layer).map((url) => ({ url, density: 1 }));

  return splitCssLayers(imageSet[1]).flatMap((option) => {
    const quoted = /^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/.exec(option);
    const url = quoted ? unescapeCssUrl(quoted[1] ?? quoted[2]) : readCssUrls(option)[0];
    if (!url) return [];
    const mime = /\btype\(\s*["']([^"']+)["']\s*\)/i.exec(option)?.[1];
    const resolution = /(?:^|\s)(\d*\.?\d+)(x|dppx|dpi|dpcm)(?=\s|$)/i.exec(option);
    let density = Number(resolution?.[1] ?? 1);
    if (resolution?.[2].toLowerCase() === 'dpi') density /= 96;
    if (resolution?.[2].toLowerCase() === 'dpcm') density *= 2.54 / 96;
    return [{ url, density, mime }];
  });
}
