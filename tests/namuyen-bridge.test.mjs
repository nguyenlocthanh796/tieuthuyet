import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'namuyen-bridge-test-'));
const dbDir = path.join(tmpDir, 'db');
const repoCopy = path.join(tmpDir, 'tieuthuyet');
fs.mkdirSync(dbDir, { recursive: true });
fs.cpSync('d:\\tieuthuyet', repoCopy, { recursive: true });

process.env.NOVELSTUDIO_DATA_DIR = dbDir;

const { db } = await import('../db.js');
const { plainLen, parseChapterLengthRange, runContinuityChecks } = await import('../ai/continuity-guard.mjs');
const { checkNamUyenRules } = await import('../ai/namuyen-guard.mjs');
const { importNamUyen, exportNamUyen, syncNamUyen, pushNamUyenWorld, lintNamUyen } = await import('../namuyen-bridge.mjs');

// 1. Word counting parity (CJK unchanged vs Vietnamese word count)
assert.equal(plainLen('他 写 了\n三 行'), 5);
assert.equal(plainLen('Sương đầu xuân đặc quánh trên khe suối Thanh Khê.'), 10);
assert.deepEqual(parseChapterLengthRange('Độ dài 2.000–2.500 chữ/chương (mặc định 2250).'), { min: 2000, max: 2500, default: 2250 });

// 2. Real chapters ch001..ch010 must pass with zero warnings; violation injection must trigger
const imp = importNamUyen({ srcDir: repoCopy, force: true });
assert.equal(imp.ok, true);
assert.equal(imp.counts.chapters_total, 100);
assert.equal(imp.counts.chapters_written, 10);

const lintRes = lintNamUyen();
assert.equal(lintRes.ok, true, JSON.stringify(lintRes));
assert.equal(lintRes.checked_chapters, 10);
assert.equal(lintRes.warning_total, 0);

const badHits = checkNamUyenRules({
  chapter: { id: 99, position: 2 }, // Ch. 3
  text: 'Thẩm An lấy muối trắng từ túi và viết mật thư lên giấy tre cho Vân Dao bằng sắt rèn.',
});
assert.deepEqual(
  badHits.map((h) => h.category),
  ['namuyen_salt_lock', 'namuyen_iron_lock', 'namuyen_paper_lock', 'namuyen_vandaolock'],
);

// 3. Round-trip export must leave all 10 unchanged files untouched, and DB edits must export new chapter cleanly
const expClean = exportNamUyen({ dstDir: repoCopy, dryRun: true });
assert.equal(expClean.exported, 0);
assert.equal(expClean.unchanged, 10);

const ch11 = db.prepare('SELECT id FROM chapters WHERE work_id = ? AND position = 10').get(imp.work_id);
assert.ok(ch11);
db.prepare('UPDATE chapters SET content = ?, updated_at = ? WHERE id = ?')
  .run('<p>Sáng tháng Tư KL-1, Lục Thạch dựng trục gỗ thử nghiệm cối xay đá đầu tiên.</p>', '2099-01-01T00:00:00.000Z', ch11.id);

const synced = syncNamUyen({ rootDir: repoCopy });
assert.equal(synced.db_to_file, 1);
const ch11Path = path.join(repoCopy, 'chapters', 'Q1-A1_ch001_020', 'ch011.md');
assert.equal(fs.existsSync(ch11Path), true);
assert.match(fs.readFileSync(ch11Path, 'utf8'), /# Chương 11 — Chiếc Cối Xay Đá Đục Thô Và Thợ Trẻ Lục Thạch/);

const pushed = pushNamUyenWorld({ srcDir: repoCopy });
assert.equal(pushed.ok, true);
assert.equal(pushed.world_entries_total, 16);
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM world_entries WHERE work_id = ?').get(imp.work_id).n, 16);
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM characters WHERE work_id = ?').get(imp.work_id).n, 18);
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM story_facts WHERE work_id = ?').get(imp.work_id).n, 11);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chapters WHERE work_id = ? AND LENGTH(TRIM(COALESCE(blueprint_json,''))) > 10").get(imp.work_id).n, 10);
assert.match(db.prepare('SELECT content FROM chapters WHERE id = ?').get(ch11.id).content, /cối xay đá đầu tiên/);

// Ensure integration with continuity-guard does not fail non-NamUyen work
const otherWork = runContinuityChecks({
  work: { title: '普通中文作品' },
  chapter: { id: 1, position: 0 },
  text: '这里出现了系统提示但没有 muối trắng。'.repeat(2),
});
assert.equal(otherWork.findings.some((f) => f.category.startsWith('namuyen_')), false);

db.close();
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('NAMUYEN_BRIDGE_TEST_PASS');
