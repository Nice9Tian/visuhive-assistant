/**
 * 表格 / 文档 ↔ 纯文本编辑无损转换器。
 * - Markdown 文档（doc）：直接读写 `{ text }`（规范化 `\r\n` / `\r` 为 `\n`）。
 * - 表格（sheet / plan）：零外部依赖、严格遵循 RFC 4180 的 CSV 编解码与结构化中文校验。
 */
import {
  PLAN_COLUMNS,
  hasValidPlanColumns,
  type DocPayload,
  type NotebookItemPayload,
  type NotebookKind,
  type TablePayload,
} from '../protocol/index.ts';

export type CsvDecodeResult =
  | { ok: true; payload: TablePayload }
  | { ok: false; error: string };

export type PlainTextDecodeResult =
  | { ok: true; payload: NotebookItemPayload }
  | { ok: false; error: string };

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function docToPlainText(payload: DocPayload): string {
  return normalizeNewlines(String(payload?.text ?? ''));
}

export function plainTextToDoc(text: string): DocPayload {
  return { text: normalizeNewlines(String(text ?? '')) };
}

/**
 * 编码单个 CSV 单元格：包含英文逗号、双引号、换行或首尾空白时用双引号包裹，内部 `"` 转义为 `""`。
 */
function encodeCsvCell(raw: string): string {
  const value = normalizeNewlines(String(raw ?? ''));
  const needsQuote = /[,"\n\r]/.test(value) || /^\s|\s$/.test(value);
  if (!needsQuote) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function encodeCsvRow(cells: readonly string[]): string {
  // 单列空行用 "" 显式编码，避免落在末尾时与单个尾随换行混淆，保证 100% 往返无损。
  if (cells.length === 1 && cells[0] === '') {
    return '""';
  }
  return cells.map(encodeCsvCell).join(',');
}

/**
 * 将表格 `{ cols, rows }` 编码为严格符合 RFC 4180 的 CSV 文本。
 */
export function tableToCsv(payload: TablePayload): string {
  const cols = Array.isArray(payload?.cols) ? payload.cols.map((c) => (c == null ? '' : String(c))) : [];
  const rows = Array.isArray(payload?.rows)
    ? payload.rows.map((r) => (Array.isArray(r) ? r.map((c) => (c == null ? '' : String(c))) : []))
    : [];

  if (cols.length === 0 && rows.length === 0) return '';

  const lines: string[] = [encodeCsvRow(cols)];
  for (const row of rows) {
    const padded = row.length < cols.length
      ? [...row, ...Array<string>(cols.length - row.length).fill('')]
      : row;
    lines.push(encodeCsvRow(padded));
  }
  return lines.join('\n');
}

type ParseResult =
  | { ok: true; rows: string[][] }
  | { ok: false; error: string };

/**
 * 严格遵循 RFC 4180 的状态机 CSV 解析器。
 * 支持双引号内跨行换行、`""` 转义、`\r\n` 与 `\n`；保留显式空单元格行并忽略末尾单独一个尾随空换行。
 */
function parseRfc4180(rawInput: string): ParseResult {
  let input = rawInput.startsWith('\uFEFF') ? rawInput.slice(1) : rawInput;
  // 忽略文件末尾单独一个尾随换行（\r\n 或 \n），不误生多余空行
  if (input.endsWith('\r\n')) {
    input = input.slice(0, -2);
  } else if (input.endsWith('\n') || input.endsWith('\r')) {
    input = input.slice(0, -1);
  }

  if (input.length === 0) {
    return { ok: true, rows: [] };
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStart = true;
  let afterClosingQuote = false;
  let rowNumber = 1;

  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          afterClosingQuote = true;
          i += 1;
        }
      } else if (ch === '\r') {
        field += '\n';
        i += input[i + 1] === '\n' ? 2 : 1;
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (afterClosingQuote) {
      if (ch === ',') {
        row.push(field);
        field = '';
        fieldStart = true;
        afterClosingQuote = false;
        i += 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        fieldStart = true;
        afterClosingQuote = false;
        rowNumber += 1;
        i += ch === '\r' && input[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      return {
        ok: false,
        error: `第 ${rowNumber} 行双引号后出现多余字符（单元格内如需双引号，请写成 ""）`,
      };
    }

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      return {
        ok: false,
        error: `第 ${rowNumber} 行出现未转义的双引号（含双引号的单元格请用英文双引号包裹并将内部引号写成 ""）`,
      };
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      fieldStart = true;
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStart = true;
      rowNumber += 1;
      i += ch === '\r' && input[i + 1] === '\n' ? 2 : 1;
      continue;
    }

    field += ch;
    fieldStart = false;
    i += 1;
  }

  if (inQuotes) {
    return {
      ok: false,
      error: `第 ${rowNumber} 行存在未闭合的双引号，请补全闭合的英文双引号`,
    };
  }

  row.push(field);
  rows.push(row);
  return { ok: true, rows };
}

/**
 * 将用户编辑的 CSV 文本解码为 `{ cols, rows }` 并执行严格校验：
 * - 拒绝完全空白无表头输入；
 * - 短行右侧补 `""` 对齐；
 * - 超长行拒绝保存并报告精确行号/列数（绝不静默截断丢数据）；
 * - 计划表（`kind === 'plan'`）强制要求首行表头精确为 `状态,任务,时间,备注`。
 */
export function csvToTable(csvText: string, kind: 'sheet' | 'plan' = 'sheet'): CsvDecodeResult {
  const raw = String(csvText ?? '');
  if (raw.replace(/^\uFEFF/, '').trim().length === 0) {
    return { ok: false, error: '表格至少需要保留第一行表头' };
  }

  const parsed = parseRfc4180(raw);
  if (!parsed.ok) return parsed;

  if (parsed.rows.length === 0) {
    return { ok: false, error: '表格至少需要保留第一行表头' };
  }

  const cols = parsed.rows[0]!;
  if (cols.length === 0 || (cols.length === 1 && cols[0]!.trim() === '' && parsed.rows.length === 1)) {
    return { ok: false, error: '表格至少需要保留第一行表头' };
  }

  if (kind === 'plan' && !hasValidPlanColumns(cols)) {
    return {
      ok: false,
      error: `计划表第一行表头必须保持为：${PLAN_COLUMNS.join(',')}`,
    };
  }

  const colCount = cols.length;
  const rows: string[][] = [];
  for (let i = 1; i < parsed.rows.length; i++) {
    const srcRow = parsed.rows[i]!;
    const lineNo = i + 1;
    if (srcRow.length > colCount) {
      return {
        ok: false,
        error: `第 ${lineNo} 行有 ${srcRow.length} 列，超过了表头的 ${colCount} 列（若单元格内含逗号，请用英文双引号包裹）`,
      };
    }
    if (srcRow.length < colCount) {
      rows.push([...srcRow, ...Array<string>(colCount - srcRow.length).fill('')]);
    } else {
      rows.push([...srcRow]);
    }
  }

  return { ok: true, payload: { cols: [...cols], rows } };
}

/** 统一按条目类型将 payload 转为纯文本编辑内容。 */
export function itemPayloadToPlainText(kind: NotebookKind, payload: NotebookItemPayload): string {
  if (kind === 'doc') {
    return docToPlainText(payload as DocPayload);
  }
  return tableToCsv(payload as TablePayload);
}

/** 统一按条目类型将纯文本编辑内容解析并校验回 payload。 */
export function plainTextToItemPayload(kind: NotebookKind, text: string): PlainTextDecodeResult {
  if (kind === 'doc') {
    return { ok: true, payload: plainTextToDoc(text) };
  }
  return csvToTable(text, kind);
}
