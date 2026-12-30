// 前端决策逻辑回归测试（node --test 风格的自包含脚本，零依赖）。
//
// 直接抽取 index.html 中的真实函数源码求值，不复制逻辑——
// 被测的是产品代码本身，防止「测试绿了、页面改了」的分叉。
// 覆盖 Kimi 二轮 #6 / #9：跨格逐段排除、批量 ignore_values 组值口径。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(HERE, 'index.html'), 'utf8');

/** 按花括号配平从 index.html 抽取函数声明源码。 */
function extractFn(name) {
  const marker = `function ${name}(`;
  const from = html.indexOf(marker);
  assert.notEqual(from, -1, `index.html 中找不到 ${name}`);
  let depth = 0;
  let started = false;
  for (let i = from + marker.length - 1; i < html.length; i++) {
    const ch = html[i];
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') {
      depth--;
      if (started && depth === 0) return html.slice(from, i + 1);
    }
  }
  throw new Error(`无法配平抽取 ${name}`);
}

/** 抽取 const findGroup = ... ; */
function extractConst(name) {
  const marker = `const ${name} =`;
  const from = html.indexOf(marker);
  assert.notEqual(from, -1, `index.html 中找不到 ${name}`);
  const end = html.indexOf(';', from);
  assert.notEqual(end, -1, `无法截取 ${name}`);
  return html.slice(from, end + 1);
}

const sources = [
  extractConst('findGroup'),
  extractFn('linearSlice'),
  extractFn('overlapsManual'),
  extractFn('applyDetectSheet'),
  extractFn('maskSpans'),
  extractFn('syncBatchIgnoredFromGroups'),
].join('\n');

const makeContext = (state, batch = { ignored: new Set() }) =>
  new Function('state', 'batch', 'renderAll', `${sources}
    return { applyDetectSheet, maskSpans, syncBatchIgnoredFromGroups };
  `)(state, batch, () => {});

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

/** 三格线性视图：单元格之间以 1 个字符（换行）分隔。 */
function sheetState() {
  return {
    nextGid: 1,
    cells: [
      { sheet: 0, row: 0, col: 0, start: 0, end: 8, value: 'Zhejiang' },
      { sheet: 0, row: 0, col: 1, start: 9, end: 14, value: 'WenEr' },
      { sheet: 0, row: 0, col: 2, start: 15, end: 20, value: 'Lu281' },
    ],
    groups: [],
    batchPreview: null,
  };
}

test('跨格实体渲染拆段但保留后端组值与统一 submit 区间', () => {
  const state = sheetState();
  const ctx = makeContext(state);
  ctx.applyDetectSheet([{
    start: 0, end: 20, value: 'Zhejiang\nWenEr\nLu281', source: 'auto',
  }]);
  assert.equal(state.groups.length, 1);
  const g = state.groups[0];
  // 组值必须与后端 EntityView.value 完全一致（含换行），否则批量 ignore_values 匹配不上
  assert.equal(g.value, 'Zhejiang\nWenEr\nLu281');
  assert.equal(g.occurrences.length, 3);
  assert.deepEqual(g.occurrences.map(o => o.text), ['Zhejiang', 'WenEr', 'Lu281']);
  for (const o of g.occurrences) {
    assert.deepEqual(o.submit, { start: 0, end: 20 });
  }
});

test('跨格实体整组全选时只提交原始整段一次', () => {
  const state = sheetState();
  const ctx = makeContext(state);
  ctx.applyDetectSheet([{
    start: 0, end: 20, value: 'Zhejiang\nWenEr\nLu281', source: 'auto',
  }]);
  assert.deepEqual(ctx.maskSpans(), [{ start: 0, end: 20, source: 'other' }]);
});

test('跨格实体任一段被排除时整组不提交（也不退化成逐格提交）', () => {
  const state = sheetState();
  const ctx = makeContext(state);
  ctx.applyDetectSheet([{
    start: 0, end: 20, value: 'Zhejiang\nWenEr\nLu281', source: 'auto',
  }]);
  state.groups[0].occurrences[1].excluded = true;
  assert.deepEqual(ctx.maskSpans(), [], '取消一格不应把整段或其它格送进 /api/mask');
});

test('跨格实体按来源标注 library/other，重叠区间兜底贪心', () => {
  const state = sheetState();
  const ctx = makeContext(state);
  ctx.applyDetectSheet([{
    start: 0, end: 20, value: 'Zhejiang\nWenEr\nLu281', source: 'auto',
  }]);
  state.groups[0].source = 'user'; // 脱敏库建议组
  assert.deepEqual(ctx.maskSpans(), [{ start: 0, end: 20, source: 'library' }]);

  // 手动新增一段与本组相交：贪心出口必须丢弃相交项，绝不产出重叠区间
  state.groups.push({
    gid: 99, value: 'WenEr', source: 'manual',
    occurrences: [{ start: 9, end: 14, sheet: 0, row: 0, col: 1 }],
  });
  const spans = ctx.maskSpans();
  assert.equal(spans.length, 1);
  assert.ok(spans[0].start < spans[0].end);
});

test('批量预览排除回写：全排除才加入 ignore_values，删条按 seen 判定', () => {
  const state = sheetState();
  const batch = { ignored: new Set(['D值']) };
  state.batchPreview = { seen: new Set(['A值', 'B值', 'C值']) };
  state.groups = [
    {
      gid: 1, value: 'A值', source: 'auto',
      occurrences: [
        { start: 0, end: 2, excluded: true },
        { start: 9, end: 11, excluded: true },
      ],
    },
    {
      gid: 2, value: 'B值', source: 'auto',
      occurrences: [
        { start: 2, end: 4, excluded: true },
        { start: 11, end: 13, excluded: false },
      ],
    },
    // C值 已从 groups 删除（用户点了「删除此条」），但本份 seen 出现过 → 整批放行
  ];
  makeContext(state, batch).syncBatchIgnoredFromGroups();
  assert.ok(batch.ignored.has('A值'), '每一处都取消 → 加入 ignore_values');
  assert.ok(!batch.ignored.has('B值'), '仍有一处保留 → 不得放行整批');
  assert.ok(batch.ignored.has('C值'), '本份 seen 中出现且整条被删 → 加入 ignore_values');
  assert.ok(batch.ignored.has('D值'), '本份未出现过的值不得被误判成已删');
});

test('批量预览中先全排除再恢复一处，应从 ignore_values 移除', () => {
  const state = sheetState();
  const batch = { ignored: new Set(['A值']) };
  state.batchPreview = { seen: new Set(['A值']) };
  state.groups = [{
    gid: 1, value: 'A值', source: 'auto',
    occurrences: [{ start: 0, end: 2, excluded: true }, { start: 9, end: 11, excluded: false }],
  }];
  makeContext(state, batch).syncBatchIgnoredFromGroups();
  assert.ok(!batch.ignored.has('A值'), '恢复一处后应恢复整批脱敏');
});

let passed = 0;
for (const [name, fn] of tests) {
  fn();
  console.log(`ok - ${name}`);
  passed++;
}
console.log(`\n${passed} passed; 0 failed`);
