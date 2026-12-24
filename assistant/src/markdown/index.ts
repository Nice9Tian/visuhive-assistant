/**
 * 安全离线 Markdown + KaTeX 数学公式渲染器。
 * - 支持 GFM（标题、粗斜体、删除线、任务列表、围栏代码块、表格、引用、安全链接）
 * - 支持行内 `$...$` / `\(...\)` 与块级 `$$...$$` / `\[...\]` 公式（基于离线 KaTeX）
 * - 保护代码段（围栏代码块、缩进代码块、行内代码）与转义 `\$`，绝不误把 `$PATH`/`$1` 当成公式
 * - 严防 XSS：禁用原始 HTML 透传、禁止 `javascript:`/`data:`/`vbscript:` 等危险协议、KaTeX `trust: false`
 */
import katex from 'katex';
import { Marked, type TokenizerAndRendererExtension, type Tokens } from 'marked';

/** 供 Vite / 前端工程离线打包引入的 KaTeX 样式与字体模块路径（不请求任何外部 CDN）。 */
export const KATEX_CSS_SPECIFIER = 'katex/dist/katex.min.css';
export const KATEX_FONTS_DIR_SPECIFIER = 'katex/dist/fonts';

export interface KatexAssetsInfo {
  cssSpecifier: string;
  fontsDirSpecifier: string;
}

export function getKatexAssetsInfo(): KatexAssetsInfo {
  return {
    cssSpecifier: KATEX_CSS_SPECIFIER,
    fontsDirSpecifier: KATEX_FONTS_DIR_SPECIFIER,
  };
}

export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/\n/g, '&#10;');
}

function precedingBackslashes(text: string, pos: number): number {
  let count = 0;
  for (let k = pos - 1; k >= 0 && text[k] === '\\'; k--) {
    count += 1;
  }
  return count;
}

const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/;

function safeFromCodePoint(code: number): string {
  // 仅允许合法 Unicode 标量值（0 <= code <= 0x10ffff，且排除 UTF-16 代理项 0xd800–0xdfff）
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return '';
  }
  return String.fromCodePoint(code);
}

function decodeHtmlEntitiesForSchemeCheck(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return safeFromCodePoint(code);
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return safeFromCodePoint(code);
    });
}

export interface SafeLinkInfo {
  href: string;
  external: boolean;
}

/**
 * 校验链接地址：仅允许 http:、https:、mailto:、站内相对路径 `/...`（禁止 `//`、`/\` 协议相对路径）与 `#...`。
 * 拦截 javascript:、data:、vbscript: 以及控制字符/实体/空白混淆绕过。
 */
export function sanitizeHref(rawHref: string | null | undefined): SafeLinkInfo | null {
  if (typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (!trimmed || ASCII_CONTROL_RE.test(trimmed)) return null;

  // 实体解码并去除 ASCII 控制字符与空白后再复核协议/前缀，防止实体与空白混淆绕过
  const normalized = decodeHtmlEntitiesForSchemeCheck(trimmed).replace(/[\u0000-\u0020\u007F]+/g, '');
  if (!normalized) return null;

  if (trimmed.startsWith('#') && normalized.startsWith('#')) {
    return { href: trimmed, external: false };
  }
  if (trimmed.startsWith('/') && normalized.startsWith('/')) {
    if (
      normalized.startsWith('//')
      || normalized.startsWith('/\\')
      || trimmed.startsWith('//')
      || trimmed.startsWith('/\\')
    ) {
      return null;
    }
    return { href: trimmed, external: false };
  }

  const lowerNorm = normalized.toLowerCase();
  const lowerTrim = trimmed.toLowerCase();
  if (
    (lowerTrim.startsWith('http://') || lowerTrim.startsWith('https://'))
    && (lowerNorm.startsWith('http://') || lowerNorm.startsWith('https://'))
  ) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { href: trimmed, external: true };
      }
    } catch {
      return null;
    }
    return null;
  }
  if (lowerTrim.startsWith('mailto:') && lowerNorm.startsWith('mailto:')) {
    return { href: trimmed, external: false };
  }

  return null;
}

function sanitizeImageSrc(rawSrc: string | null | undefined): string | null {
  const info = sanitizeHref(rawSrc);
  if (!info) return null;
  if (info.href.startsWith('#') || info.href.toLowerCase().startsWith('mailto:')) {
    return null;
  }
  return info.href;
}

function renderKatexHtml(latex: string, displayMode: boolean): string {
  const rendered = katex.renderToString(latex, {
    displayMode,
    throwOnError: false,
    strict: 'ignore',
    trust: false,
    output: 'htmlAndMathml',
  });
  const attr = escapeAttr(latex);
  if (displayMode) {
    return `<div class="md-math-block" data-math="${attr}">${rendered}</div>\n`;
  }
  return `<span class="md-math" data-math="${attr}">${rendered}</span>`;
}

/** 查找同一行内未转义的行内 `$...$` 闭合 `$`（与桌面端规则对齐，避免误伤 `$100 and $200`）。 */
function findInlineDollarEnd(src: string, start: number): number {
  let j = start;
  while (j < src.length) {
    const ch = src[j]!;
    if (ch === '\n') return -1;
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '$') {
      if (j === start) return -1;
      if (/\s/.test(src[j - 1]!)) return -1;
      if (j + 1 < src.length && /[0-9]/.test(src[j + 1]!)) return -1;
      return j;
    }
    j += 1;
  }
  return -1;
}

function findInlineDoubleDollarEnd(src: string, start: number): number {
  let j = start;
  while (j + 1 < src.length) {
    if (src[j] === '\n') return -1;
    if (src[j] === '$' && src[j + 1] === '$' && precedingBackslashes(src, j) % 2 === 0) {
      return j;
    }
    j += 1;
  }
  return -1;
}

function findUnescapedPair(src: string, start: number, closeSeq: string): number {
  let j = start;
  while (j <= src.length - closeSeq.length) {
    const idx = src.indexOf(closeSeq, j);
    if (idx === -1) return -1;
    if (precedingBackslashes(src, idx) % 2 === 0) {
      return idx;
    }
    j = idx + 1;
  }
  return -1;
}

const blockMathExtension: TokenizerAndRendererExtension = {
  name: 'mathBlock',
  level: 'block',
  start(src: string) {
    const match = src.match(/(?:^|\n)[ \t]{0,3}(\$\$|\\\[)/);
    return match?.index;
  },
  tokenizer(src: string) {
    // 1. 块级 $$...$$（支持单行独占 $$E=mc^2$$ 与标准多行 $$ ... $$）
    const dollarOpen = /^[ \t]{0,3}\$\$/.exec(src);
    if (dollarOpen) {
      const openEnd = dollarOpen[0].length;
      const nlIdx = src.indexOf('\n', openEnd);
      const firstLine = nlIdx === -1 ? src.slice(openEnd) : src.slice(openEnd, nlIdx);
      const firstTrim = firstLine.trim();

      // 单行独占：$$ ... $$
      if (firstTrim.endsWith('$$') && firstTrim.length > 2) {
        const inner = firstTrim.slice(0, -2);
        if (inner.trim() && !inner.includes('$$')) {
          const rawEnd = nlIdx === -1 ? src.length : nlIdx + 1;
          return {
            type: 'mathBlock',
            raw: src.slice(0, rawEnd),
            text: inner.trim(),
          };
        }
      }

      // 多行块：向后找闭合 $$
      if (!firstTrim.includes('$$') && nlIdx !== -1) {
        let pos = nlIdx + 1;
        while (pos <= src.length) {
          const lineEnd = src.indexOf('\n', pos);
          const endOfLine = lineEnd === -1 ? src.length : lineEnd;
          const line = src.slice(pos, endOfLine);
          const trimmed = line.trim();
          if (trimmed.endsWith('$$') && precedingBackslashes(trimmed, trimmed.length - 2) % 2 === 0) {
            const rawEnd = lineEnd === -1 ? src.length : lineEnd + 1;
            const bodyParts: string[] = [];
            if (firstTrim) bodyParts.push(firstTrim);
            if (pos > nlIdx + 1) bodyParts.push(src.slice(nlIdx + 1, pos - 1));
            const lastRest = trimmed.slice(0, -2).trimEnd();
            if (lastRest) bodyParts.push(lastRest);
            const latex = bodyParts.join('\n').trim();
            if (latex) {
              return {
                type: 'mathBlock',
                raw: src.slice(0, rawEnd),
                text: latex,
              };
            }
            return undefined;
          }
          if (lineEnd === -1) break;
          pos = lineEnd + 1;
        }
      }
      return undefined;
    }

    // 2. 块级 \[...\]（单行独占或多行）
    const bracketOpen = /^[ \t]{0,3}\\\[/u.exec(src);
    if (bracketOpen) {
      const openEnd = bracketOpen[0].length;
      const closeIdx = findUnescapedPair(src, openEnd, '\\]');
      if (closeIdx !== -1) {
        const afterClose = src.slice(closeIdx + 2);
        const tailMatch = /^[ \t]*(?:\n|$)/.exec(afterClose);
        if (tailMatch) {
          const latex = src.slice(openEnd, closeIdx).trim();
          if (latex) {
            return {
              type: 'mathBlock',
              raw: src.slice(0, closeIdx + 2 + tailMatch[0].length),
              text: latex,
            };
          }
        }
      }
    }

    return undefined;
  },
  renderer(token) {
    return renderKatexHtml(String(token.text ?? ''), true);
  },
};

const inlineMathExtension: TokenizerAndRendererExtension = {
  name: 'mathInline',
  level: 'inline',
  start(src: string) {
    let best = -1;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i]!;
      if (ch === '$' && precedingBackslashes(src, i) % 2 === 0) {
        best = i;
        break;
      }
      if (
        ch === '\\'
        && (src[i + 1] === '(' || src[i + 1] === '[')
        && precedingBackslashes(src, i) % 2 === 0
      ) {
        best = i;
        break;
      }
    }
    return best === -1 ? undefined : best;
  },
  tokenizer(src: string) {
    // 1. 行内 \(...\)
    if (src.startsWith('\\(')) {
      const end = findUnescapedPair(src, 2, '\\)');
      if (end > 2) {
        const inner = src.slice(2, end).trim();
        if (inner) {
          return {
            type: 'mathInline',
            raw: src.slice(0, end + 2),
            text: inner,
            displayMode: false,
          };
        }
      }
      return undefined;
    }

    // 2. 行内出现的 \[...\]
    if (src.startsWith('\\[')) {
      const end = findUnescapedPair(src, 2, '\\]');
      if (end > 2) {
        const inner = src.slice(2, end).trim();
        if (inner) {
          return {
            type: 'mathInline',
            raw: src.slice(0, end + 2),
            text: inner,
            displayMode: true,
          };
        }
      }
      return undefined;
    }

    // 3. 行内双美元 $$...$$（出现在段落、列表、表格单元格中）
    if (src.startsWith('$$')) {
      const end = findInlineDoubleDollarEnd(src, 2);
      if (end > 2) {
        const inner = src.slice(2, end).trim();
        if (inner) {
          return {
            type: 'mathInline',
            raw: src.slice(0, end + 2),
            text: inner,
            displayMode: false,
          };
        }
      }
      return undefined;
    }

    // 4. 行内单美元 $...$（左 $ 后不能紧跟空白或 $）
    if (src.startsWith('$') && src.length > 2 && !/\s/.test(src[1]!) && src[1] !== '$') {
      const end = findInlineDollarEnd(src, 1);
      if (end > 1) {
        return {
          type: 'mathInline',
          raw: src.slice(0, end + 1),
          text: src.slice(1, end),
          displayMode: false,
        };
      }
    }

    return undefined;
  },
  renderer(token) {
    return renderKatexHtml(String(token.text ?? ''), Boolean(token.displayMode));
  },
};

function createSafeMarked(): Marked {
  const instance = new Marked({
    gfm: true,
    breaks: false,
  });

  instance.use({
    extensions: [blockMathExtension, inlineMathExtension],
    renderer: {
      html(token: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(token.raw ?? token.text ?? '');
      },
      link(token: Tokens.Link) {
        const label = this.parser.parseInline(token.tokens);
        const safe = sanitizeHref(token.href);
        if (!safe) {
          return label;
        }
        const titleAttr = token.title ? ` title="${escapeAttr(token.title)}"` : '';
        const targetAttrs = safe.external ? ' target="_blank" rel="noopener noreferrer"' : '';
        return `<a href="${escapeAttr(safe.href)}"${titleAttr}${targetAttrs}>${label}</a>`;
      },
      image(token: Tokens.Image) {
        const safeSrc = sanitizeImageSrc(token.href);
        const alt = escapeAttr(token.text ?? '');
        if (!safeSrc) {
          return alt;
        }
        const titleAttr = token.title ? ` title="${escapeAttr(token.title)}"` : '';
        return `<img src="${escapeAttr(safeSrc)}" alt="${alt}"${titleAttr} />`;
      },
      checkbox(token: Tokens.Checkbox) {
        return `<input type="checkbox" disabled${token.checked ? ' checked' : ''} />`;
      },
    },
  });

  return instance;
}

const safeMarked = createSafeMarked();

/**
 * 将 Markdown 字符串安全渲染为 HTML 字符串（内置 KaTeX 公式，严防 XSS）。
 */
export function renderMarkdownSafe(markdown: string): string {
  const normalized = String(markdown ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const out = safeMarked.parse(normalized);
  if (typeof out !== 'string') {
    throw new Error('Unexpected async markdown render result');
  }
  return out;
}
