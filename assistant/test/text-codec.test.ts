import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  csvToTable,
  docToPlainText,
  itemPayloadToPlainText,
  plainTextToDoc,
  plainTextToItemPayload,
  tableToCsv,
} from '../src/text-codec/index.ts';
import type { TablePayload } from '../src/protocol/index.ts';

test('Markdown 文档无损读写（规范化 CRLF -> LF）', () => {
  assert.equal(docToPlainText({ text: '# 标题\r\n第一行\r\n第二行' }), '# 标题\n第一行\n第二行');
  assert.deepEqual(plainTextToDoc('# 标题\r\n第一行\n'), { text: '# 标题\n第一行\n' });
  assert.equal(itemPayloadToPlainText('doc', { text: 'hello' }), 'hello');
  assert.deepEqual(plainTextToItemPayload('doc', 'hello'), { ok: true, payload: { text: 'hello' } });
});

test('RFC 4180 CSV 100% 往返无损：逗号、双引号、多行换行、首尾空白、中文与空单元格', () => {
  const original: TablePayload = {
    cols: ['名称,含逗号', '带"引号"列', '  首尾空白  ', '备注'],
    rows: [
      ['普通', 'a,b,c', '他说："你好"', '第一行\n第二行\n第三行'],
      ['', '', '', ''],
      [' 前导空格', '尾随空格 ', '"""三引号"""', '混合, "引号"\n与换行'],
      ['emoji 🎉', 'a|b', '100%', ''],
    ],
  };

  const csv = tableToCsv(original);
  const decoded = csvToTable(csv, 'sheet');
  assert.equal(decoded.ok, true);
  assert.deepEqual(decoded.payload, original);

  // 带一个尾随 \n 或 \r\n 同样精确还原，不误生多余空行
  const decodedWithLf = csvToTable(`${csv}\n`, 'sheet');
  assert.equal(decodedWithLf.ok, true);
  assert.deepEqual(decodedWithLf.payload, original);

  const decodedWithCrlf = csvToTable(`${csv.replace(/\n/g, '\r\n')}\r\n`, 'sheet');
  assert.equal(decodedWithCrlf.ok, true);
  assert.deepEqual(decodedWithCrlf.payload, original);
});

test('单列表末尾显式空行同样 100% 往返无损', () => {
  const singleCol: TablePayload = {
    cols: ['条目'],
    rows: [['第一条'], [''], ['第三条'], ['']],
  };
  const csv = tableToCsv(singleCol);
  const decoded = csvToTable(csv, 'sheet');
  assert.equal(decoded.ok, true);
  assert.deepEqual(decoded.payload, singleCol);
});

test('空表头/空白输入报错，仅表头合法', () => {
  for (const empty of ['', '   ', '\n\n', '\uFEFF  \r\n']) {
    const res = csvToTable(empty, 'sheet');
    assert.equal(res.ok, false);
    assert.equal(res.error, '表格至少需要保留第一行表头');
  }

  const headerOnly = csvToTable('时间,项目,备注\n', 'sheet');
  assert.equal(headerOnly.ok, true);
  assert.deepEqual(headerOnly.payload, { cols: ['时间', '项目', '备注'], rows: [] });
});

test('短行自动右侧补齐空串，超长行报错绝不静默截断丢数据', () => {
  const shortRow = csvToTable('时间,项目,备注\n12-14,买菜\n12-15', 'sheet');
  assert.equal(shortRow.ok, true);
  assert.deepEqual(shortRow.payload, {
    cols: ['时间', '项目', '备注'],
    rows: [
      ['12-14', '买菜', ''],
      ['12-15', '', ''],
    ],
  });

  const overflow = csvToTable('时间,项目,备注\n12-14,买菜,正常\n12-15,写报告,含逗号,未加引号', 'sheet');
  assert.equal(overflow.ok, false);
  assert.match(overflow.error, /第 3 行有 4 列，超过了表头的 3 列/);
  assert.match(overflow.error, /英文双引号包裹/);
});

test('计划表（plan）专属表头保护', () => {
  const validPlan = csvToTable('状态,任务,时间,备注\n待办,完成第一阶段,2026-12-14,"高优,不延期"', 'plan');
  assert.equal(validPlan.ok, true);
  assert.deepEqual(validPlan.payload, {
    cols: ['状态', '任务', '时间', '备注'],
    rows: [['待办', '完成第一阶段', '2026-12-14', '高优,不延期']],
  });

  const renamedHeader = csvToTable('状态,待办事项,时间,备注\n待办,x,12-14,', 'plan');
  assert.equal(renamedHeader.ok, false);
  assert.equal(renamedHeader.error, '计划表第一行表头必须保持为：状态,任务,时间,备注');

  const droppedCol = csvToTable('状态,任务,时间\n待办,x,12-14', 'plan');
  assert.equal(droppedCol.ok, false);
  assert.equal(droppedCol.error, '计划表第一行表头必须保持为：状态,任务,时间,备注');

  const unified = plainTextToItemPayload('plan', '状态,任务,时间,备注\n进行中,同步,12-14,');
  assert.equal(unified.ok, true);
});

test('引号语法错误返回明确中文提示', () => {
  const unclosed = csvToTable('A,B\n"未闭合,1', 'sheet');
  assert.equal(unclosed.ok, false);
  assert.match(unclosed.error, /未闭合的双引号/);

  const trailing = csvToTable('A,B\n"abc"def,1', 'sheet');
  assert.equal(trailing.ok, false);
  assert.match(trailing.error, /双引号后出现多余字符/);

  const unescaped = csvToTable('A,B\nab"cd,1', 'sheet');
  assert.equal(unescaped.ok, false);
  assert.match(unescaped.error, /未转义的双引号/);
});
