#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const dictSrc = fs.readFileSync('public/vi-i18n-dict.js', 'utf8');
const i18nSrc = fs.readFileSync('public/vi-i18n.js', 'utf8');
const appSrc = fs.readFileSync('public/app.js', 'utf8');

// 1. Test vi-i18n-dict + vi-i18n inside clean VM
let lastConfirm = '';
const ctx = {
  localStorage: { getItem: () => 'vi', setItem: () => {} },
  alert: () => {},
  confirm: (msg) => { lastConfirm = msg; return true; },
  prompt: () => '',
  console,
};
ctx.window = ctx;
ctx.globalThis = ctx;
vm.runInNewContext(dictSrc, ctx);
vm.runInNewContext(i18nSrc, ctx);

const { translateString } = ctx.NovelViI18n;
assert.equal(translateString('Candidate'), 'Bản nháp ứng viên');
assert.equal(translateString('PASS'), 'ĐẠT');
assert.equal(translateString('ISSUES'), 'CÓ VẤN ĐỀ');
assert.equal(translateString('PARTIAL_VERIFIED'), 'ĐÃ XÁC MINH MỘT PHẦN');
assert.equal(translateString('Candidate · 待确认'), 'Bản nháp · Chờ xác nhận');
assert.equal(translateString('第12章'), 'Chương 12');
assert.equal(translateString('独立复核（已复核）'), 'Kiểm định độc lập (Đã xác nhận)');
// Preserve non-UI technical strings & URLs untouched
assert.equal(translateString('https://api.example.com/v1/chat'), 'https://api.example.com/v1/chat');
assert.equal(translateString('deepseek-flash'), 'deepseek-flash');
assert.equal(translateString('Normal English paragraph stays intact.'), 'Normal English paragraph stays intact.');

// Native dialog wrapper translates alert/confirm/prompt messages in headless window
if (typeof ctx.confirm === 'function') {
  ctx.confirm('确定删除该分类？');
  assert.equal(lastConfirm, 'Xác nhận xóa nhóm danh mục này?');
  assert.doesNotMatch(lastConfirm, /[\u4e00-\u9fff]/, 'confirm message must be translated cleanly');
}

// 2. Test real helper functions extracted from public/app.js
function sliceFn(src, sig) {
  const start = src.indexOf(sig);
  assert.ok(start >= 0, `Missing ${sig} in public/app.js`);
  let at = start;
  while ((at = src.indexOf('\n}', at + 1)) >= 0) {
    const candidate = src.slice(start, at + 2);
    try {
      new vm.Script(candidate);
      return candidate;
    } catch (_) { /* keep scanning to matching closing brace */ }
  }
  throw new Error(`Unclosed function for ${sig}`);
}

const appCtx = {
  viText: translateString,
  WORLD_ENTRY_RECOMMENDED_CHARS: 600,
  state: {
    worldEntries: [
      { id: 1, title: 'Luật thủy hệ', keywords: 'sông, biển', content: 'x'.repeat(650), is_pinned: 1, priority: 90, position: 1 },
      { id: 2, title: 'Thuế công nghiệp', keywords: 'thuế, nhà máy', content: 'ngắn', is_pinned: 0, priority: 95, position: 0 },
    ],
    worldQuery: '',
    worldFilter: 'all',
    worldSort: 'priority',
    terms: [
      { id: 10, category_id: 1, title: 'Hạm đội Nam Uyên', content: 'tàu sắt', tags: 'quân sự' },
      { id: 11, category_id: 2, title: 'Ngân hàng Hoàng gia', content: 'tàu sắt tiền tệ', tags: 'kinh tế' },
    ],
    currentCategoryId: 1,
    termQuery: 'tàu sắt',
    characters: [
      { id: 20, name: 'Nguyễn Minh', identity: 'Đô đốc', aliases: 'A Minh, Minh Công', tags: 'Quân đội, Chính', personality: 'Trầm tĩnh' },
      { id: 21, name: 'Lê Lan', identity: 'Thương nhân', aliases: 'Cô Ba', tags: 'Kinh tế', personality: 'Sắc sảo' },
    ],
    characterQuery: 'Minh Công',
    characterTagFilter: '',
  }
};

vm.runInNewContext([
  sliceFn(appSrc, 'function worldBudgetMeta('),
  sliceFn(appSrc, 'function filterWorldEntries('),
  sliceFn(appSrc, 'function filterTermsList('),
  sliceFn(appSrc, 'function filterCharactersList('),
  sliceFn(appSrc, 'function sanitizeAITailLine('),
  sliceFn(appSrc, 'function sanitizeAITailLines('),
  sliceFn(appSrc, 'function plotlineDisplayTitle('),
].join('\n'), appCtx);

assert.equal(appCtx.worldBudgetMeta('a'.repeat(600)).over, false);
assert.equal(appCtx.worldBudgetMeta('a'.repeat(601)).over, true);

const sortedWorld = appCtx.filterWorldEntries();
assert.deepEqual(sortedWorld.map((w) => w.id), [2, 1], 'priority sort puts priority=95 before 90');
appCtx.state.worldFilter = 'pinned';
assert.deepEqual(appCtx.filterWorldEntries().map((w) => w.id), [1]);

// Regression test: term-search MUST respect selected category
const catTerms = appCtx.filterTermsList();
assert.deepEqual(catTerms.map((t) => t.id), [10], '#term-search must filter within currentCategoryId');

// Regression test: character-search MUST match aliases and respect tag filter
assert.deepEqual(appCtx.filterCharactersList().map((c) => c.id), [20], '#character-search must match aliases');
appCtx.state.characterQuery = '';
appCtx.state.characterTagFilter = 'Kinh tế';
assert.deepEqual(appCtx.filterCharactersList().map((c) => c.id), [21], 'characterTagFilter must narrow character list');

// DSH reasoning sanitizer
const cleanedTail = appCtx.sanitizeAITailLines([
  'dsh: reasoning:',
  'Request directs organizing narrative content.',
  'Initial parsing stops.',
  'dsh: tool_call: novel_event_add',
  'Đang ghi sự kiện chương 5'
].join('\n'));
assert.equal(cleanedTail.some((l) => l.includes('Request directs')), false);
assert.ok(cleanedTail.some((l) => l.includes('[DSH] AI đang suy luận')), 'keeps DSH reasoning summary badge');
assert.ok(cleanedTail.some((l) => l.includes('[DSH] Gọi công cụ: novel_event_add')));

assert.equal(appCtx.plotlineDisplayTitle({ title: '主线：Công nghiệp hóa' }), 'Công nghiệp hóa');
assert.ok(appSrc.includes("const SETTINGS_VIEWS = ['plot', 'outline', 'terms', 'characters', 'memory']") || /SETTINGS_VIEWS\s*=\s*\[\s*'plot'/.test(appSrc));

console.log('✓ settings-board-i18n.test.mjs: all assertions PASS');
