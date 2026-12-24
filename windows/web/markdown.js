// 小型 Markdown 渲染（AI 记事本的文档、对话回复用），离线内置 KaTeX 数学公式。
// 支持：标题、段落、换行、粗体 / 斜体 / 删除线、行内代码、代码块、链接、引用、分隔线、
//       有序 / 无序列表（可嵌套）、任务列表 [ ] / [x]、GFM 表格、行内与块级 LaTeX 数学公式。
// 先保护代码与公式并整体转义 HTML，再加标记，所以内容里的 HTML 一律按文字显示。

import katex from "./vendor/katex/katex.mjs";

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const escapeAttr = (s) => escapeHtml(s).replace(/'/g, "&#39;").replace(/\n/g, "&#10;");

const SLOT_OPEN = "\uE000";
const SLOT_CLOSE = "\uE001";
const SLOT_RE = /\uE000(\d+)\uE001/g;

function renderMath(latex, displayMode, delim) {
  const rendered = katex.renderToString(latex, {
    displayMode,
    throwOnError: false,
    strict: "ignore",
    trust: false,
    output: "htmlAndMathml",
  });
  const attr = escapeAttr(latex);
  if (displayMode) {
    return `<div class="md-math-block" contenteditable="false" data-math="${attr}">${rendered}</div>`;
  }
  const delimAttr = delim && delim !== "$" ? ` data-math-delim="${escapeAttr(delim)}"` : "";
  return `<span class="md-math" contenteditable="false" data-math="${attr}"${delimAttr}>${rendered}</span>`;
}

/** 计算位置 pos 前面连续反斜杠的个数（奇数表示被转义）。 */
function precedingBackslashes(text, pos) {
  let n = 0;
  for (let k = pos - 1; k >= 0 && text[k] === "\\"; k--) n++;
  return n;
}

/** 在同一行内从 start 起查找行内 $...$ 的闭合 $。
 *  LaTeX 行内公式里不能出现未转义的裸 $，所以只看第一个未转义的 $：
 *  满足「非空、闭合 $ 左侧非空白、闭合 $ 右侧非 ASCII 数字」才成立，避免 $100 and $200 或 $100+$200 被误判。 */
function findInlineMathEnd(text, start) {
  let j = start;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\n") return -1;
    if (ch === "\\") { j += 2; continue; }
    if (ch === "$") {
      if (j === start) return -1;
      if (/\s/.test(text[j - 1])) return -1;
      if (j + 1 < text.length && /[0-9]/.test(text[j + 1])) return -1;
      return j;
    }
    j++;
  }
  return -1;
}

/** 在同一行内从 start 起查找行内 $$...$$ 的闭合 $$。 */
function findInlineDoubleMathEnd(text, start) {
  let j = start;
  while (j + 1 < text.length) {
    if (text[j] === "\n") return -1;
    if (text[j] === "$" && text[j + 1] === "$" && precedingBackslashes(text, j) % 2 === 0) {
      return j;
    }
    j++;
  }
  return -1;
}

function inline(text) {
  const slots = [];
  const put = (html) => `${SLOT_OPEN}${slots.push(html) - 1}${SLOT_CLOSE}`;
  let buf = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    // 1. 行内代码 `...` 优先级最高，里面的 $ 不解析为公式
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        buf += put(`<code>${escapeHtml(text.slice(i + 1, end))}</code>`);
        i = end + 1;
        continue;
      }
    }
    // 2. 转义美元符 \$（前导反斜杠为偶数个才算转义 $）-> 渲染为字面量 $，带 data-md 以便 WYSIWYG 回写保持 \$
    if (ch === "\\" && text[i + 1] === "$" && precedingBackslashes(text, i) % 2 === 0) {
      buf += put('<span data-md="\\$">$</span>');
      i += 2;
      continue;
    }
    // 3. 行内双美元 $$...$$（在段落/列表/表格里用行内 span 渲染，保持有效 HTML 与无损回写）
    if (ch === "$" && text[i + 1] === "$") {
      const end = findInlineDoubleMathEnd(text, i + 2);
      if (end > i + 2) {
        const inner = text.slice(i + 2, end);
        if (inner.trim()) {
          buf += put(renderMath(inner, false, "$$"));
          i = end + 2;
          continue;
        }
      }
      buf += "$$";
      i += 2;
      continue;
    }
    // 4. 行内单美元 $...$（左 $ 后不能紧跟空白；在粗体/斜体替换之前占位，保护 _ 和 *）
    if (ch === "$" && i + 1 < text.length && !/\s/.test(text[i + 1]) && text[i + 1] !== "$") {
      const end = findInlineMathEnd(text, i + 1);
      if (end > i + 1) {
        buf += put(renderMath(text.slice(i + 1, end), false));
        i = end + 1;
        continue;
      }
    }
    buf += ch;
    i++;
  }

  let s = escapeHtml(buf)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')
    .replace(/(^|[\s(（])(https?:\/\/[^\s<)）\uE000]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer noopener">$2</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/&lt;br\s*\/?&gt;/g, "<br>");
  return s.replace(SLOT_RE, (_, idx) => slots[Number(idx)]);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

const isTableSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function renderList(lines, start) {
  // 按缩进收集一整个列表，嵌套的子列表递归渲染
  const baseIndent = lines[start].match(LIST)[1].length;
  const ordered = /\d/.test(lines[start].match(LIST)[2]);
  const items = [];
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(LIST);
    if (m && m[1].length === baseIndent && /\d/.test(m[2]) === ordered) {
      items.push({ text: m[3], children: [] });
      i++;
    } else if (items.length && lines[i].trim() && (lines[i].match(/^\s*/)[0].length > baseIndent)) {
      items[items.length - 1].children.push(lines[i]);
      i++;
    } else {
      break;
    }
  }
  const html = items.map(({ text, children }) => {
    const task = text.match(/^\[([ xX])\]\s+(.*)$/);
    let body = task
      ? `<span class="task${task[1] === " " ? "" : " done"}">${task[1] === " " ? "☐" : "☑"}</span> ${inline(task[2])}`
      : inline(text);
    if (children.length) body += render(children.join("\n"));
    return `<li${task ? ' class="task-item"' : ""}>${body}</li>`;
  }).join("");
  return { html: ordered ? `<ol>${html}</ol>` : `<ul>${html}</ul>`, next: i };
}

/** 识别块级 $$...$$：支持单行独占 $$E=mc^2$$ 与标准多行 $$ ... $$；未闭合时不吞后续内容。 */
function matchMathBlock(lines, start) {
  const trimmed = lines[start].trim();
  if (!trimmed.startsWith("$$")) return null;
  // 单行独占块：整行以 $$ 开头且以 $$ 结尾，中间无其它 $$
  if (trimmed.length > 4 && trimmed.endsWith("$$")) {
    const inner = trimmed.slice(2, -2);
    if (inner.trim() && !inner.includes("$$")) {
      return { latex: inner.trim(), next: start + 1 };
    }
    return null;
  }
  // 多行块：第一行是 $$（或 $$ 开头后接公式内容），向后找闭合的 $$
  const firstRest = trimmed.slice(2);
  if (firstRest.includes("$$")) return null;
  for (let j = start + 1; j < lines.length; j++) {
    const endTrim = lines[j].trim();
    if (endTrim.endsWith("$$") && precedingBackslashes(endTrim, endTrim.length - 2) % 2 === 0) {
      const parts = [];
      if (firstRest.trim()) parts.push(firstRest.trim());
      for (let k = start + 1; k < j; k++) parts.push(lines[k]);
      const lastRest = endTrim.slice(0, -2);
      if (lastRest.trim()) parts.push(lastRest.trimEnd());
      const latex = parts.join("\n").trim();
      if (!latex) return null;
      return { latex, next: j + 1 };
    }
  }
  return null;
}

/** 顶层块：[{ html, start, end }]，start/end 是这一块在源码里的行号范围（左闭右开）。
 *  AI 记事本的所见即所得编辑用它：没改过的块原样保留源码，改过的块才从 HTML 转回 Markdown。 */
export function renderBlocks(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let para = [];
  let paraStart = 0;
  const flush = () => {
    if (para.length) out.push({ html: `<p>${para.map(inline).join("<br>")}</p>`, start: paraStart, end: paraStart + para.length });
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const start = i;
    const push = (html) => out.push({ html, start, end: Math.min(i, lines.length) });
    const fence = line.match(/^\s*(```|~~~)(.*)$/);
    if (fence) {
      flush();
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) code.push(lines[i++]);
      i++;
      push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flush(); i++; continue; }
    const mathBlock = matchMathBlock(lines, i);
    if (mathBlock) {
      flush();
      i = mathBlock.next;
      push(renderMath(mathBlock.latex, true));
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      flush();
      i++;
      push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); i++; push("<hr>"); continue; }
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flush();
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(splitRow(lines[i++]));
      push(`<div class="md-table"><table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join("")}</tr></thead><tbody>${
        rows.map((r) => `<tr>${head.map((_, c) => `<td>${inline(r[c] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
      push(`<blockquote>${render(quote.join("\n"))}</blockquote>`);
      continue;
    }
    if (LIST.test(line)) {
      flush();
      const { html, next } = renderList(lines, i);
      i = next;
      push(html);
      continue;
    }
    if (!para.length) paraStart = i;
    para.push(line);
    i++;
  }
  flush();
  return { lines, blocks: out };
}

export function render(markdown) {
  return renderBlocks(markdown).blocks.map((b) => b.html).join("");
}

// ---------------------------------------------------------------- HTML 转回 Markdown
// 只认上面渲染出来的这些标记，外加可编辑区域里浏览器自己会生成的 div / b / i / strike 等。

const BLOCK_TAGS = /^(P|DIV|H[1-6]|UL|OL|PRE|BLOCKQUOTE|TABLE|HR)$/;

/** 把 ** / ~~ 之类的标记贴着文字加，首尾空白留在标记外面（不然渲染不出来） */
function wrap(text, mark) {
  const m = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
  return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : text;
}

/** 行内内容转 Markdown。br 在段落里是换行，在标题、列表项、表格里要写成 <br>（或空格）。 */
function inlineMd(nodes, br) {
  let s = "";
  for (const n of nodes) {
    if (n.nodeType === 3) {
      s += n.nodeValue.replace(/\u00a0/g, " ").replace(/\n/g, br === "\n" ? "\n" : " ");
      continue;
    }
    if (n.nodeType !== 1 || n.classList.contains("task")) continue;
    // 数学公式直接读 data-math，绝不递归遍历 KaTeX 内部的 .katex-mathml / .katex-html
    if (n.dataset?.math !== undefined) {
      const delim = n.dataset.mathDelim || "$";
      s += `${delim}${n.dataset.math}${delim}`;
      continue;
    }
    // 转义美元符 \$：若前缀 $ 仍在则还原为 \$（即使浏览器把后续输入塞进同一个 span 也能保住）
    if (n.dataset?.md !== undefined && n.textContent.startsWith("$")) {
      s += n.dataset.md + n.textContent.slice(1);
      continue;
    }
    const tag = n.tagName;
    if (tag === "BR") { s += br; continue; }
    const inner = inlineMd(n.childNodes, br);
    if (tag === "STRONG" || tag === "B") s += wrap(inner, "**");
    else if (tag === "EM" || tag === "I") s += wrap(inner, "*");
    else if (tag === "DEL" || tag === "S" || tag === "STRIKE") s += wrap(inner, "~~");
    else if (tag === "CODE") s += n.textContent ? `\`${n.textContent}\`` : "";
    else if (tag === "A") {
      const href = n.getAttribute("href") || "";
      s += !href || inner === href || !inner.trim() ? inner || href : `[${inner}](${href})`;
    } else if (BLOCK_TAGS.test(tag)) s += (s && !s.endsWith(br) ? br : "") + inner;
    else s += inner;
  }
  return s;
}

function trimBreaks(text, br) {
  let s = text;
  while (s.endsWith(br)) s = s.slice(0, -br.length);
  while (s.startsWith(br)) s = s.slice(br.length);
  return s;
}

function listMd(list, indent) {
  const ordered = list.tagName === "OL";
  const out = [];
  let n = 1;
  for (const li of list.children) {
    if (li.tagName === "UL" || li.tagName === "OL") {   // 浏览器缩进时会把子列表直接放在列表里
      out.push(listMd(li, indent + "  "));
      continue;
    }
    const marker = ordered ? `${n++}.` : "-";
    const task = li.querySelector(":scope > .task");
    const box = task ? (task.classList.contains("done") ? "[x] " : "[ ] ") : "";
    const inlineNodes = [];
    const subs = [];
    for (const c of li.childNodes) (c.nodeType === 1 && (c.tagName === "UL" || c.tagName === "OL") ? subs : inlineNodes).push(c);
    const text = trimBreaks(inlineMd(inlineNodes, "<br>").trim(), "<br>").trim();
    if (!text && !box && !subs.length) continue;
    out.push(`${indent}${marker} ${box}${text}`);
    const childIndent = indent + " ".repeat(marker.length + 1);
    for (const sub of subs) out.push(listMd(sub, childIndent));
  }
  return out.filter(Boolean).join("\n");
}

function tableMd(table) {
  const rows = [...table.rows].map((tr) => [...tr.cells].map((c) =>
    trimBreaks(inlineMd(c.childNodes, "<br>").trim(), "<br>").trim().replace(/\|/g, "\\|")));
  if (!rows.length) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r) => `| ${Array.from({ length: width }, (_, c) => r[c] ?? "").join(" | ")} |`;
  return [line(rows[0]), `| ${Array(width).fill("---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
}

/** 一串块级节点转 Markdown，块与块之间空一行。 */
export function blocksToMarkdown(nodes) {
  return [...nodes].map(blockToMarkdown).filter((s) => s.trim()).join("\n\n");
}

/** 一个顶层节点（段落、标题、列表、代码块、引用、表格、公式块……或者浏览器生成的 div、裸文字）转 Markdown。 */
export function blockToMarkdown(node) {
  if (node.nodeType === 3) return node.nodeValue.replace(/\u00a0/g, " ").trim();
  if (node.nodeType !== 1) return "";
  const tag = node.tagName;
  if (tag === "DIV" && (node.classList.contains("md-math-block") || node.dataset?.math !== undefined)) {
    return `$$\n${node.dataset.math}\n$$`;
  }
  const heading = tag.match(/^H([1-6])$/);
  if (heading) return `${"#".repeat(Number(heading[1]))} ${inlineMd(node.childNodes, " ").trim()}`;
  if (tag === "HR") return "---";
  if (tag === "PRE") return `\`\`\`\n${node.textContent.replace(/\n$/, "")}\n\`\`\``;
  if (tag === "UL" || tag === "OL") return listMd(node, "");
  if (tag === "TABLE") return tableMd(node);
  if (tag === "BLOCKQUOTE") {
    return blocksToMarkdown(node.childNodes).split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
  }
  if (tag === "DIV" && node.classList.contains("md-table")) {
    const table = node.querySelector("table");
    return table ? tableMd(table) : "";
  }
  // div 里面又包了块（浏览器编辑时会这样）：逐块转
  if ([...node.children].some((c) => BLOCK_TAGS.test(c.tagName))) return blocksToMarkdown(node.childNodes);
  return trimBreaks(inlineMd(node.childNodes, "\n"), "\n").replace(/[ \t]+$/gm, "");
}
