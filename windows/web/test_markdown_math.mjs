import { test } from "node:test";
import assert from "node:assert/strict";
import { render, renderBlocks, blockToMarkdown, blocksToMarkdown } from "./markdown.js";

/** 轻量 DOM 节点桩：给纯 Node 环境的 blockToMarkdown / blocksToMarkdown 往返测试用 */
function el(tagName, { attrs = {}, dataset = {}, classes = [], children = [] } = {}) {
  const node = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    dataset: { ...dataset },
    classList: { contains: (c) => classes.includes(c) },
    childNodes: children,
    children: children.filter((c) => c.nodeType === 1),
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    querySelector: (sel) => {
      if (sel === "table") return children.find((c) => c.tagName === "TABLE") || null;
      return null;
    },
    get textContent() {
      return children.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join("");
    },
  };
  return node;
}

const txt = (value) => ({ nodeType: 3, nodeValue: value });

test("基础行内公式 $xxyy$ 与中文紧邻公式", () => {
  const html1 = render("$xxyy$");
  assert.match(html1, /<span class="md-math" contenteditable="false" data-math="xxyy">/);
  assert.match(html1, /class="katex"/);
  assert.match(html1, /class="katex-mathml"/);
  assert.match(html1, /class="katex-html"/);

  const html2 = render("公式$a_1+a_2$测试，如$xxyy$格式");
  assert.match(html2, /^<p>公式<span class="md-math" contenteditable="false" data-math="a_1\+a_2">.*<\/span>测试，如<span class="md-math" contenteditable="false" data-math="xxyy">.*<\/span>格式<\/p>$/);
  assert.doesNotMatch(html2, /<em>/);
});

test("含 * 与 _ 的行内公式不被粗体/斜体破坏", () => {
  const html = render("计算 $x_1 * x_2$ 和 $a_1 + a_2 = b_1$ 以及 **$y_0$**");
  assert.match(html, /data-math="x_1 \* x_2"/);
  assert.match(html, /data-math="a_1 \+ a_2 = b_1"/);
  assert.match(html, /<strong><span class="md-math" contenteditable="false" data-math="y_0">/);
  assert.doesNotMatch(html, /<em>/);
});

test("块级公式 $$...$$ 支持多行与单行独占", () => {
  const multi = "$$\n\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$";
  const { blocks: multiBlocks } = renderBlocks(multi);
  assert.equal(multiBlocks.length, 1);
  assert.equal(multiBlocks[0].start, 0);
  assert.equal(multiBlocks[0].end, 3);
  assert.match(multiBlocks[0].html, /^<div class="md-math-block" contenteditable="false" data-math="\\int_0\^\\infty e\^\{-x\^2\} dx = \\frac\{\\sqrt\{\\pi\}\}\{2\}">/);
  assert.match(multiBlocks[0].html, /class="katex-display"/);

  const single = "$$E = mc^2$$";
  const { blocks: singleBlocks } = renderBlocks(single);
  assert.equal(singleBlocks.length, 1);
  assert.equal(singleBlocks[0].start, 0);
  assert.equal(singleBlocks[0].end, 1);
  assert.match(singleBlocks[0].html, /^<div class="md-math-block" contenteditable="false" data-math="E = mc\^2">/);
  assert.match(singleBlocks[0].html, /class="katex-display"/);
});

test("行内代码与围栏代码块中的公式原样保留不渲染", () => {
  const inlineCode = render("代码 `$skip$` 与真公式 $real$");
  assert.match(inlineCode, /<code>\$skip\$<\/code>/);
  assert.match(inlineCode, /data-math="real"/);

  const fenced = render("```latex\n$$E = mc^2$$\n$x + y$\n```");
  assert.match(fenced, /^<pre><code>\$\$E = mc\^2\$\$\n\$x \+ y\$<\/code><\/pre>$/);
  assert.doesNotMatch(fenced, /katex/);
  assert.doesNotMatch(fenced, /md-math/);
});

test("转义美元符 \\$ 与货币金额不误判为公式", () => {
  const escaped = render("价格是 \\$100 而不是 $x$");
  assert.match(escaped, /<span data-md="\\\$">\$<\/span>100/);
  assert.match(escaped, /data-math="x"/);

  for (const sample of [
    "$100 and $200",
    "$100+$200",
    "$100 + $200 = $300",
    "US$100 or CA$200",
    "It costs $5.",
    "$ not math $",
  ]) {
    const html = render(sample);
    assert.doesNotMatch(html, /md-math|katex/, `不应误判为公式：${sample}`);
  }

  const mixed = render("花费 $100 得到 $x$");
  assert.match(mixed, /花费 \$100 得到 <span class="md-math" contenteditable="false" data-math="x">/);

  const innerEscaped = render("$\\$5$");
  assert.match(innerEscaped, /data-math="\\\$5"/);
  assert.match(innerEscaped, /class="katex"/);
});

test("残缺非法 LaTeX 容错不崩溃且保留原始 data-math", () => {
  for (const broken of ["$\\frac{1$", "$\\invalidcmd{$"]) {
    const html = render(broken);
    assert.match(html, /class="md-math"/);
    assert.match(html, /class="katex-error"|class="katex"/);
    assert.match(html, /data-math="/);
  }
});

test("公式中的 < > & 正常渲染且 data-math 属性安全转义", () => {
  const cmp = render("$a < b \\& c > d$");
  assert.match(cmp, /data-math="a &lt; b \\&amp; c &gt; d"/);
  assert.match(cmp, /class="katex"/);

  const aligned = render("$$\n\\begin{aligned}\na &< b \\\\\nc &> d\n\\end{aligned}\n$$");
  assert.match(aligned, /class="katex-display"/);
  assert.doesNotMatch(aligned, /katex-error/);

  const xss = render('$x" onmouseover="alert(1)$');
  assert.doesNotMatch(xss, /onmouseover="alert/);
  assert.match(xss, /data-math="x&quot; onmouseover=&quot;alert\(1\)"/);
});

test("DOM 往返序列化：不泄漏 KaTeX 内部文本，块级与行内均幂等", () => {
  const mathSpan = el("span", {
    classes: ["md-math"],
    dataset: { math: "a_1 + a_2" },
    children: [
      el("span", {
        classes: ["katex"],
        children: [
          el("span", { classes: ["katex-mathml"], children: [txt("a_1 + a_2")] }),
          el("span", { classes: ["katex-html"], children: [txt("a1+a2")] }),
        ],
      }),
    ],
  });
  const escSpan = el("span", { dataset: { md: "\\$" }, children: [txt("$")] });
  const codeSpan = el("code", { children: [txt("$skip$")] });
  const para = el("p", {
    children: [
      txt("公式 "),
      mathSpan,
      txt(" 与 "),
      escSpan,
      txt("50 以及 "),
      codeSpan,
    ],
  });
  const mathBlock = el("div", {
    classes: ["md-math-block"],
    dataset: { math: "\\frac{1}{2}" },
    children: [
      el("span", {
        classes: ["katex-display"],
        children: [txt("SHOULD_NOT_LEAK")],
      }),
    ],
  });

  const md1 = blocksToMarkdown([para, mathBlock]);
  assert.equal(md1, "公式 $a_1 + a_2$ 与 \\$50 以及 `$skip$`\n\n$$\n\\frac{1}{2}\n$$");

  // 再渲染再还原，验证幂等
  const { blocks } = renderBlocks(md1);
  assert.equal(blocks.length, 2);
  assert.match(blocks[0].html, /data-math="a_1 \+ a_2"/);
  assert.match(blocks[1].html, /data-math="\\frac\{1\}\{2\}"/);
  assert.equal(blockToMarkdown(mathBlock), "$$\n\\frac{1}{2}\n$$");
});
