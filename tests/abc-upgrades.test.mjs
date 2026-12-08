#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const serverSrc = fs.readFileSync('server.js', 'utf8');
const appSrc = fs.readFileSync('public/app.js', 'utf8');
const dictSrc = fs.readFileSync('public/vi-i18n-dict.js', 'utf8');
const i18nSrc = fs.readFileSync('public/vi-i18n.js', 'utf8');
const ssIndex = await import('../ai/story-state/index.mjs');
const ssDisclosure = await import('../ai/story-state/disclosure.mjs');
const authorStyle = await import('../ai/style/author-profile.mjs');
const editScan = await import('../ai/editing/scan.mjs');

// A. Check isCharacterFutureAtChapter extracted cleanly from server.js
const futMatch = serverSrc.match(/function isCharacterFutureAtChapter\([\s\S]*?\n\}/);
assert.ok(futMatch, 'Missing isCharacterFutureAtChapter in server.js');
const ctx = {};
vm.runInNewContext(futMatch[0], ctx);
assert.equal(ctx.isCharacterFutureAtChapter({ status: 'CHƯA TRỌNG SINH trong Ch.1–19', tags: 'Ch.20+' }, 11), true);
assert.equal(ctx.isCharacterFutureAtChapter({ status: 'Sinh KL-30; lãnh đạo Quốc Tử Giám', tags: 'Phả hệ F2,Kỷ 3' }, 11), true);
assert.equal(ctx.isCharacterFutureAtChapter({ status: 'Sinh năm KL-5 (chưa sinh ở Ch.1–10; cột trụ kỹ trị Kỷ 1–3).', tags: 'Phả hệ F1,Kỷ 2' }, 60), true);
assert.equal(ctx.isCharacterFutureAtChapter({ status: 'Sinh năm KL-5 (chưa sinh ở Ch.1–10; cột trụ kỹ trị Kỷ 1–3).', tags: 'Phả hệ F1,Kỷ 2' }, 75), false);
assert.equal(ctx.isCharacterFutureAtChapter({ identity: 'Tổng tư lệnh EMP-01 (Kỷ 4)', tags: 'EMP-01,Kỷ 4', status: 'Hoạt động đỉnh cao ở Kỷ 4' }, 60), true);
assert.equal(ctx.isCharacterFutureAtChapter({ identity: 'Tổng tư lệnh EMP-01 (Kỷ 4)', tags: 'EMP-01,Kỷ 4', status: 'Hoạt động đỉnh cao ở Kỷ 4' }, 860), false);
assert.equal(ctx.isCharacterFutureAtChapter({ identity: 'Vua Đô Thành đời thứ 5', tags: 'Đời 5,Kỷ 6', status: 'Trị vì KL-143..178' }, 60), true);
assert.equal(ctx.isCharacterFutureAtChapter({ status: 'KL-1 (Ch.10): 16 tuổi', tags: 'Bản địa,KL-16t' }, 11), false);
assert.equal(ctx.isCharacterFutureAtChapter({ status: 'CHƯA TRỌNG SINH trong Ch.1–19', tags: 'Ch.20+' }, 20), false);

// Check splitCommaTerms preserves multi-word Vietnamese aliases/keywords instead of splitting by spaces
const splitMatch = serverSrc.match(/function splitCommaTerms\([\s\S]*?\n\}/);
assert.ok(splitMatch, 'Missing splitCommaTerms in server.js');
vm.runInNewContext(splitMatch[0], ctx);
assert.deepEqual(Array.from(ctx.splitCommaTerms('Thẩm Hải Thương,F2 Nữ')), ['Thẩm Hải Thương', 'F2 Nữ']);
assert.deepEqual(Array.from(ctx.splitCommaTerms('Tổng Tư Lệnh Lục Phá Quân')), ['Tổng Tư Lệnh Lục Phá Quân']);

// Check keywordMatchesCorpus prevents substring false-positives for short tags like "f1", "o1"
const kwMatch = serverSrc.match(/function keywordMatchesCorpus\([\s\S]*?\n\}/);
assert.ok(kwMatch, 'Missing keywordMatchesCorpus in server.js');
vm.runInNewContext(kwMatch[0], ctx);
assert.equal(ctx.keywordMatchesCorpus('f1', 'khu vuc f10 va of1'), false);
assert.equal(ctx.keywordMatchesCorpus('f1', 'the he f1 tham nghien'), true);
assert.equal(ctx.keywordMatchesCorpus('cối xay đá', 'dong coi xay da khong sat'), false);
assert.equal(ctx.keywordMatchesCorpus('cối xay đá', 'đục cối xay đá không sắt'), true);

// B. Check modal i18n & zero leftover Chinese prompt UI in openGenRequester / genQuickCharacters
assert.equal(appSrc.includes('你想生成什么？'), false, 'openGenRequester must be Vietnamese');
assert.equal(appSrc.includes('AI 生成角色'), false, 'genQuickCharacters title must be Vietnamese');
assert.equal(appSrc.includes('✨ 开始生成'), false, 'generate button must be Vietnamese');

const viCtx = { localStorage: { getItem: () => 'vi' }, alert: () => {}, confirm: () => true, prompt: () => '', console };
viCtx.window = viCtx;
viCtx.globalThis = viCtx;
vm.runInNewContext(dictSrc, viCtx);
vm.runInNewContext(i18nSrc, viCtx);
assert.equal(viCtx.NovelViI18n.translateString('AI 生成角色'), 'Sinh nhân vật bằng AI');
assert.equal(viCtx.NovelViI18n.translateString('篇幅超上限：本章 5279 字（应用内口径：剥标签 + 去空白），上限 2500 字（风格区间）。'), 'Vượt trần độ dài: chương này 5279 chữ, giới hạn tối đa 2500 chữ.');

// C. Check priorityCharacterIds ordering in storyStateLayerOf
const fakeComp = {
  cursor: { chapter_index: 10, scene_index: null, chapter_id: 211 },
  facts: [],
  timeline: [],
  timelineView: { visible: [], leaks: [], inversions: [] },
  knowledge: [
    { character_id: 99, character_name: 'Vai Xa Xôi', fact_key: 'f1', state: 'known', learned_chapter_index: 1 },
    { character_id: 42, character_name: 'Lục Thạch', fact_key: 'f2', state: 'known', learned_chapter_index: 5 },
  ],
  entities: [],
  foreshadows: [],
  derived: { open: [], resolved: [], dropped: [], byState: { open: 0, resolved: 0, dropped: 0 } },
  projection: { canon: [], planned: [], future: [], conflicts: [] },
  aliasIndex: { conflicts: [] },
  contract: null,
};
const built = ssIndex.storyStateLayerOf(fakeComp, { priorityCharacterIds: [42] });
assert.ok(built.text.indexOf('Lục Thạch') < built.text.indexOf('Vai Xa Xôi'), 'scene character knowledge must appear first');

// D. Check isFutureLedgerEvent filters future macro/chapter events from early chapters
const evFutMatch = serverSrc.match(/function isFutureLedgerEvent\([\s\S]*?\n\}/);
assert.ok(evFutMatch, 'Missing isFutureLedgerEvent in server.js');
vm.runInNewContext(evFutMatch[0], ctx);
const posMap = new Map([[201, 0], [211, 10], [235, 34], [251, 50]]);
assert.equal(ctx.isFutureLedgerEvent({ chapter_id: 201, summary: 'Thẩm An dựng vò lọc' }, 11, posMap), false);
assert.equal(ctx.isFutureLedgerEvent({ chapter_id: 251, summary: '[SẮP TỚI Ch.51–75] Mạc Cẩn đánh Ải Hắc Thạch' }, 11, posMap), true);
assert.equal(ctx.isFutureLedgerEvent({ chapter_id: null, summary: '[ĐÍCH TRUYỆN Ch.2000 | KL-200] Vụ nổ thị uy' }, 11, posMap), true);
assert.equal(ctx.isFutureLedgerEvent({ chapter_id: null, summary: '[KỶ 2 Ch.261 | KL-23] Khế Ước Bảo Quốc' }, 60, posMap), true);
assert.equal(ctx.isFutureLedgerEvent({ chapter_id: null, summary: '[SỰ KIỆN VĨ MÔ K4–K5] 4 Siêu Đế Quốc' }, 60, posMap), true);

// E. Check Vietnamese style analysis + redline exceptions + word-boundary scan
const viProf = authorStyle.analyzeStyle([{
  id: 1,
  text: 'Chàng cúi xuống kiểm tra lò vôi 2.250 cân đá trắng.\n\n"Khóa van nước ngay!" Nàng quát, tựa như cơn gió lạnh cắt ngang sân.\n\nTrong nhà gạch, không khí căng thẳng đến nghẹt thở.'
}]);
assert.ok(viProf.metrics.sentence_length.value.count >= 4, 'Vietnamese period sentence splitting failed');
assert.equal(viProf.metrics.dialogue_rate.value.dialogue_paragraphs, 1, 'Straight-quote dialogue detection failed');
assert.equal(viProf.metrics.narration_person.value.third, 1, 'Vietnamese third-person paragraph detection failed');
assert.ok(viProf.metrics.rhetoric_per_1000.value.metaphor > 0, 'Vietnamese simile detection failed');
assert.ok(viProf.metrics.emotion_per_1000.value > 0, 'Vietnamese emotion detection failed');
assert.equal(viProf.metrics.suspense_tail.value.unterminated, false, 'Vietnamese period should terminate sentence');

const mergedVi = authorStyle.mergeIntents([
  { id: 1, tier: 'long_term', text: 'Giọng nghiêm túc thực tế, không hệ thống', hard: true },
  { id: 2, tier: 'chapter', text: 'Chuyển sang bỏ qua cảnh sinh hoạt', hard: false },
]);
assert.equal(mergedVi.conflicts.length, 1, 'Vietnamese negation conflict must trigger');

const preExMatch = serverSrc.match(/function parseRedlineExceptions\([\s\S]*?\n\}/);
const scanMatch = serverSrc.match(/function scanAgainstRedlines\([\s\S]*?\n\}/);
assert.ok(preExMatch && scanMatch, 'Missing parseRedlineExceptions or scanAgainstRedlines');
const redCtx = { RegExp, Array, String, Number, Math, Set, Map, JSON };
vm.runInNewContext(preExMatch[0] + '\n' + scanMatch[0], redCtx);
assert.deepEqual(Array.from(redCtx.parseRedlineExceptions({ exceptions: 'không có linh khí,mất linh khí' })), ['không có linh khí', 'mất linh khí']);
const scanRes = redCtx.scanAgainstRedlines([
  { kind: 'word', pattern: 'hệ thống', enabled: 1, exceptions: ['hệ thống thủy lợi'] },
  { kind: 'phrase', pattern: 'đan điền', enabled: 1, exceptions: [] },
], 'Hệ thống thủy lợi hoạt động tốt. "Vào đan điền!" rồi Hệ thống bỗng báo lỗi.', { skip_dialogue: true });
assert.equal(scanRes.length, 1, 'Skip dialogue should exclude quoted phrase and keep non-exempt hit');
assert.equal(scanRes[0].pattern, 'hệ thống');
assert.equal(scanRes[0].count, 1, 'Exempt phrase "Hệ thống thủy lợi" must not be counted');

// F. Check deriveDisclosure resolves canonical fact_key into actionable_ids without leaking AUTHOR_KNOWLEDGE
const discView = ssDisclosure.deriveDisclosure({
  facts: [
    { id: 1, chapter_id: 10, subject: 'Phủ Công Chúa', predicate: 'tách_muối', value: 'NaCl + MgCl2', scope: 'CANON_KNOWLEDGE', state: 'known', status: 'established', effective_from: 0 },
    { id: 2, chapter_id: 10, subject: 'Vân Dao', predicate: 'bí_mật', value: 'Tu luyện giả mất linh lực', scope: 'AUTHOR_KNOWLEDGE', state: 'known', status: 'established', effective_from: 0 },
  ],
  knowledge: [
    { id: 5, character_id: 33, fact_id: null, fact_key: 'phủ công chúa::tách_muối', state: 'known', learned_chapter_index: 0 },
    { id: 6, character_id: 33, fact_id: null, fact_key: 'vân dao::bí_mật', state: 'known', learned_chapter_index: 0 },
  ],
  chapters: [{ id: 10, index: 0, written: true }],
  characters: [{ id: 33, name: 'Thẩm An', is_future: false }, { id: 35, name: 'Vân Dao', is_future: true }],
  cursor: { chapter_index: 0, chapter_id: 10 },
});
const thamAnView = discView.characters.find((c) => c.character_id === 33);
const vanDaoView = discView.characters.find((c) => c.character_id === 35);
assert.deepEqual(thamAnView.actionable_ids, [1], 'fact_key match must populate actionable_ids for CANON_KNOWLEDGE and block AUTHOR_KNOWLEDGE');
assert.equal(vanDaoView.is_future, true, 'deriveDisclosure must preserve is_future flag');

// G. Check scanEditing Vietnamese tells + realistic Latin dialogue/paragraph thresholds
const viScanRes = editScan.scanEditing(
  '"Tôi sẽ kiểm tra lại toàn bộ sổ sách trước khi mùa mưa tới nên mọi người hãy chuẩn bị sẵn gạch nung."',
  { abilities: ['dialogue-editor', 'webnovel-pacing', 'fiction-humanizer'], genre: 'history' }
);
assert.equal(viScanRes.findings.some((f) => f.rule_id === 'deterministic:dialogue-info-dump'), false, 'Normal 100-char Vietnamese dialogue must not trigger info-dump false positive');

const viTellScan = editScan.scanEditing(
  'Khẽ nhếch môi, chàng bất giác bước tới.\n\nỞ cái tuổi này, đổi lại là ai cũng sẽ lúng túng thôi.',
  { abilities: ['fiction-humanizer', 'narrative-distance'], genre: 'history' }
);
assert.ok(viTellScan.findings.some((f) => f.rule_id === 'deterministic:ai-tell'), 'Vietnamese AI-tell scanner must trigger');
assert.ok(viTellScan.findings.some((f) => f.rule_id === 'deterministic:narrator-distance'), 'Vietnamese narrator-intrusion scanner must trigger');

// H. Check selectSceneCharacters does not let work.description or "Cấm <Name>" bypass future character lock
assert.ok(serverSrc.includes('chapterBodyCorpus:'), 'buildNovelContext must pass chapterBodyCorpus to selectSceneCharacters');
assert.ok(serverSrc.includes('const futureBypassCorpus ='), 'selectSceneCharacters must evaluate futureBypassCorpus separately from work.description');

console.log('✓ abc-upgrades.test.mjs: all assertions PASS');
