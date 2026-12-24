import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  KATEX_CSS_SPECIFIER,
  getKatexAssetsInfo,
  renderMarkdownSafe,
  sanitizeHref,
} from '../src/markdown/index.ts';

test('GFM 基础语法渲染：标题、粗斜体、删除线、任务列表、表格与安全链接', () => {
  const md = [
    '# AI Desk',
    '',
    '这是 **粗体**、*斜体*、~~删除线~~ 与 [站内条目](/ai-desk/item/plan) 及 [外链](https://visuhive.com/ai-desk/)。',
    '',
    '- [x] 已完成任务',
    '- [ ] 未完成任务',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 1 | 2 |',
  ].join('\n');

  const html = renderMarkdownSafe(md);
  assert.match(html, /<h1>AI Desk<\/h1>/);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<em>斜体<\/em>/);
  assert.match(html, /<del>删除线<\/del>/);
  assert.match(html, /<a href="\/ai-desk\/item\/plan">站内条目<\/a>/);
  assert.match(html, /<a href="https:\/\/visuhive\.com\/ai-desk\/" target="_blank" rel="noopener noreferrer">外链<\/a>/);
  assert.match(html, /<input type="checkbox" disabled checked \/>/);
  assert.match(html, /<input type="checkbox" disabled \/>/);
  assert.match(html, /<table>[\s\S]*<th>列A<\/th>[\s\S]*<td>2<\/td>[\s\S]*<\/table>/);
});

test('KaTeX 行内与块级数学公式渲染（$...$、\\(...\\)、$$...$$、\\[...\\]）', () => {
  const md = [
    '行内公式 $E = mc^2$ 和带下标的 $x_1 + x_2 = y_3$，以及括号写法 \\(\\alpha + \\beta\\)。',
    '',
    '$$',
    '\\int_0^1 x^2 dx = \\frac{1}{3}',
    '$$',
    '',
    '\\[a^2 + b^2 = c^2\\]',
    '',
    '| 名称 | 公式 |',
    '| --- | --- |',
    '| 勾股 | $a^2+b^2=c^2$ |',
  ].join('\n');

  const html = renderMarkdownSafe(md);
  // 行内与块级公式均渲染出 KaTeX HTML + MathML
  assert.match(html, /class="md-math"[^>]*data-math="E = mc\^2"/);
  assert.match(html, /class="md-math"[^>]*data-math="x_1 \+ x_2 = y_3"/);
  assert.doesNotMatch(html, /<em>/); // 下标 _ 不被斜体破坏
  assert.match(html, /class="md-math"[^>]*data-math="\\alpha \+ \\beta"/);
  assert.match(html, /class="md-math-block"[^>]*data-math="\\int_0\^1 x\^2 dx = \\frac\{1\}\{3\}"/);
  assert.match(html, /class="md-math-block"[^>]*data-math="a\^2 \+ b\^2 = c\^2"/);
  assert.match(html, /class="katex"/);
  assert.match(html, /class="katex-mathml"/);
  assert.match(html, /<td><span class="md-math"[^>]*data-math="a\^2\+b\^2=c\^2"/);
});

test('保护代码块与行内代码内的 $PATH、$1 及转义 \\$100 不被误渲染为公式', () => {
  const md = [
    '执行命令 `$PATH` 和 `$1` 与 ``$a+b$``。',
    '',
    '价格是 \\$100，另一个是 $100 and $200，都不是公式。',
    '',
    '```bash',
    'echo "$PATH" "$1"',
    '$$E = mc^2$$',
    '\\(a + b\\)',
    '```',
  ].join('\n');

  const html = renderMarkdownSafe(md);
  assert.doesNotMatch(html, /class="katex"/);
  assert.doesNotMatch(html, /class="md-math/);
  assert.match(html, /<code>\$PATH<\/code>/);
  assert.match(html, /<code>\$1<\/code>/);
  assert.match(html, /<code>\$a\+b\$<\/code>/);
  assert.match(html, /价格是 \$100/);
  assert.match(html, /\$100 and \$200/);
  assert.match(html, /echo &quot;\$PATH&quot; &quot;\$1&quot;/);
  assert.match(html, /\$\$E = mc\^2\$\$/);
});

test('非法 LaTeX 公式容错不抛异常', () => {
  const html = renderMarkdownSafe('损坏公式 $\\unknowncmd{$ 继续正文');
  assert.match(html, /class="md-math"/);
  assert.match(html, /继续正文/);
});

test('XSS 严防：禁用原始 HTML 透传，拦截 javascript:/data:/vbscript: 协议与 KaTeX trust', () => {
  const payloads = [
    '<script>alert(1)</script>',
    '正文 <img src="x" onerror="alert(1)"> 结尾',
    '<iframe src="https://evil.example"></iframe>',
    '[点我](javascript:alert(1))',
    '[混淆](JaVaScRiPt:alert(1))',
    '[实体](&#106;avascript:alert(1))',
    '[数据](data:text/html,<script>alert(1)</script>)',
    '[脚本](vbscript:msgbox(1))',
    '[协议相对](//evil.example/phish)',
    '![坏图](javascript:alert(1))',
    '![坏SVG](data:image/svg+xml,<svg onload=alert(1)>)',
    '$\\href{javascript:alert(1)}{点公式}$',
  ].join('\n\n');

  const html = renderMarkdownSafe(payloads);
  assert.doesNotMatch(html, /<script[\s>]/i);
  assert.doesNotMatch(html, /<iframe[\s>]/i);
  assert.doesNotMatch(html, /<img[\s>]/i);
  assert.doesNotMatch(html, /<svg[\s>]/i);
  assert.doesNotMatch(html, /<a[\s>]/i);
  assert.doesNotMatch(html, /<[^>]*\bon[a-z]+\s*=/i);
  assert.doesNotMatch(html, /href\s*=\s*"\s*(javascript|data|vbscript):/i);
  assert.doesNotMatch(html, /href\s*=\s*"\/\//i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=&quot;x&quot; onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /&lt;iframe/);

  // 嵌套在链接文字、标题、表格和自动链接里的 XSS 同样被拦截/转义
  const nested = renderMarkdownSafe([
    '# <script>alert(1)</script>',
    '[<img src=x onerror=alert(1)>](https://visuhive.com/ai-desk/)',
    '<javascript:alert(1)>',
    '价格 \\$100，公式 $x^2$，双反斜杠 \\\\(not math\\\\)',
  ].join('\n\n'));
  assert.doesNotMatch(nested, /<script[\s>]/i);
  assert.doesNotMatch(nested, /<img[\s>]/i);
  assert.doesNotMatch(nested, /href\s*=\s*"\s*javascript:/i);
  assert.match(nested, /价格 \$100/);
  assert.match(nested, /data-math="x\^2"/);
  assert.doesNotMatch(nested, /data-math="not math"/);
});

test('sanitizeHref 与离线 KaTeX 样式资源路径校验', () => {
  assert.deepEqual(sanitizeHref('https://visuhive.com/ai-desk/item/plan'), {
    href: 'https://visuhive.com/ai-desk/item/plan',
    external: true,
  });
  assert.deepEqual(sanitizeHref('/ai-desk/item/plan'), {
    href: '/ai-desk/item/plan',
    external: false,
  });
  assert.deepEqual(sanitizeHref('#heading-1'), {
    href: '#heading-1',
    external: false,
  });
  assert.deepEqual(sanitizeHref('mailto:test@example.com'), {
    href: 'mailto:test@example.com',
    external: false,
  });
  assert.equal(sanitizeHref('javascript:alert(1)'), null);
  assert.equal(sanitizeHref('java\tscript:alert(1)'), null);
  assert.equal(sanitizeHref('data:text/html,hi'), null);
  assert.equal(sanitizeHref('//evil.com'), null);
  assert.equal(sanitizeHref('/\\evil.com'), null);
  assert.equal(sanitizeHref('/\t\\evil.com'), null);
  assert.equal(sanitizeHref('/\n/evil.com'), null);
  assert.equal(sanitizeHref('/&#92;evil.com'), null);
  assert.equal(sanitizeHref('/&#47;evil.com'), null);
  assert.equal(sanitizeHref('/ai-desk\t/item/plan'), null);
  assert.equal(sanitizeHref('&#x999999;'), null);
  assert.equal(sanitizeHref('&#999999999;'), null);
  assert.equal(sanitizeHref('&#xD800;'), null);

  // 回归：越界数字 HTML 实体不抛 RangeError；控制字符混入 /\ 协议相对路径不产出 <a>
  const regression = renderMarkdownSafe([
    '[越界十六进制](&#x999999;)',
    '[越界十进制](&#999999999;)',
    '[代理项](&#xD800;)',
    '[控制字符反斜杠](</\t\\evil.com>)',
    '[实体反斜杠](/&#92;evil.com)',
  ].join('\n\n'));
  assert.doesNotMatch(regression, /<a[\s>]/i);
  assert.match(regression, /越界十六进制/);
  assert.match(regression, /控制字符反斜杠/);

  const assets = getKatexAssetsInfo();
  assert.equal(assets.cssSpecifier, KATEX_CSS_SPECIFIER);
  const require = createRequire(import.meta.url);
  const resolvedCss = require.resolve(assets.cssSpecifier);
  assert.equal(existsSync(resolvedCss), true);
});
