#!/usr/bin/env node
/**
 * namuyen-bridge.mjs — Bộ chuyển đổi 2 chiều giữa SSOT Nam Uyên (d:\tieuthuyet) và SQLite Novel Studio.
 * Sử dụng:
 *   node namuyen-bridge.mjs import [--src d:\tieuthuyet] [--force] [--dry-run]
 *   node namuyen-bridge.mjs export [--dst d:\tieuthuyet] [--from 1] [--to 2000] [--dry-run]
 *   node namuyen-bridge.mjs sync   [--root d:\tieuthuyet] [--dry-run]
 *   node namuyen-bridge.mjs lint   [--root d:\tieuthuyet]
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { db, withTransaction } from './db.js';
import { htmlToPlain } from './text-utils.js';
import { computeContinuityGuard } from './ai/continuity-guard-source.mjs';
import { checkNamUyenRules } from './ai/namuyen-guard.mjs';

export const DEFAULT_SOURCE_ROOT = 'd:\\tieuthuyet';
export const NAMUYEN_WORK_TITLE = 'Vương Quốc Nam Uyên — 200 Năm Công Nghiệp Hóa';

// ---------- Helpers chuyển đổi Markdown <-> HTML ----------

export function textToHtml(text) {
  return String(text || '')
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>')}</p>`)
    .join('');
}

export function htmlToChapterMarkdown(title, html) {
  const spaced = String(html || '')
    .replace(/<\/(?:p|div|h[1-6]|blockquote)>\s*<(?:p|div|h[1-6]|blockquote)(?:\s[^>]*)?>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n');
  const cleanBody = htmlToPlain(spaced).replace(/\n{3,}/g, '\n\n').trim();
  const heading = title.startsWith('#') ? title : `# ${title}`;
  return cleanBody ? `${heading}\n\n${cleanBody}\n` : `${heading}\n`;
}

function readUtf8(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function readJson(filePath) {
  return JSON.parse(readUtf8(filePath));
}

function readCsvRows(filePath) {
  const lines = readUtf8(filePath).split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const parseLine = (line) => {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (c === '"') {
        if (q && line[i + 1] === '"') { cur += '"'; i += 1; }
        else q = !q;
      } else if (c === ',' && !q) {
        out.push(cur); cur = '';
      } else {
        cur += c;
      }
    }
    out.push(cur);
    return out;
  };
  const headers = parseLine(lines[0]);
  return lines.slice(1).map((l) => {
    const vals = parseLine(l);
    const obj = {};
    headers.forEach((h, i) => { obj[h.trim()] = (vals[i] ?? '').trim(); });
    return obj;
  });
}

// ---------- Parsers đọc từ d:\tieuthuyet ----------

export function parseArcsMaster(rootDir) {
  const raw = readUtf8(path.join(rootDir, '11_arcs_master_2000.md'));
  const arcs = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\|\s*`(Q\d+-A\d+)`\s*\|\s*(\d+)\s*\|\s*([^|]+)\|\s*`?(\d+)[–-](\d+)`?/);
    if (!m) continue;
    arcs.push({
      id: m[1],
      volumeNum: Number(m[2]),
      name: m[3].trim(),
      startCh: Number(m[4]),
      endCh: Number(m[5]),
    });
  }
  return arcs;
}

export function arcFolderForChapter(arcs, chNum) {
  const a = arcs.find((x) => chNum >= x.startCh && chNum <= x.endCh);
  if (!a) return 'Q_MISC';
  return `${a.id}_ch${String(a.startCh).padStart(3, '0')}_${String(a.endCh).padStart(3, '0')}`;
}

export function parseChapterOutlines(rootDir) {
  const files = ['12_chapters_001_050.md', '13_chapters_051_100.md'];
  const map = new Map();
  for (const rel of files) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    const lines = readUtf8(full).split(/\r?\n/);
    let cur = null;
    for (const line of lines) {
      const hm = line.match(/^####\s+Chương\s+(\d+)\s+[—-]\s+\*?(.+?)\*?\s*$/);
      if (hm) {
        if (cur) map.set(cur.num, cur);
        cur = {
          num: Number(hm[1]),
          title: `Chương ${hm[1]} — ${hm[2].replace(/\*+/g, '').trim()}`,
          rhythm: '',
          timeLoc: '',
          characters: '',
          summaryParts: [],
          notes: [],
        };
        continue;
      }
      if (!cur) continue;
      const bm = line.match(/^- \*\*([^*]+)\*\*:\s*(.+)$/);
      if (!bm) continue;
      const k = bm[1].trim();
      const v = bm[2].trim();
      if (/Nhịp/.test(k)) {
        const rm = v.match(/\[(Đời Thường–CN|Chính Trị|Quân Sự–Đối Ngoại)\]/);
        if (rm) cur.rhythm = rm[1];
        cur.timeLoc = v;
        cur.summaryParts.push(v);
      } else if (/Nhân vật/.test(k)) {
        cur.characters = v;
        cur.summaryParts.push(`Nhân vật: ${v}`);
      } else if (/Mục tiêu/.test(k)) {
        cur.summaryParts.push(v);
      } else {
        cur.notes.push(`${k}: ${v}`);
      }
    }
    if (cur) map.set(cur.num, cur);
  }
  return map;
}

export function scanChapterFiles(rootDir) {
  const chRoot = path.join(rootDir, 'chapters');
  const found = new Map();
  if (!fs.existsSync(chRoot)) return found;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else {
        const m = ent.name.match(/^ch(\d{3,4})\.md$/i);
        if (!m) continue;
        const num = Number(m[1]);
        const raw = readUtf8(full);
        const h1 = raw.match(/^#\s+(.+?)\r?\n/);
        const title = h1 ? h1[1].trim() : `Chương ${num}`;
        const body = raw.replace(/^#\s+.+?\r?\n+/, '').trim();
        const stat = fs.statSync(full);
        found.set(num, { num, filePath: full, title, body, mtimeMs: stat.mtimeMs });
      }
    }
  };
  walk(chRoot);
  return found;
}

function pickPlotlineForChapter(outline) {
  const r = outline?.rhythm || '';
  const txt = (outline?.summaryParts || []).join(' ');
  if (/Mạc Cẩn|Ải Hắc Thạch|Quân Sự|Đô Sát|AS-02|EMP-/i.test(txt) || r === 'Quân Sự–Đối Ngoại') {
    return 'Tuyến Quân Sự & Đối Ngoại 4 Siêu Cực';
  }
  if (/Tô Mẫn|Thiệu Kính|Trình Bưu|Thiệu Càn|Kiều Vô Danh|Chiếu|Diêm Thiết/i.test(txt) || r === 'Chính Trị') {
    return 'Tuyến Chính Trị Hai Tầng & Ngũ Giác Quyền Lực';
  }
  return 'Chủ tuyến: Công Nghiệp Hóa Nam Khê Thành (200 Năm)';
}

function volumeIndexForChapter(num) {
  if (num <= 260) return 0;
  if (num <= 540) return 1;
  if (num <= 850) return 2;
  if (num <= 1180) return 3;
  if (num <= 1480) return 4;
  if (num <= 1750) return 5;
  return 6;
}

function buildNamUyenSeedPayload(rootDir) {
  const wdb = path.join(rootDir, 'world_database');
  const ssot = readJson(path.join(wdb, 'canon_ssot.json'));
  const arcs = parseArcsMaster(rootDir);
  const outlines = parseChapterOutlines(rootDir);
  const chFiles = scanChapterFiles(rootDir);
  const coords = readCsvRows(path.join(wdb, 'maps', 'A08_KEY_COORDINATES.csv'));
  const rivers = readCsvRows(path.join(wdb, 'maps', 'A09_RIVER_NETWORK.csv'));
  const b07 = readCsvRows(path.join(wdb, 'data', 'B07_POPULATION_MILESTONES.csv'));
  const b08 = readCsvRows(path.join(wdb, 'data', 'B08_LAND_FOOD_BALANCE.csv'));
  const b10 = readCsvRows(path.join(wdb, 'data', 'B10_ECONOMIC_STRUCTURE.csv'));
  const b12 = readCsvRows(path.join(wdb, 'data', 'B12_AUTHORITY_MATRIX.csv'));
  const b13 = readCsvRows(path.join(wdb, 'data', 'B13_WATER_DEMAND.csv'));
  const liveTracker = readUtf8(path.join(wdb, '15_live_tracker.md'));

  const volumes = [
    { title: 'Quyển 1 — Kỷ 1: Đồng Thau Thô & Nam Khê Thành (Ch. 1–260 | KL-1..22)', summary: 'Thanh Khê Ấp tới Nam Khê Thành (100 thực ấp), thắng Hắc Thạch, MC 18->40, FL 17->39.' },
    { title: 'Quyển 2 — Kỷ 2: Sắt Thép Lò Cao & Cánh Buồm Gió Mùa (Ch. 261–540 | KL-23..48)', summary: 'Cải tổ Hiến Chế Hai Tầng, tàu 3 cột, Quốc Tử Giám Quốc Tế.' },
    { title: 'Quyển 3 — Kỷ 3: Thuốc Súng Đen & Tiền Giấy (Ch. 541–850 | KL-49..76)', summary: 'Ngân Hàng Hoàng Gia, đại bác nòng thép, viễn dương tới Tây Á & Địa Trung Hải.' },
    { title: 'Quyển 4 — Kỷ 4: Hơi Nước & Viện Tuyệt Mật Pha 1 (Ch. 851–1180 | KL-77..106)', summary: 'Đường sắt, máy tiện chính xác, 4 Siêu Cực định hình (A-017), MC cạn vốn ~KL-90.' },
    { title: 'Quyển 5 — Kỷ 5: Hóa Học, Vắc-Xin & Hợp Nhất 4 Cực (Ch. 1181–1480 | KL-107..136)', summary: 'Phân bón amoniac, cao su, kháng sinh, hoàn tất dần 4 Siêu Đế Quốc (A-017).' },
    { title: 'Quyển 6 — Kỷ 6: Điện Khí & Đại Chiến Công Nghiệp (Ch. 1481–1750 | KL-137..166)', summary: 'Điện báo, vô tuyến, Địa Cung Bắc Lĩnh Pha 2, mở tuyến Bắc/Nam Cực.' },
    { title: 'Quyển 7 — Kỷ 7: Hạt Nhân Độc Quyền & Hội Đồng 5 Cực (Ch. 1751–2000 | KL-167..200)', summary: 'Cuộc Vây Hãm Trước Giờ G, thử hạt nhân độc quyền, khóa Ch.2000 tại KL-200.' },
  ];

  const plotlines = [
    { title: 'Chủ tuyến: Công Nghiệp Hóa Nam Khê Thành (200 Năm)', kind: 'main', summary: 'Xây dựng từ Thanh Khê Ấp (0g sắt) lên Hạt Nhân Độc Quyền trên ~150.340 km² trong đúng 200 năm (40% Đời Thường–CN).' },
    { title: 'Tuyến Chính Trị Hai Tầng & Ngũ Giác Quyền Lực', kind: 'main', summary: 'Quận Thành Nam Khê khống chế Đô Thành Khởi Nguyên sau rèm; Khế Ước KL-23, Phiên Vương, Tham Quan Lằn Ranh Đỏ (35% Chính Trị).' },
    { title: 'Tuyến Quân Sự & Đối Ngoại 4 Siêu Cực', kind: 'side', summary: 'Chiến dịch Ải Hắc Thạch, Tech Diffusion, 5 Trạm Cảng Yết Hầu PORT-01..05, 4 Siêu Đế Quốc EMP-01..04 và Hội Đồng 5 Cực (25% QS–ĐN).' },
    { title: 'Tuyến Thiên Tài Bản Địa & Thế Lực Ngầm', kind: 'side', summary: 'Lục Thạch, Quốc Tử Giám, Viện Tuyệt Mật kết hợp mạng lưới ngầm Kiều Vô Danh & Đô Sát Mật Ty.' },
  ];

  const categories = [
    { name: 'Địa lý & Tọa độ (A08/A09)', color: '#0ea5e9' },
    { name: 'Công nghệ 7 Kỷ (TECH)', color: '#10b981' },
    { name: 'Pháp điển & Tổ chức', color: '#f59e0b' },
    { name: 'Đơn vị, Kinh tế & Đế Quốc', color: '#8b5cf6' },
  ];

  const terms = [];
  for (const c of coords) {
    terms.push({
      category: 'Địa lý & Tọa độ (A08/A09)',
      title: `${c.id}: ${c.name}`,
      content: `Tọa độ (${c.x_km}, ${c.y_km}) km [hệ NY-KM-LOCAL] | Vùng: ${c.zone_or_border} | Loại: ${c.type} | Độ tin cậy: ${c.confidence} | Ghi chú: ${c.note}`,
      tags: `map,${c.id},${c.zone_or_border}`,
    });
  }
  for (const r of rivers) {
    terms.push({
      category: 'Địa lý & Tọa độ (A08/A09)',
      title: `Thủy hệ ${r.id}: ${r.name}`,
      content: `Nhánh: ${r.kind} | Cửa vào: ${r.inflow_node} -> Cửa ra: ${r.outflow_node} | Dài thiết kế: ${r.length_km_design} km | Vai trò: ${r.role}`,
      tags: `river,${r.id}`,
    });
  }
  for (const z of ssot.canon_locked_geography.zones) {
    terms.push({
      category: 'Địa lý & Tọa độ (A08/A09)',
      title: `${z.id}: ${z.name}`,
      content: `Địa hình: ${z.terrain} | Vai trò: ${z.role}`,
      tags: `zone,${z.id}`,
    });
  }
  for (const t of ssot.tech_dag) {
    terms.push({
      category: 'Công nghệ 7 Kỷ (TECH)',
      title: `${t.id} (Kỷ ${t.era} | ${t.ch_unlock}): ${t.name}`,
      content: `Điều kiện tiên quyết: ${t.prereqs.length ? t.prereqs.join(', ') : 'Không'} | Tầng bảo mật: Tầng ${t.tier}`,
      tags: `tech,era${t.era},tier${t.tier}`,
    });
  }
  terms.push(
    { category: 'Pháp điển & Tổ chức', title: 'Khế Ước Bảo Quốc KL-23 (B-011)', content: 'Hiến chế 8 điều khoản giữ 2 tầng Đô Thành – Nam Khê; trần tình trạng khẩn cấp 90 ngày + hậu kiểm Ngự Sử Đài; Đô Sát Mật Ty không tự kết án dân thường.', tags: 'law,KL-23,charter' },
    { category: 'Pháp điển & Tổ chức', title: 'Diêm Thiết Quan Doanh Sơ Khai', content: 'Nhà nước siết chặt muối ăn và sắt; trước Ch.8 người nghèo không có muối tinh (CON-09); trước Ch.86 dân dụng 0 gram sắt mới.', tags: 'law,CON-09,iron,salt' },
    { category: 'Pháp điển & Tổ chức', title: 'Viện Tuyệt Mật (Địa Cung Bắc Lĩnh)', content: 'Cơ quan nghiên cứu tối mật Tầng 3–4 (Tàng 10 đầu đạn hạt nhân Kỷ 7) do Vân Dao trực tiếp chỉ huy từ Kỷ 2–7.', tags: 'org,secret,Vân Dao' },
    { category: 'Pháp điển & Tổ chức', title: 'Đô Sát Mật Ty', content: 'Cơ quan giám sát hành chính – tình báo thuộc Bộ Máy Nam Khê; không được tự tiện kết án dân thường (khóa bởi KL-23).', tags: 'org,intelligence,law' },
    { category: 'Pháp điển & Tổ chức', title: 'Quốc Tử Giám & Viện Sĩ Hàn Môn', content: 'Hệ thống đào tạo Tân Văn, kỹ sư–thợ lành nghề mở rộng cho con em hàn môn (bắt đầu từ thế hệ Lục Thạch).', tags: 'org,education,Lục Thạch' },
    { category: 'Đơn vị, Kinh tế & Đế Quốc', title: 'Đơn vị chuẩn & Tiền tệ Nam Uyên', content: '1 Xích Chuẩn = 1 m; 1 Cân Chuẩn = 1 kg; 1 Mẫu Chuẩn = 1 ha; 1 Lượng Vàng = 10 Lượng Bạc = 1.000 Đồng = 10.000 Văn (1 Lượng = 37,5 g).', tags: 'unit,currency' },
    { category: 'Đơn vị, Kinh tế & Đế Quốc', title: 'Ngân Hàng Hoàng Gia (Kỷ 3+)', content: 'Cơ quan phát hành tiền giấy bảo chứng vàng/bạc – lúa – thép từ Kỷ 3 (Ch. 541+) nhằm khóa lạm phát và kiểm soát tín dụng Triều Đình.', tags: 'economy,bank,era3' },
  );
  for (const e of ssot.global_map.superpowers) {
    terms.push({
      category: 'Đơn vị, Kinh tế & Đế Quốc',
      title: `${e.id}: ${e.name}`,
      content: `Thành phần vùng: ${e.constituents.join(', ')} | Định hình rõ: Kỷ ${e.forming_era}, hoàn tất dần: Kỷ ${e.consolidation_era} (A-017).`,
      tags: `empire,${e.id}`,
    });
  }

  const readyPackPath = path.join(rootDir, '14_chapter1_ready_pack_and_style.md');
  const readyPackHead = fs.existsSync(readyPackPath)
    ? readUtf8(readyPackPath).split('## PHẦN III:')[0].trim()
    : '';
  const arcsTable = arcs.map((a) => `- ${a.id} (Q.${a.volumeNum} | Ch.${a.startCh}–${a.endCh}): ${a.name}`).join('\n');

  const corePinnedSummary = [
    'QUY TẮC KHÓA CỨNG (BẮT BUỘC MỌI CHƯƠNG):',
    '1) Thế giới: ~150.340 km² (15M ha cố định, KHÔNG mở rộng lãnh thổ), 5 Phân Khu, 7 Kỷ / 200 năm (KL-1..200 = 2.000 chương), lịch 365 ngày.',
    '2) Nhân vật & Ranh giới: Thẩm An (KL-1: 18t, thọ 220t) luôn tính >=2 bước, cấm dùng danh pháp IUPAC/tiếng Anh khi thoại dân thường. Vân Dao CHƯA TRỌNG SINH trước đêm Ch.20 (cấm xuất hiện trước Ch.20); sau Ch.20 luôn khóa bước 3, cấm dùng từ tu tiên (linh khí, đan điền, nguyên anh).',
    '3) Khóa công nghệ & vật liệu: CON-09 (không muối tinh dân thường trước Ch.8); 0 gram sắt mới Ch.1–85 (chỉ gỗ/tre/đá/đồng thau phế); chỉ giấy tre từ Ch.35+ (trước Ch.35 dùng khay cát, bảng đá, thẻ tre; giấy gai 2,5–3 Đồng/tờ cho sổ/mật thư); cấm cây Tân Thế Giới (ngô, khoai tây, khoai lang, ớt, cà chua, cao su) trước Ch.1181.',
    '4) Đơn vị & Tiền: 1 Xích Chuẩn=1m, 1 Cân Chuẩn=1kg, 1 Mẫu Chuẩn=1ha; 1 Lượng Vàng = 10 Lượng Bạc = 1.000 Đồng = 10.000 Văn; Thanh Khê Ấp ~15km² (3.032 dân).',
    '5) Văn phong: 2.000–2.500 từ/chương, chia 3–4 cảnh mâu thuẫn vật chất cụ thể; tỷ trọng 40% Đời Thường–CN / 35% Chính Trị / 25% QS–ĐN; nghiêm túc, sắc lạnh.',
    '6) Trạng thái ngay sau Ch.10 (Cuối Tháng 3 KL-1): Công Chúa gốc (17t) còn sống ~9 tháng; Trình Bưu vừa mất ấn quản ấp giao Trương Đức giám sát; đã mở TECH-101..104 (lọc cát-than, nhà gạch 0g sắt, tách NaCl+MgCl2, đường mía trục gỗ); quỹ phủ còn ~285 Lượng Bạc + kho thóc đủ nuôi 31 người.',
  ].join('\n');

  const worldEntries = [
    {
      title: '00 — Bảng Khóa Cứng Hàng Ngày & Trạng Thái Sau Ch.10',
      keywords: 'Thẩm An,Vân Dao,CON-09,0g sắt,giấy tre,rào chắn,2 bước,3 bước,2000 chương,KL-1,Thanh Khê',
      is_pinned: 1, priority: 100,
      content: corePinnedSummary,
    },
    {
      title: '00b — Quy Chuẩn Viết Cảnh & Bản Đồ Vi Mô Thanh Khê Ấp',
      keywords: 'ngôi kể,cảnh,Thanh Khê Ấp,khe suối,giếng chung,đầm lầy,vò lọc,khay cát,bảng đá,bể lọc',
      is_pinned: 0, priority: 99,
      content: readyPackHead || readUtf8(path.join(wdb, '20_writing_rules.md')),
    },
    {
      title: '15 — Trạng Thái Sống Hiện Tại Chi Tiết (Sau Ch. 10)',
      keywords: 'trạng thái hiện tại,Ch.10,Ch.11,285 Lượng Bạc,Trình Bưu,Tô Mẫn,Lục Thạch,Hứa Bá,Lâm Tịch',
      is_pinned: 0, priority: 96,
      content: liveTracker,
    },
    {
      title: '01 — Địa Lý Nam Uyên (~150.340 km², 5 Phân Khu, Nam Khê)',
      keywords: 'Nam Uyên,Nam Khê,Thanh Khê,Xích Hà,Bắc Lĩnh,Đông Vịnh,Đèo Nam Quan,PK-1,PK-5,châu thổ,sông',
      is_pinned: 0, priority: 92,
      content: readUtf8(path.join(wdb, '01_world_atlas.md')),
    },
    {
      title: '02 — Lịch Pháp KL (365 ngày) & Dòng Thời Gian 200 Năm',
      keywords: 'KL-1,KL-2,KL-20,KL-200,mùa mưa,mùa xuân,lập xuân,tháng 4,tháng 5,tháng 6,tháng 8,đông tế',
      is_pinned: 0, priority: 90,
      content: readUtf8(path.join(wdb, '02_timeline.md')),
    },
    {
      title: '08 — Cây Công Nghệ 7 Kỷ (22 Nút TECH-101..702)',
      keywords: 'công nghệ,cối xay,đá,sa thạch,hoa cương,rãnh xoắn,xi măng,muối,đường mía,thủy xa,lò gốm,Tân Văn,lò cao,thuốc súng,hơi nước,điện khí,hạt nhân',
      is_pinned: 0, priority: 94,
      content: ssot.tech_dag.map((t) => `- ${t.id} [Kỷ ${t.era} | ${t.ch_unlock} | Tầng ${t.tier}]: ${t.name} (cần: ${t.prereqs.join(', ') || 'gốc'})`).join('\n')
        + '\n\n' + readUtf8(path.join(wdb, '08_technology.md')).slice(0, 3200),
    },
    {
      title: '05 — Hiến Chế Hai Tầng, Pháp Điển LAW-01..12 & Ma Trận B12',
      keywords: 'Đô Thành,Nam Khê,Ngự Sử Đài,Cơ Mật Viện,Đô Sát Mật Ty,Binh Bộ,Hình Bộ,KL-23,luật',
      is_pinned: 0, priority: 85,
      content: readUtf8(path.join(wdb, '05_government.md')) + '\n\nMa trận thẩm quyền B12: ' + b12.map((r) => `${r.institution}: luật=${r.law_making}, thuế=${r.tax_budget}, quân=${r.military_deployment}`).join(' | '),
    },
    {
      title: '06–07 — Dân Số B07, Lương Thực B08, Kinh Tế GVA B10 & Nước B13',
      keywords: 'dân số,thóc,gạo,thuế,GVA,nước sinh hoạt,2M,22M,15 triệu ha,ngân sách',
      is_pinned: 0, priority: 85,
      content: 'Dân số 8 mốc B07: ' + b07.map((r) => `KL-${r.KL}=${r.national_total_million}M (Nam Khê=${r.nam_khe_subset_million}M)`).join(', ')
        + '\nLương thực B08: ' + b08.map((r) => `KL-${r.KL}: sản ${r.paddy_output_mt}Mt vs cầu ${r.paddy_demand_mt}Mt (${r.surplus_deficit_mt}Mt)`).join('; ')
        + '\nCơ cấu GVA B10: ' + b10.map((r) => `KL-${r.KL}: NN ${r.agriculture_pct}% / CN ${r.industry_energy_pct}% / TM ${r.trade_finance_shipping_pct}% / DV ${r.public_admin_health_edu_pct}%`).join('; ')
        + '\nChỉ tiêu nước sinh hoạt B13: ' + b13.map((r) => `KL-${r.KL}=${r.domestic_and_civic_water_million_m3_year}Mm3`).join(', ')
        + '\n\n' + readUtf8(path.join(wdb, '07_economy.md')),
    },
    {
      title: '09 — Hệ Thống Quân Sự, Hậu Cần & Học Thuyết Phòng Thủ',
      keywords: 'quân đội,hộ vệ,binh,Ải Hắc Thạch,Trần Viễn,Mạc Cẩn,Hứa Bá,hải quân,đại bác,PORT-01',
      is_pinned: 0, priority: 82,
      content: readUtf8(path.join(wdb, '09_military.md')),
    },
    {
      title: '10 — Văn Hóa, Đời Sống, Tiền Tệ & Ẩm Thực Nam Uyên',
      keywords: 'tiền tệ,Uyên Thông Bảo,Lượng Bạc,gạo,muối,đường mía,xà phòng,khay cát,bảng đá,giấy,Tân Văn,ăn,áo',
      is_pinned: 0, priority: 82,
      content: readUtf8(path.join(wdb, '10_culture.md')),
    },
    {
      title: '12 — Phả Hệ 4 Đời (F0–F3) & Chuỗi Kế Vị Vương Triều',
      keywords: 'gia phả,phả hệ,Thẩm Tĩnh,Thiệu Huyền,Thẩm Minh,Thẩm Khải,đời sau,liên hôn,kế vị,F1,F2,F3',
      is_pinned: 0, priority: 80,
      content: readUtf8(path.join(wdb, '12_genealogy.md')),
    },
    {
      title: '13 — Tổ Chức, Phe Phái Chính Trị & Thế Lực Ngầm',
      keywords: 'tổ chức,Đô Sát Mật Ty,Viện Tuyệt Mật,Quốc Tử Giám,Ngân Hàng Hoàng Gia,Kiều Vô Danh,thương hội',
      is_pinned: 0, priority: 80,
      content: readUtf8(path.join(wdb, '13_organizations.md')),
    },
    {
      title: '03–04 — 4 Siêu Đế Quốc (EMP-01..04), 5 Cảng PORT-01..05 & Địa Chính Trị',
      keywords: 'Đại Trung Nguyên,Lưỡi Liềm,Tây Hải,Thái Dương,siêu đế quốc,A-017,PORT-01,PORT-05,hải ngoại,AS-02,AS-01',
      is_pinned: 0, priority: 78,
      content: readUtf8(path.join(wdb, '04_geopolitics.md')) + '\n\n' + readUtf8(path.join(wdb, '03_country_profiles.md')),
    },
    {
      title: '14 — Biên Niên Sự Kiện Thế Giới Tự Vận Hành (KL-1..KL-283)',
      keywords: 'biên niên,dự báo sự kiện,KL-20,KL-50,KL-90,thiên tai,đổi ngôi,chiến tranh',
      is_pinned: 0, priority: 75,
      content: readUtf8(path.join(wdb, '14_world_events.md')),
    },
    {
      title: '17 — Kiến Trúc Tổng Thể 2.000 Chương & Lộ Trình 48 Chặng (Q1–Q7)',
      keywords: '2000 chương,48 chặng,Quyển 1,Quyển 2,Quyển 3,Quyển 4,Quyển 5,Quyển 6,Quyển 7,Q1-A1,Q1-A2',
      is_pinned: 0, priority: 75,
      content: readUtf8(path.join(wdb, '17_chapter_master.md')) + '\n\n## Bản Đồ 48 Chặng (11_arcs_master_2000.md)\n' + arcsTable,
    },
    {
      title: '16 & 19 — Khóa Nghiệm Thu Canon & Sổ Giải Quyết Mâu Thuẫn',
      keywords: 'mâu thuẫn,khóa canon,CON-09,0g sắt,giấy tre,15 triệu ha,nghiệm thu,đối chiếu',
      is_pinned: 0, priority: 70,
      content: readUtf8(path.join(wdb, '19_contradiction_log.md')),
    },
  ];

  const characters = [
    {
      name: 'Thẩm An', identity: 'Thường dân ẩn mình tại Thanh Khê Ấp / Nam Khê Thành (Kỹ sư Quy hoạch & Luyện kim xuyên không)',
      appearance: 'Tuổi 18 tại KL-1, dáng gầy thanh tú, tay chai sạn do làm mộc-nề, mặc áo vải gai giản dị; sống thọ 220 tuổi (mất KL-202).',
      personality: 'Bình tĩnh, ghét phô trương, tuyệt đối giữ nguyên tắc "luôn tính trước >= 2 bước"; chung thủy 1-1; luôn nơm nớp lo cạn tri thức trước tốc độ suy luận của Vân Dao.',
      background: 'Xuyên không vào thân xác con thợ mộc mồ côi trước Ch.1 hai tuần tại Thanh Khê Ấp; nắm tri thức kỹ sư quy hoạch kiến trúc, cơ khí-luyện kim và lịch sử quân sự.',
      status: 'KL-1 (Ch.10): 18 tuổi, đóng vai "Thẩm tiên sinh" dân thường; đã dựng xong nhà gạch không sắt, bể lọc 3 tầng, xà phòng tro-mỡ, tách muối NaCl và đường mía thô.',
      aliases: 'Thẩm tiên sinh,Phò mã ẩn cư', tags: 'nam chính,F0,Thanh Khê,KL-18t',
      system_prompt: 'Tuyệt đối không dùng thuật ngữ hóa học/tiếng Anh hiện đại trước dân bản địa; luôn giải thích qua vật liệu cổ đại và thể hiện >= 2 nước tính.',
      mes_example: '"Kẻ tính trước hai nước mới mong giữ mạng giữa vùng trũng đầy mầm dịch."\n"Vật liệu có sẵn quanh đây, chỉ cần ghép đúng trình tự."',
    },
    {
      name: 'Thiệu Thanh Huyên (Gốc)', identity: 'Tam Công Chúa Nam Uyên nguyên bản (Đầu Xuân Ch.1 tới Cuối Đông KL-1 Ch.20)',
      appearance: 'Tuổi 17 tại KL-1, da trắng bệch như sáp do bệnh phổi suy nhược bẩm sinh, ho khan nhẹ, ăn mặc giản dị không xa hoa.',
      personality: 'Tự tôn hoàng nữ nhưng điềm đạm, chán cung đấu, giữ lễ nghĩa và sự biết ơn thuần khiết với Thẩm An; 0% tình cảm nam nữ.',
      background: 'Con gái Vua Thiệu Càn (52t), thái y phán sống tối đa 1 năm, xin ra Thanh Khê Ấp dưỡng bệnh cùng 30 gia nhân.',
      status: 'KL-1 (Ch.10): 17 tuổi, còn ~9 tháng trước khi qua đời thanh thản ở Cuối Đông KL-1 (Ch.20) và trao lệnh bài ấp cho Thẩm An.',
      aliases: 'Tam Công Chúa nguyên bản', tags: 'công chúa gốc,KL-17t,Ch.1-20',
      system_prompt: 'Thân thể yếu nhưng khí chất trầm tĩnh, không quát tháo gia nhân, chỉ xuất hiện hết Ch.20.',
    },
    {
      name: 'Vân Dao', identity: 'Nữ chính thật sự — Tu luyện giả duy nhất trọng sinh nhập xác Thiệu Thanh Huyên từ đêm Ch.20 (Cuối Đông KL-1 -> KL-283)',
      appearance: 'Trẻ trung trường thọ (đạt 300 tuổi vào KL-283), ánh mắt sắc lạnh mà bình dị khi thử nghiệm vật liệu; về sau ẩn mình tại Viện Tuyệt Mật.',
      personality: 'Chán chém giết tông môn nên khao khát đời bình dân bên chồng; cực thông minh, thích thực nghiệm sát ngưỡng nguy hiểm, luôn chuẩn bị "phương án 3 bước" khóa sau.',
      background: 'Tu luyện giả từ thế giới có linh khí xuyên vào xác Công chúa khi mất hết pháp thuật phá hoại; chỉ giữ Thần Hồn siêu nhạy và bí pháp dưỡng sinh tăng thọ cho chồng.',
      status: 'CHƯA TRỌNG SINH trong Ch.1–19 (tuyệt đối cấm xuất hiện tên hoặc thoại trước Ch.20). Nhập xác Ch.20, mở đời mới Đầu Xuân KL-2 ở Ch.21.',
      aliases: 'Vân Dao,Tam Công Chúa (sau Ch.20)', tags: 'nữ chính,F0,Ch.20+,KL-283',
      system_prompt: 'Cấm buột miệng từ tu tiên (linh khí, đan điền, nguyên anh); luôn bổ sung bước thứ 3 khóa đường lui đối thủ.',
    },
    {
      name: 'Hứa Bá', identity: 'Quản gia kiêm Hộ vệ trưởng Phủ Công Chúa (chỉ huy 24 hộ vệ)',
      appearance: '45 tuổi tại KL-1, dáng cựu binh rắn rỏi, mặc giáp da ghép mảnh đồng thau.',
      personality: 'Trung thành tuyệt đối với Công chúa, cảnh giác, trọng thực tế và kỷ luật quân ngũ.',
      background: 'Cựu vệ sĩ hoàng cung dẫn 24 hộ vệ theo Công chúa ra Thanh Khê; cầu nối đường dây mật thư về Đô Thành.',
      status: 'KL-1 (Ch.10): 45 tuổi, vừa thắng Trình Bưu vụ Chiếu Đất Phong Ch.9, tiếp quản giám sát sổ ấp cùng Trương Đức.',
      tags: 'hoàng thất,hộ vệ,KL-45t',
    },
    {
      name: 'Lâm Tịch', identity: 'Thị nữ trưởng Phủ Công Chúa (phụ trách 6 thị nữ/tạp dịch: A Mai, A Lan, A Đào, Thím Mộc, Tiểu Hạnh)',
      appearance: '22 tuổi tại KL-1, gọn gàng, điềm tĩnh, tay ôm chặt sổ chi tiêu và hòm thuốc.',
      personality: 'Chu đáo, tính toán chi li từng đồng xu bạc, lo thuốc men và nội vụ kín kẽ.',
      background: 'Theo Công chúa từ nhỏ, giữ quỹ 500 Lượng Bạc khởi điểm.',
      status: 'KL-1 (Ch.10): 22 tuổi, quản quỹ còn ~285 Lượng Bạc tiền mặt nhưng kho gạo đổi từ muối trắng đã dư sức vượt ngưỡng tháng 6.',
      tags: 'nội vụ,KL-22t',
    },
    { name: 'Vua Thiệu Càn', identity: 'Quân chủ Đô Thành Khởi Nguyên (KL-1..KL-22)', personality: 'Lão luyện đế vương tâm thuật, cân bằng Phiên Vương và Tham Quan.', status: 'KL-1: 52 tuổi, tại vị tới KL-22 (mất 74t).', tags: 'vua,Đô Thành,KL-52t' },
    { name: 'Thái tử Thiệu Huyền', identity: 'Trữ quân -> Vua đời 2 (KL-23..KL-56)', personality: 'Tham vọng thu quyền đầu Kỷ 2, sau quy phục Hai Tầng và cưới Thẩm Tĩnh (F1).', status: 'KL-1: 24 tuổi tại Đô Thành.', tags: 'hoàng thất,KL-24t' },
    { name: 'Phiên Vương Thiệu Kính', identity: 'Hoàng đệ (em cùng cha khác mẹ của Vua Thiệu Càn)', personality: 'Tham vọng, bảo trợ ngầm buôn lậu muối sông Xích Hà.', status: 'KL-1: 38 tuổi, cấp vốn ngầm cho Kiều Vô Danh.', tags: 'phiên vương,KL-38t' },
    { name: 'Trương Đức', identity: 'Bô lão Thanh Khê Ấp (biết Cổ Văn sơ bộ)', aliases: 'Lão Trương Đầu,Ông Đồ Khang', personality: 'Đôn hậu, uy tín cao với dân ấp, chốt đồng thuận công cộng.', status: 'KL-1 (Ch.10): 58 tuổi, đồng giám sát bàn giao sổ ấp sau khi Trình Bưu mất chức.', tags: 'bản địa,KL-58t' },
    { name: 'Lục Thạch', identity: 'Thợ nề trẻ -> Tổng công trình sư Nam Khê Thành & Viện Sĩ Hàn Môn', personality: 'Cần cù, trực giác kết cấu & toán học thiên bẩm.', status: 'KL-1 (Ch.10): 16 tuổi, tham gia xây nhà gạch không sắt Ch.5, chuẩn bị bước vào Bài Toán Thủy Lực Ch.27–35.', tags: 'thiên tài bản địa,KL-16t' },
    { name: 'A Tứ', identity: 'Cô nhi trẻ -> Tổ trưởng thợ điều tra thực địa Nam Khê', personality: 'Nhanh nhẹn, trung thực, học việc cực nhanh.', status: 'KL-1 (Ch.10): 15 tuổi, trợ thủ đầu tiên của Thẩm An.', tags: 'bản địa,KL-15t' },
    { name: 'Trình Bưu', identity: 'Cựu Quản ấp Thanh Khê Ấp (mất chức Ch.10)', personality: 'Gian manh, ăn chặn bằng đấu miệng loe & cân 18 lạng, câu kết nha dịch Tô Mẫn.', status: 'KL-1 (Ch.10): 44 tuổi, vừa bị lột ấn quản ấp ở Ch.9–10 và bị tha mạng để giữ cân bằng tạm với Tô Mẫn.', tags: 'phản diện nhỏ,KL-44t' },
    { name: 'Tô Mẫn', identity: 'Quan thu thuế – giám sát vùng quận lân cận (PK-2)', personality: 'Tham quan thông minh: làm việc được việc nhưng lập thương hội sân sau thổi giá vật tư.', status: 'KL-1 (Ch.10): 41 tuổi, chân rết vừa rút lui trước Chiếu Đất Phong Ch.9, chưa va chạm trực diện với MC.', tags: 'tham quan,KL-41t' },
    { name: 'Kiều Vô Danh', identity: 'Thủ lĩnh Thế Lực Ngầm sơ khai sông Xích Hà', aliases: 'Kiều Hắc', personality: 'Thực dụng, trọng tín nghĩa giang hồ, con nhà thợ muối bị bức phá sản.', status: 'KL-1: 29 tuổi, chưa lộ mặt trực tiếp (tuyến mở dần qua buôn lậu sông Xích Hà).', tags: 'thế lực ngầm,KL-29t' },
    { name: 'Trần Viễn', identity: 'Phó tướng bị đì tại Ải Hắc Thạch -> Nguyên Soái Nam Uyên', personality: 'Liêm khiết, sắc bén về trận địa hậu cần, căm ghét tham quan ăn bớt.', status: 'KL-1: 32 tuổi ở biên thùy Bắc Lĩnh; chuẩn bị thử nghiệm kín cùng MC tại Ch.51–55.', tags: 'mãnh tướng,KL-32t' },
    { name: 'Mạc Cẩn', identity: 'Danh tướng tiên phong Đại Trung Nguyên (AS-02)', personality: 'Kỷ luật cao, kiêu ngạo về bộ binh nặng và chiến xa lục địa.', status: 'KL-1: 36 tuổi ở AS-02; chuẩn bị chiến dịch Ải Hắc Thạch Ch.51–75 (KL-3).', tags: 'siêu cường,tướng địch,KL-36t' },
    { name: 'Thím Mộc', identity: 'Tạp dịch lớn tuổi lo bếp núc – kho thực phẩm Phủ Công Chúa', appearance: '39 tuổi ở KL-1, người chắc khỏe, tay ám mùi khói bếp rơm và gừng khô.', personality: 'Thật thà, chăm chỉ, giàu kinh nghiệm dân gian; tôn trọng Lâm Tịch.', status: 'KL-1 (Ch.10): 39 tuổi, cùng nhóm thị nữ giữ bếp và kiểm kê gạo–muối hàng ngày.', tags: 'nội vụ,bếp phủ,KL-39t' },
    { name: 'A Mai', identity: 'Thị nữ thân cận theo hầu Thiệu Thanh Huyên (trong nhóm 6 thị nữ)', appearance: '19 tuổi ở KL-1, nhanh nhẹn, ăn mặc gọn gàng giản dị.', personality: 'Trung thành, kín miệng, luôn túc trực bên buồng Công Chúa cùng Lâm Tịch.', status: 'KL-1 (Ch.10): 19 tuổi, chăm thuốc thang và theo hầu Công chúa nguyên bản suốt Ch.1–20.', tags: 'thị nữ,KL-19t' },
  ];

  const relations = [
    { from: 'Thẩm An', to: 'Thiệu Thanh Huyên (Gốc)', relation: 'Ân nhân / Bạn bình dân (0% tình cảm nam nữ)', description: 'Giữ lễ thầy thuốc–thợ xây, dựng nhà sạch và kéo dài sự sống êm đềm suốt KL-1 tới Ch.20.' },
    { from: 'Thẩm An', to: 'Vân Dao', relation: 'Phu thê 1-1 trọn 200 năm (từ KL-2)', description: 'Thẩm An tính 2 bước, Vân Dao khóa bước 3; đồng hành tới KL-202.' },
    { from: 'Thẩm An', to: 'Lục Thạch', relation: 'Thầy trò / Cộng sự kỹ thuật', description: 'Phát hiện tài năng ở Ch.5, đào tạo Tân Văn và thủy lực thành Tổng công trình sư Nam Khê.' },
    { from: 'Hứa Bá', to: 'Thẩm An', relation: 'Cộng sự mật tín', description: 'Tín nhiệm qua từng lần giải cứu dân và phủ; giữ đường dây mật thư Đô Thành.' },
    { from: 'Lâm Tịch', to: 'Thiệu Thanh Huyên (Gốc)', relation: 'Chủ tớ tri kỷ', description: 'Theo Công chúa từ nhỏ ở Đô Thành ra Thanh Khê, giữ quỹ 500 -> 285 Lượng Bạc và nội vụ.' },
    { from: 'Vân Dao', to: 'Lục Thạch', relation: 'Cấp trên kỹ trị (từ KL-2)', description: 'Khuyến khích đào tạo hàn môn; giao mảng thủy lực – xây dựng Nam Khê Thành.' },
    { from: 'Trình Bưu', to: 'Tô Mẫn', relation: 'Tay chân sân sau', description: 'Móc nối nha dịch ép thu thuế cân gian trước khi bị đập tan ở Ch.9–10.' },
    { from: 'Phiên Vương Thiệu Kính', to: 'Kiều Vô Danh', relation: 'Cấp vốn ngầm', description: 'Bảo trợ buôn lậu muối–gạo dọc sông Xích Hà để kiếm lợi và dòm ngó Thanh Khê.' },
    { from: 'Trần Viễn', to: 'Mạc Cẩn', relation: 'Kỳ phùng địch thủ (Ải Hắc Thạch Ch.51–75)', description: 'Trần Viễn dùng xi măng, đường MgCl2 và bẫy lũ bùn phá tan 25.000 quân Mạc Cẩn.' },
  ];

  const blueprintsByChapter = {
    11: {
      scene_goal: 'Cải thiện bữa ăn thiếu dinh dưỡng cho Công chúa bằng cối xay tay đá đục thô (0g sắt); mở đầu hành trình kỹ nghệ của Lục Thạch (16t).',
      plot_points: '1) Hạt gạo–kê giã chày tay hao vỡ nhiều tại bếp Thím Mộc; 2) Thẩm An cùng Lục Thạch chọn đá bờ suối làm cối xay; 3) Lần 1 dùng đá vôi mềm bị mòn lẫn bột đá -> ghi Sổ Thất Bại; 4) Đổi đá hoa cương/sa thạch mịn, Thẩm An vẽ rãnh xoắn nghiêng, Lục Thạch đo góc chuẩn kinh ngạc.',
      conflicts: 'Thiếu đục sắt (chỉ dùng đục đồng phế liệu tôi nhẹ), thớt đá vôi mềm bị bở phải bỏ làm đá lát sân.',
      character_changes: 'Lục Thạch (16t) lần đầu thấy nguyên lý rãnh xoắn đẩy bột; tin phục sự tỉ mỉ của Thẩm An.',
      hook: 'Cối chạy êm ra bột mịn nhưng dân tị nạn từ hướng Bắc bắt đầu kéo về quanh đường trục Thanh Khê.',
      references: 'TECH-104/Cối xay tay (Ch.11-16), Khóa 0g sắt <Ch.86, bảng đá/khay cát (chưa giấy tre).',
    },
    12: {
      scene_goal: 'Thu thập tin tình báo biên giới phương Bắc (AS-01/AS-02) và chuẩn bị 2 bước phòng lụt & thu nhận nhân công trước mùa mưa Tháng 5–6 KL-1.',
      plot_points: '1) Mưa nặng hạt Tháng 5–6, dân tị nạn bộ lạc đệm AS-01 qua đường trục Bắc Lĩnh kể quân AS-02 gom lương thảo; 2) Thẩm An phác họa địa hình đèo Ải Hắc Thạch và tuyến đường đất ~220 km lên bảng đá; 3) Bước 1: gia cố nền kho gạo bằng rơm–ván; 4) Bước 2: tuyển 20 nhân công khỏe tay nghề đá–gỗ.',
      conflicts: 'Rủi ro thiếu gạo nuôi thêm người trong lúc kho quỹ sắp đáy; đường đất mùa mưa đe dọa giao thông Đô Thành.',
      character_changes: 'Hứa Bá siết kỷ luật tuần tra phía Bắc; Thẩm An nhìn ra điểm yếu đường đất bùn lầy (mầm dùng MgCl2 Ch.28).',
      hook: 'Đội ngũ 20 thợ khỏe vào xưởng đúng lúc quỹ tiền mặt 500 -> chạm đáy dự báo.',
      references: 'A08 Bắc Lĩnh / Ải Hắc Thạch (~75 km), lịch mùa mưa KL-1, khóa 2 bước Thẩm An.',
    },
    13: {
      scene_goal: 'Giải bài toán cân bằng ngân quỹ sinh tồn: đưa mẻ muối trắng NaCl và đường mía thô ra chợ biên giới quận Châu Thổ (PK-2) đổi gạo & bạc.',
      plot_points: '1) Lâm Tịch báo quỹ tiền mặt chạm đáy dự báo Tháng 6; 2) Đoàn hộ vệ Hứa Bá hộ tống lô muối trắng (1 cân = 6–8 cân gạo) và đường mía (1 cân = 10–15 cân gạo); 3) Giao dịch tại chợ biên giới PK-2 gây sốt thương lái; 4) Đem đầy thóc gạo và bạc ròng về nuôi 31 người phủ + dân ấp.',
      conflicts: 'Áp lực cạn tiền mặt nuôi quân & thợ; cần giấu nguồn gốc quy trình tách muối ở Thanh Khê.',
      character_changes: 'Lâm Tịch thở phào giữ vững nội vụ; tên tuổi muối–đường Thanh Khê bắt đầu lọt tai nha dịch Tô Mẫn.',
      hook: 'Sản phẩm quá sạch làm Đô Thành và quận bên bắt đầu hỏi dò nguồn gốc.',
      references: '1 Cân muối = 6-8 Cân gạo; 1 Cân đường = 10-15 Cân gạo; CON-09 đã mở từ Ch.8.',
    },
    14: {
      scene_goal: 'Cân bằng mặt trận chính trị Đô Thành qua mật thư trên giấy gai thô gửi Vua Thiệu Càn và hai hũ muối–đường.',
      plot_points: '1) Thiệu Thanh Huyên tự chép sớ bình an trên giấy gai thô (2,5–3 Đồng/tờ) gửi kỵ mã 2 ngày về cung kèm 2 hũ quà; 2) Vua Thiệu Càn (52t) hài lòng nếm vị đường sạch; 3) Thái tử Thiệu Huyền (24t) quan sát; 4) Phiên Vương Thiệu Kính (38t) ngoài mặt khen nhưng ngầm hỏi Tô Mẫn dò la.',
      conflicts: 'Chi phí giấy gai đắt đỏ; sự dòm ngó đầy tham vọng của Hoàng đệ Thiệu Kính sau rèm.',
      character_changes: 'Vua Thiệu Càn xem Thanh Khê là quân cờ kiềm chế tự nhiên; Thiệu Kính bắt đầu để mắt tới Thanh Khê.',
      hook: 'Áp lực ngầm từ mạng lưới sông Xích Hà bắt đầu nhắm vào đoàn thuyền/xe chở gạo của ấp.',
      references: 'Giấy gai thô 2,5–3 Đồng/tờ (chưa có giấy tre trước Ch.35); kỵ mã Đô Thành ~140 km (2 ngày hỏa tốc).',
    },
    15: {
      scene_goal: 'Đánh tan trận phục kích đêm của toán cướp nhánh sông Xích Hà nhờ đội hình chia 2 tốp mồi nhử và nỏ đồng thau.',
      plot_points: '1) Tháng 8 KL-1, đoàn xe lương đi qua đầm sình ven nhánh Xích Hà; 2) Thẩm An dặn chia 2 tốp so le với hòm mồi đá đi trước; 3) Toán cướp rìa đường dây Kiều Vô Danh nổ mũi tên đêm; 4) Hứa Bá & 12 hộ vệ phản công bằng nỏ gỗ–lẫy đồng thau, thu giữ thẻ gỗ khắc dấu sông.',
      conflicts: 'Phục kích bất ngờ trong địa hình sình lầy đêm tối; không có vũ khí sắt.',
      character_changes: 'Hứa Bá tâm phục khả năng dự đoán chiến thuật 2 bước của Thẩm An; A Tứ trưởng thành qua thực địa.',
      hook: 'Thẻ gỗ khắc dấu Xích Hà mở ra dấu vết đầu tiên của thế lực ngầm sông nước (chưa lộ mặt Kiều Vô Danh).',
      references: 'Nỏ gỗ lẫy đồng (0g sắt), A09 sông Xích Hà, khóa 2 bước.',
    },
    16: {
      scene_goal: 'Cải tạo 450 ha ruộng chua phèn vụ Thu KL-1 bằng vôi CaO, ủ phân thô và thả cá–vịt kết hợp trồng xen củ đậu bản địa.',
      plot_points: '1) Áp dụng vôi sống nghiền bột trung hòa chua phèn, điều chỉnh rải trước bừa 10 ngày (khắc phục mẻ cháy rễ); 2) Thả cá chép & vịt cỏ ruộng lúa diệt sâu + trồng xen củ đậu bản địa; 3) Gặt vụ Thu sản lượng tăng gần 40%; 4) Thiệu Thanh Huyên dạo bờ ruộng vàng cười nhẹ.',
      conflicts: 'Thửa thử 1 bón vôi quá sát ngày cấy làm cháy rễ non (Sổ Thất Bại); cấm tuyệt đối cây Tân Thế Giới.',
      character_changes: 'Trương Đức & nông dân ấp hoàn toàn tin tưởng khoa học nông nghiệp; Công Chúa gốc có những ngày thanh thản nhất.',
      hook: 'Gió mùa Đông Bắc bất ngờ đổ xuống Bắc Lĩnh báo hiệu thử thách lớn nhất của Công Chúa gốc.',
      references: '450 ha ruộng trũng, củ đậu bản địa (CẤM ngô/khoai tây/ớt trước Kỷ 5), mùa Thu Tháng 9 KL-1.',
    },
    17: {
      scene_goal: 'Đối phó gió rét Đông Bắc (2–7°C) làm suy phổi Thiệu Thanh Huyên và chặn âm mưu phe ngoại thích đòi hồi cung ép hôn.',
      plot_points: '1) Đợt rét Tháng 10–11 KL-1, Thiệu Thanh Huyên ho ra máu; 2) Mật sứ ngoại thích Đô Thành dò xét đòi đón Công chúa hồi kinh; 3) Công Chúa nén bệnh viết sớ từ chối và lập di chúc giao quyền bảo hộ Thanh Khê cho Thẩm An.',
      conflicts: 'Sức khỏe suy kiệt đúng hạn 1 năm thái y phán; áp lực chính trị từ phe ngoại thích Đô Thành.',
      character_changes: 'Thiệu Thanh Huyên chủ động trao trọn hậu sự, giữ phẩm giá hoàng nữ tới cuối đời.',
      hook: 'Tin biên phòng Bắc Lĩnh lạnh giá kéo tới từ Ải Hắc Thạch ngay đầu tháng Chạp.',
      references: 'Nhiệt độ Đông 2–7°C, bệnh phổi bẩm sinh kết thúc vào Cuối Đông KL-1 Ch.20.',
    },
    18: {
      scene_goal: 'Thiết lập cầu nối ngầm đầu tiên với Phó tướng Trần Viễn (32t) đang bị đì tại Ải Hắc Thạch.',
      plot_points: '1) Đầu Tháng 12 KL-1, toán lính áp tải công văn từ Ải Hắc Thạch (~75 km Bắc) ghé đổi muối giữa rét buốt; 2) Kể chuyện Trần Viễn bị tham quan ăn bớt lương áo ấm dù quân AS-02 sắp động binh; 3) Thẩm An biếu 5 cân muối sạch + 2 bọc đường gừng, ghi tên Trần Viễn lên bảng đá.',
      conflicts: 'Tham quan Đô Thành đì tướng tài biên giới giữa lúc nguy cơ chiến tranh cận kề.',
      character_changes: 'Thẩm An gieo hạt giống liên minh hậu cần hướng tới chiến dịch Ch.51–75.',
      hook: 'Lễ Đông Tế tĩnh lặng tới gần bên lò than hồng khi hơi thở Công Chúa gốc yếu dần.',
      references: 'Ải Hắc Thạch (~75 km), Trần Viễn (32t), đường gừng & muối trắng không sắt.',
    },
    19: {
      scene_goal: 'Cảnh bàn giao lệnh bài thực ấp Thanh Khê trang nghiêm trong Lễ Đông Tế (23–29 Tháng 12 KL-1).',
      plot_points: '1) Buồng ấm nhà gạch đốt than sạch không khói ngày 23–29/12; 2) Thiệu Thanh Huyên gọi Thẩm An, Hứa Bá, Lâm Tịch cùng A Mai, Thím Mộc; 3) Trao lệnh bài Hoàng thất + mật thư giấy gai; 4) Dặn bảo toàn ngôi nhà ấm và 30 gia nhân khỏi cướp bóc cung đình.',
      conflicts: 'Nỗi buồn chia ly trầm lắng, không sến súa; bên ngoài bóng đêm đe dọa ngay khi tin Công chúa hấp hối rò rỉ.',
      character_changes: 'Thẩm An nhận trách nhiệm thực chất đứng đầu ấp (giữ vỏ bọc bình dân); Hứa Bá & Lâm Tịch thề giữ trật tự.',
      hook: 'Đêm Trừ Tịch 30 Tháng 12 tuyết rơi, thích khách bí mật kéo tới rào phủ.',
      references: 'Nhà gạch vữa vôi không sắt Ch.5, 30 gia nhân + lệnh bài thực ấp, 0% tình cảm nam nữ với MC.',
    },
    20: {
      scene_goal: 'Khóa trọn Kỷ nguyên đầu (KL-1): bẫy thích khách ngoài sân gạch bằng kế 2 bước và sự trọng sinh nhập xác của Vân Dao lúc giao thừa.',
      plot_points: '1) Nửa đêm 30/12 tuyết rơi, phe đối địch cho thích khách đột nhập cướp ấn + đốt xưởng muối; 2) Kế 2 bước Thẩm An kích hoạt (kho giả nhà gỗ + dây chuông gốm sân gạch), Hứa Bá dẫn 24 hộ vệ bắt sống/đẩy lùi hoàn toàn; 3) Trong phòng ấm, Thiệu Thanh Huyên mất thanh thản; 4) Vài nhịp thở sau, tu luyện giả Vân Dao nhập xác, mở mắt sắc lạnh trước khay bản vẽ.',
      conflicts: 'Đột kích ban đêm vào phủ trùng đúng thời khắc giao thừa sinh tử.',
      character_changes: 'Thiệu Thanh Huyên (Gốc) hoàn thành vai diễn; Vân Dao chính thức bước vào sân khấu từ giao thừa sang Ch.21 (KL-2).',
      hook: 'Sáng mùng 1 Đầu Xuân KL-2 (Ch.21), Vân Dao cảm nhận thế giới Mạt Pháp và bắt đầu ván cờ 3 bước cùng Thẩm An.',
      references: 'Mốc trọng sinh duy nhất KL-1 -> KL-2, cấm lộ từ tu tiên, dây chuông gốm không dùng sắt.',
    },
  };

  const chapters = [];
  for (let n = 1; n <= 100; n += 1) {
    const o = outlines.get(n);
    const f = chFiles.get(n);
    const title = f?.title || o?.title || `Chương ${n}`;
    const summary = o ? o.summaryParts.join('\n') : `Chương ${n} — Khung Quyển 1`;
    const authorNote = o ? o.notes.join('\n') : '';
    const contentHtml = f ? textToHtml(f.body) : '';
    const bp = blueprintsByChapter[n] ? JSON.stringify(blueprintsByChapter[n]) : '';
    chapters.push({
      num: n,
      title,
      volumeIdx: volumeIndexForChapter(n),
      plotlineTitle: pickPlotlineForChapter(o),
      summary,
      authorNote,
      contentHtml,
      blueprintJson: bp,
      targetWords: 2250,
      position: n - 1,
    });
  }

  const redlines = [
    { kind: 'phrase', pattern: 'linh khí', note: 'Thế giới mạt pháp — không dùng thuật ngữ tu tiên trong thoại/kể thông thường', exceptions: 'không có linh khí,mất linh khí' },
    { kind: 'phrase', pattern: 'đan điền', note: 'Cấm Vân Dao buột miệng từ tu tiên' },
    { kind: 'phrase', pattern: 'nguyên anh', note: 'Cấm từ tu tiên' },
    { kind: 'phrase', pattern: 'kilômét', note: 'Dùng Xích Chuẩn / lý / dặm trong văn bản truyện, không dùng km hiện đại trong thoại' },
    { kind: 'phrase', pattern: 'kilôgam', note: 'Dùng Cân Chuẩn / cân trong văn bản truyện' },
    { kind: 'phrase', pattern: 'khoai tây', note: 'Cây Tân Thế Giới cấm trước Kỷ 5 (Ch.1181)' },
    { kind: 'phrase', pattern: 'cao su', note: 'Vật liệu Tân Thế Giới cấm trước Kỷ 5 (Ch.1181)' },
  ];

  const events = [
    { chNum: 1, kind: 'event', summary: 'Thẩm An dựng vò lọc cát-sỏi-than mini và đưa nước gừng cho Phủ Công Chúa mới tới Thanh Khê Ấp.', payload: { tech: 'TECH-101', location: 'Thanh Khê Ấp' } },
    { chNum: 2, kind: 'milestone', summary: 'Dập dịch tiêu chảy cấp bằng bể lọc 3 tầng và vét hết đáy hũ muối quan thô cuối cùng trong rương phủ.', payload: { tech: 'TECH-101', salt_lock: 'CON-09' } },
    { chNum: 3, kind: 'event', summary: 'Trình Bưu đòi thu phí giếng chung bị Hứa Bá rút thẻ đồng Hoàng thất ép lùi; Thẩm An từ chối bạc chỉ xin nhặt đá vôi.', payload: { policy: 'Thanh Khê Ấp' } },
    { chNum: 4, kind: 'event', summary: 'Kiểm kê quỹ 500 Lượng Bạc cùng Lâm Tịch, mở xưởng tro–mỡ nấu mẻ xà phòng thô đầu tiên chống nhiễm khuẩn.', payload: { tech: 'TECH-102' } },
    { chNum: 5, kind: 'milestone', summary: 'Dựng xong nhà gạch nung vữa vôi 0 gram sắt; phát hiện thợ nề trẻ Lục Thạch (16t).', payload: { tech: 'TECH-102' } },
    { chNum: 6, kind: 'event', summary: 'Thử mẻ xà phòng tro bếp–mỡ + than nung sạch đẩy lùi vết loét da ở xóm trũng.', payload: { tech: 'TECH-102' } },
    { chNum: 7, kind: 'event', summary: 'Khảo sát bãi bùn mạch phèn đắng phía Đông Thanh Khê đêm sương, xác định nguồn NaCl + MgCl2.', payload: { tech: 'TECH-103' } },
    { chNum: 8, kind: 'tech_unlock', summary: 'Tách thành công muối trắng tinh NaCl từ mạch phèn đắng & tích trữ riêng nước ót MgCl2 trong chum sành.', payload: { tech: 'TECH-103', foreshadow_use: 'Đầm đường chống lầy Ch.28 và Hắc Thạch Ch.54' } },
    { chNum: 9, kind: 'event', summary: 'Vạch trần đấu gian và cân 18 lạng của Trình Bưu; Hứa Bá mở Giấy phép đất phong Hoàng thất khóa tay nha dịch Tô Mẫn.', payload: { policy: 'Diêm Thiết Quan Doanh' } },
    { chNum: 10, kind: 'milestone', summary: 'Tước ấn quản ấp Trình Bưu giao cho Trương Đức giám sát; nấu mẻ đường mía thô đầu tiên bằng trục gỗ không sắt.', payload: { tech: 'TECH-104', balance_silver: 285 } },
    { chNum: 11, kind: 'foreshadow', summary: '[SẮP TỚI Ch.11–16] Chế cối xay đá đục thô cùng Lục Thạch (0g sắt), thu nhân công biên giới & bán muối–đường cân quỹ.', payload: { expected_ch: 11 } },
    { chNum: 20, kind: 'foreshadow', summary: '[SẮP TỚI Ch.20] Cuối Đông KL-1: Tam Công Chúa nguyên bản mất, Vân Dao nhập xác mở KL-2.', payload: { expected_ch: 20 } },
    { chNum: 30, kind: 'foreshadow', summary: '[SẮP TỚI Ch.27–35] Dựng thủy xa, mở lớp đêm Tân Văn bằng khay cát/bảng đá và sản xuất giấy tre thô (Ch.35).', payload: { expected_ch: 30 } },
    { chNum: 51, kind: 'foreshadow', summary: '[SẮP TỚI Ch.51–75] Mạc Cẩn đánh Ải Hắc Thạch; dùng xi măng 2 lớp + đường nước ót MgCl2.', payload: { expected_ch: 51 } },
  ];

  const facts = [
    { chNum: 1, subject: 'Nam Uyên', predicate: 'diện_tích_chuẩn', value: '~150.340 km² (15,00M ha, không mở rộng)', storyTime: 'KL-1' },
    { chNum: 1, subject: 'Đơn vị & Tiền tệ', predicate: 'quy_ước_chuẩn', value: '1 Xích Chuẩn=1m; 1 Cân Chuẩn=1kg; 1 Lượng Vàng=10 Lượng Bạc=1.000 Đồng', storyTime: 'KL-1' },
    { chNum: 1, subject: 'Phủ Công Chúa', predicate: 'nhân_sự_nội_bộ', value: '31 người (1 Công chúa + 24 hộ vệ Hứa Bá + 6 thị nữ/tạp dịch Lâm Tịch)', storyTime: 'Đầu Xuân KL-1' },
    { chNum: 1, subject: 'Vật tư viết', predicate: 'khóa_giấy_và_sắt', value: '0g sắt dân dụng Ch.1–85; giấy gai thô 2,5–3 Đồng/tờ (giấy tre chỉ có từ Ch.35+)', storyTime: 'KL-1' },
    { chNum: 1, subject: 'Nông sản', predicate: 'rào_chắn_thực_vật', value: 'Cấm ngô, khoai tây, khoai lang, ớt, cà chua, cao su trước Kỷ 5 (Ch.1181)', storyTime: 'KL-1' },
    { chNum: 2, subject: 'Thanh Khê Ấp', predicate: 'trữ_lượng_muối_ăn', value: 'Cạn sạch hũ muối quan thô đáy rương (< 0,5 cân) trước Ch.8', storyTime: 'Tháng 1 KL-1' },
    { chNum: 5, subject: 'Nhà gạch Thanh Khê', predicate: 'kết_cấu', value: 'Xây gạch nung + vữa vôi cát, ghép mộng gỗ–chốt tre, 0 gram sắt', storyTime: 'Tháng 2 KL-1' },
    { chNum: 8, subject: 'Phủ Công Chúa', predicate: 'công_nghệ_tách_muối', value: 'Tách ổn định NaCl và tích riêng nước ót MgCl2 trong chum sành', storyTime: 'Tháng 3 KL-1' },
    { chNum: 10, subject: 'Phủ Công Chúa', predicate: 'quỹ_bạc_tồn', value: '~285 Lượng Bạc tiền mặt + kho thóc đổi từ muối đủ nuôi 31 người', storyTime: 'Cuối Tháng 3 KL-1' },
    { chNum: 10, subject: 'Thị trường sơ khai', predicate: 'giá_quy_đổi', value: '1 Cân muối trắng = 6–8 Cân gạo; 1 Cân đường mía = 10–15 Cân gạo', storyTime: 'Cuối Tháng 3 KL-1' },
    { chNum: 10, subject: 'Trình Bưu', predicate: 'chức_vụ', value: 'Đã bị tước ấn quản ấp Thanh Khê, giao Trương Đức & Hứa Bá giám sát', storyTime: 'Cuối Tháng 3 KL-1' },
  ];

  const knowledge = [
    { charName: 'Thẩm An', factKey: 'tech:nacl_mgcl2_process', state: 'known', chNum: 8, storyTime: 'Tháng 3 KL-1', note: 'Chủ động giữ quy trình kết tinh trong sân sau khóa kín' },
    { charName: 'Thẩm An', factKey: 'plan:road_paving_mgcl2', state: 'known', chNum: 8, storyTime: 'Tháng 3 KL-1', note: 'Tích sẵn nước ót để đầm đường về sau' },
    { charName: 'Hứa Bá', factKey: 'tech:salt_crystallization_guard', state: 'known', chNum: 8, storyTime: 'Tháng 3 KL-1', note: 'Chỉ huy hộ vệ canh sân sau nhưng chưa biết công dụng đầm đường MgCl2' },
    { charName: 'Lâm Tịch', factKey: 'finance:silver_285_buffer', state: 'known', chNum: 10, storyTime: 'Cuối Tháng 3 KL-1', note: 'Giữ trực tiếp quỹ 285 Lượng Bạc + sổ gạo đổi muối cho 31 người' },
    { charName: 'Lục Thạch', factKey: 'skill:tanvan_hydraulics', state: 'unknown', chNum: 10, storyTime: 'Cuối Tháng 3 KL-1', note: 'Chưa biết Tân Văn hay thủy xa; mới tham gia nề/đá Ch.5 và chuẩn bị học rãnh xoắn cối xay Ch.11' },
    { charName: 'A Tứ', factKey: 'skill:water_filter_fieldwork', state: 'known', chNum: 5, storyTime: 'Tháng 2 KL-1', note: 'Thạo vận hành bể lọc 3 tầng và đi thực địa ấp' },
    { charName: 'Tô Mẫn', factKey: 'tech:nacl_process', state: 'unknown', chNum: 10, storyTime: 'Cuối Tháng 3 KL-1', note: 'Chưa biết cách tách tinh từ mạch phèn đắng, bị tin giả đánh lạc hướng' },
    { charName: 'Trình Bưu', factKey: 'secret:royal_land_charter', state: 'known', chNum: 9, storyTime: 'Tháng 3 KL-1', note: 'Biết có ấn vua ở Ch.9 ngay lúc bị bắt tại trận' },
    { charName: 'Vua Thiệu Càn', factKey: 'intel:thanh_khe_salt_sugar', state: 'unknown', chNum: 10, storyTime: 'Cuối Tháng 3 KL-1', note: 'Chưa nhận hũ muối–đường; chỉ biết từ mật thư Ch.14 trở đi' },
    { charName: 'Phiên Vương Thiệu Kính', factKey: 'intel:thanh_khe_prosperity', state: 'unknown', chNum: 10, storyTime: 'Cuối Tháng 3 KL-1', note: 'Chưa chú ý tới Thanh Khê Ấp cho tới sau Ch.14' },
  ];

  return {
    ssot, arcs,
    work: {
      title: NAMUYEN_WORK_TITLE,
      description: 'Giả tưởng lịch sử thuần khoa học–kỹ thuật–kinh tế–quân sự: Thẩm An (2 bước, 220t) & Vân Dao (3 bước, 300t) xây Vương Quốc Nam Uyên (~150.340 km², 5 Phân Khu, 18 Quận/Phủ) qua 7 Kỷ công nghệ lên Hạt Nhân Độc Quyền trong đúng 200 năm (2.000 chương).',
      author_note: 'SSOT gốc tại d:\\tieuthuyet\\world_database\\canon_ssot.json. Đã khóa CON-09 (muối Ch.8), 0g sắt Ch.1-85, lịch 365 ngày KL-1..200.',
      default_chapter_words: 2250,
      total_chapters: 2000,
      story_structure: '7 Quyển / 48 Chặng / 200 Năm (KL-1..KL-200) | Nam Khê Khống Chế Đô Thành',
      narrative_pov: 'Ngôi thứ 3 toàn tri / bán hạn chế',
      style_positive: 'Độ dài 2.000–2.500 chữ/chương (mặc định 2250). Văn phong nghiêm túc, thực tế, sắc lạnh; tỷ trọng 40% Đời Thường–CN / 35% Chính Trị / 25% Quân Sự–Đối Ngoại. Tuyệt đối khóa 2 bước + 3 bước, không hệ thống game.',
    },
    volumes, plotlines, categories, terms, worldEntries, characters, relations, chapters, redlines, events, facts, knowledge,
    memorySummary: liveTracker,
  };
}

// ---------- SQLite Bridge Operations ----------

export function findNamUyenWork(dbConn = db, title = NAMUYEN_WORK_TITLE) {
  return dbConn.prepare('SELECT * FROM works WHERE title = ?').get(title) || null;
}

function insertRowSql(dbConn, table, obj) {
  const cols = Object.keys(obj);
  const placeholders = cols.map(() => '?').join(', ');
  const res = dbConn.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`).run(...cols.map((c) => obj[c]));
  return Number(res.lastInsertRowid);
}

function isoOffsetSeconds(baseIso, offsetSec) {
  return new Date(Date.parse(baseIso) + offsetSec * 1000).toISOString();
}

export function importNamUyen({ srcDir = DEFAULT_SOURCE_ROOT, force = false, dryRun = false, dbConn = db } = {}) {
  const payload = buildNamUyenSeedPayload(srcDir);
  const existing = findNamUyenWork(dbConn, payload.work.title);
  if (existing && !force) {
    return {
      ok: false,
      reason: `Tác phẩm "${payload.work.title}" đã tồn tại (id=${existing.id}). Dùng --force để ghi đè sạch hoặc dùng chế độ sync.`,
      work_id: existing.id,
    };
  }
  if (dryRun) {
    return {
      ok: true, dry_run: true, title: payload.work.title,
      counts: {
        volumes: payload.volumes.length,
        plotlines: payload.plotlines.length,
        categories: payload.categories.length,
        terms: payload.terms.length,
        world_entries: payload.worldEntries.length,
        characters: payload.characters.length,
        relations: payload.relations.length,
        chapters_total: payload.chapters.length,
        chapters_written: payload.chapters.filter((c) => c.contentHtml).length,
        redlines: payload.redlines.length,
        events: payload.events.length,
        facts: payload.facts.length,
        knowledge: payload.knowledge.length,
      },
    };
  }

  let workId = null;
  withTransaction(() => {
    if (existing) {
      dbConn.prepare('DELETE FROM works WHERE id = ?').run(existing.id);
    }
    workId = insertRowSql(dbConn, 'works', payload.work);

    const volIds = payload.volumes.map((v, idx) => insertRowSql(dbConn, 'volumes', { work_id: workId, title: v.title, summary: v.summary, position: idx }));
    const plotIdMap = new Map();
    payload.plotlines.forEach((p, idx) => {
      plotIdMap.set(p.title, insertRowSql(dbConn, 'plotlines', { work_id: workId, title: p.title, kind: p.kind, summary: p.summary, position: idx }));
    });
    const catIdMap = new Map();
    payload.categories.forEach((c, idx) => {
      catIdMap.set(c.name, insertRowSql(dbConn, 'categories', { work_id: workId, name: c.name, color: c.color, position: idx }));
    });
    for (const t of payload.terms) {
      insertRowSql(dbConn, 'terms', {
        work_id: workId, category_id: catIdMap.get(t.category) ?? null,
        title: t.title, content: t.content, tags: t.tags,
      });
    }
    payload.worldEntries.forEach((w, idx) => {
      insertRowSql(dbConn, 'world_entries', {
        work_id: workId, title: w.title, content: w.content, keywords: w.keywords,
        is_pinned: w.is_pinned ? 1 : 0, priority: w.priority || 50, position: idx,
      });
    });
    const charIdMap = new Map();
    for (const c of payload.characters) {
      charIdMap.set(c.name, insertRowSql(dbConn, 'characters', {
        work_id: workId, name: c.name, identity: c.identity || '', appearance: c.appearance || '',
        personality: c.personality || '', background: c.background || '', status: c.status || '',
        avatar_color: '#6366f1', mes_example: c.mes_example || '', tags: c.tags || '',
        system_prompt: c.system_prompt || '', aliases: c.aliases || '',
      }));
    }
    for (const r of payload.relations) {
      const fromId = charIdMap.get(r.from);
      const toId = charIdMap.get(r.to);
      if (fromId && toId) {
        insertRowSql(dbConn, 'character_relations', {
          work_id: workId, from_character_id: fromId, to_character_id: toId,
          relation: r.relation, description: r.description,
        });
      }
    }
    const chIdMap = new Map();
    const outlineBaseIso = '2026-12-01T00:00:00.000Z';
    const writtenBaseIso = '2026-12-04T00:00:00.000Z';
    for (const ch of payload.chapters) {
      const updatedIso = ch.contentHtml
        ? isoOffsetSeconds(writtenBaseIso, ch.num * 60)
        : isoOffsetSeconds(outlineBaseIso, (1000 - ch.num));
      const chId = insertRowSql(dbConn, 'chapters', {
        work_id: workId,
        volume_id: volIds[ch.volumeIdx] ?? null,
        plotline_id: plotIdMap.get(ch.plotlineTitle) ?? null,
        parent_id: null,
        title: ch.title,
        summary: ch.summary,
        content: ch.contentHtml,
        author_note: ch.authorNote,
        blueprint_json: ch.blueprintJson || '',
        target_words: ch.targetWords,
        position: ch.position,
        created_at: updatedIso,
        updated_at: updatedIso,
      });
      chIdMap.set(ch.num, chId);
    }

    for (const rl of payload.redlines) {
      insertRowSql(dbConn, 'writing_redlines', {
        work_id: workId, kind: rl.kind, pattern: rl.pattern,
        note: rl.note, exceptions: rl.exceptions || '', enabled: 1,
      });
    }
    insertRowSql(dbConn, 'story_memories', { work_id: workId, summary: payload.memorySummary });
    insertRowSql(dbConn, 'story_state_config', {
      work_id: workId, enabled: 1, temporal_enabled: 0, auto_analysis_enabled: 0, repair_enabled: 0,
      note: 'Khởi tạo từ namuyen-bridge.mjs (giữ SSOT Nam Uyên)',
    });

    for (const ev of payload.events) {
      const chId = chIdMap.get(ev.chNum) ?? null;
      const evId = insertRowSql(dbConn, 'story_events', {
        work_id: workId, chapter_id: chId, kind: ev.kind, summary: ev.summary,
        payload: JSON.stringify(ev.payload || {}),
        foreshadow_status: ev.kind === 'foreshadow' ? 'open' : '',
        dedup_key: `ny-ev-ch${ev.chNum}-${ev.kind}`,
      });
      insertRowSql(dbConn, 'story_timeline_entries', {
        work_id: workId, chapter_id: chId, event_id: evId,
        chapter_index: Math.max(0, ev.chNum - 1), scene_index: 0, seq: ev.chNum,
        story_time: `KL-${ev.chNum <= 20 ? 1 : 2}+ (Ch.${ev.chNum})`,
        kind: ev.kind, label: ev.summary.slice(0, 120),
        payload: JSON.stringify(ev.payload || {}), source: 'namuyen_ssot',
      });
    }
    for (const f of payload.facts) {
      const chId = chIdMap.get(f.chNum) ?? null;
      insertRowSql(dbConn, 'story_facts', {
        work_id: workId, chapter_id: chId, subject: f.subject, predicate: f.predicate,
        value: f.value, scope: 'CANON_KNOWLEDGE', state: 'known', status: 'established',
        effective_from: f.chNum - 1, story_time: f.storyTime,
        dedup_key: `ny-fact-${f.chNum}-${f.subject}-${f.predicate}`,
      });
    }
    for (const k of payload.knowledge) {
      const cId = charIdMap.get(k.charName);
      if (!cId) continue;
      insertRowSql(dbConn, 'character_knowledge', {
        work_id: workId, character_id: cId, fact_key: k.factKey, state: k.state,
        learned_chapter_id: chIdMap.get(k.chNum) ?? null,
        learned_chapter_index: Math.max(0, k.chNum - 1),
        story_time: k.storyTime, source: 'namuyen_ssot', note: k.note,
      });
    }
  });

  return {
    ok: true,
    work_id: workId,
    title: payload.work.title,
    counts: {
      volumes: payload.volumes.length,
      plotlines: payload.plotlines.length,
      terms: payload.terms.length,
      world_entries: payload.worldEntries.length,
      characters: payload.characters.length,
      chapters_total: payload.chapters.length,
      chapters_written: payload.chapters.filter((c) => c.contentHtml).length,
      events: payload.events.length,
      facts: payload.facts.length,
      knowledge: payload.knowledge.length,
    },
  };
}

export function exportNamUyen({ dstDir = DEFAULT_SOURCE_ROOT, from = 1, to = 2000, dryRun = false, dbConn = db } = {}) {
  const work = findNamUyenWork(dbConn);
  if (!work) return { ok: false, reason: `Không tìm thấy "${NAMUYEN_WORK_TITLE}" trong DB.` };
  const arcs = parseArcsMaster(dstDir);
  const rows = dbConn.prepare('SELECT id, title, content, position FROM chapters WHERE work_id = ? ORDER BY position ASC').all(work.id);

  let exported = 0;
  let unchanged = 0;
  const files = [];
  for (const r of rows) {
    const chNum = Number(r.position) + 1;
    if (chNum < from || chNum > to) continue;
    if (!String(r.content || '').trim()) continue;
    const folder = arcFolderForChapter(arcs, chNum);
    const outPath = path.join(dstDir, 'chapters', folder, `ch${String(chNum).padStart(3, '0')}.md`);
    const md = htmlToChapterMarkdown(r.title, r.content);
    const prev = fs.existsSync(outPath) ? readUtf8(outPath).replace(/\r\n/g, '\n') : null;
    if (prev !== null && prev.trim() === md.trim()) {
      unchanged += 1;
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, md, 'utf8');
    }
    exported += 1;
    files.push({ chNum, outPath, status: prev === null ? 'created' : 'updated' });
  }
  return { ok: true, dry_run: dryRun, work_id: work.id, exported, unchanged, files };
}

export function syncNamUyen({ rootDir = DEFAULT_SOURCE_ROOT, dryRun = false, dbConn = db } = {}) {
  const work = findNamUyenWork(dbConn);
  if (!work) return importNamUyen({ srcDir: rootDir, force: true, dryRun, dbConn });

  const chFiles = scanChapterFiles(rootDir);
  const arcs = parseArcsMaster(rootDir);
  const dbRows = dbConn.prepare('SELECT id, title, content, position, updated_at FROM chapters WHERE work_id = ? ORDER BY position ASC').all(work.id);
  const byPos = new Map(dbRows.map((r) => [Number(r.position) + 1, r]));
  let dbToFile = 0;
  let fileToDb = 0;
  let unchanged = 0;
  const actions = [];

  // 1) Đồng bộ từng chương theo dấu thời gian mới hơn
  for (const [chNum, f] of chFiles.entries()) {
    const dbRow = byPos.get(chNum);
    const fileHtml = textToHtml(f.body);
    if (!dbRow) continue;
    const dbNorm = htmlToChapterMarkdown(dbRow.title, dbRow.content).trim();
    const fileNorm = htmlToChapterMarkdown(f.title, fileHtml).trim();
    if (dbNorm === fileNorm) {
      unchanged += 1;
      continue;
    }
    const dbMs = Date.parse(dbRow.updated_at || '') || 0;
    if (f.mtimeMs >= dbMs) {
      if (!dryRun) {
        dbConn.prepare('UPDATE chapters SET title = ?, content = ?, updated_at = strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE id = ?')
          .run(f.title, fileHtml, dbRow.id);
      }
      fileToDb += 1;
      actions.push({ chNum, direction: 'file_to_db', path: f.filePath });
    } else {
      const md = htmlToChapterMarkdown(dbRow.title, dbRow.content);
      if (!dryRun) fs.writeFileSync(f.filePath, md, 'utf8');
      dbToFile += 1;
      actions.push({ chNum, direction: 'db_to_file', path: f.filePath });
    }
  }
  // 2) Chương mới viết trong DB mà chưa có file trên đĩa
  for (const r of dbRows) {
    const chNum = Number(r.position) + 1;
    if (chFiles.has(chNum) || !String(r.content || '').trim()) continue;
    const outPath = path.join(rootDir, 'chapters', arcFolderForChapter(arcs, chNum), `ch${String(chNum).padStart(3, '0')}.md`);
    if (!dryRun) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, htmlToChapterMarkdown(r.title, r.content), 'utf8');
    }
    dbToFile += 1;
    actions.push({ chNum, direction: 'db_to_file_new', path: outPath });
  }

  return { ok: true, dry_run: dryRun, work_id: work.id, file_to_db: fileToDb, db_to_file: dbToFile, unchanged, actions };
}

export function pushNamUyenWorld({ srcDir = DEFAULT_SOURCE_ROOT, dbConn = db } = {}) {
  const existing = findNamUyenWork(dbConn);
  if (!existing) return importNamUyen({ srcDir, force: true, dbConn });
  const payload = buildNamUyenSeedPayload(srcDir);
  const workId = existing.id;
  let updatedWorld = 0;
  let insertedWorld = 0;
  let insertedTerms = 0;
  let insertedChars = 0;
  let insertedBlueprints = 0;
  let insertedEvents = 0;
  let insertedFacts = 0;
  let insertedKnowledge = 0;

  withTransaction(() => {
    dbConn.prepare(`
      UPDATE works
      SET description = ?, author_note = ?, default_chapter_words = ?, total_chapters = ?,
          story_structure = ?, narrative_pov = ?, style_positive = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id = ?
    `).run(
      payload.work.description, payload.work.author_note, payload.work.default_chapter_words,
      payload.work.total_chapters, payload.work.story_structure, payload.work.narrative_pov,
      payload.work.style_positive, workId,
    );

    const findWorld = dbConn.prepare('SELECT id FROM world_entries WHERE work_id = ? AND title = ?');
    const findWorldByPrefix = dbConn.prepare('SELECT id FROM world_entries WHERE work_id = ? AND title LIKE ?');
    const updWorld = dbConn.prepare(`
      UPDATE world_entries SET title = ?, content = ?, keywords = ?, is_pinned = ?, priority = ?, position = ?,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?
    `);
    const keptIds = new Set();
    payload.worldEntries.forEach((w, idx) => {
      const prefix = w.title.split(' — ')[0];
      const row = findWorld.get(workId, w.title)
        || (prefix ? findWorldByPrefix.get(workId, `${prefix} — %`) : null);
      if (row) {
        updWorld.run(w.title, w.content, w.keywords, w.is_pinned ? 1 : 0, w.priority || 50, idx, row.id);
        keptIds.add(row.id);
        updatedWorld += 1;
      } else {
        const nid = insertRowSql(dbConn, 'world_entries', {
          work_id: workId, title: w.title, content: w.content, keywords: w.keywords,
          is_pinned: w.is_pinned ? 1 : 0, priority: w.priority || 50, position: idx,
        });
        keptIds.add(nid);
        insertedWorld += 1;
      }
    });
    for (const r of dbConn.prepare('SELECT id, title FROM world_entries WHERE work_id = ?').all(workId)) {
      if (!keptIds.has(r.id) && payload.worldEntries.some((w) => r.title.startsWith(w.title.split(' — ')[0] + ' — '))) {
        dbConn.prepare('DELETE FROM world_entries WHERE id = ?').run(r.id);
      }
    }

    const findCat = dbConn.prepare('SELECT id FROM categories WHERE work_id = ? AND name = ?');
    const findTerm = dbConn.prepare('SELECT id FROM terms WHERE work_id = ? AND title = ?');
    for (const t of payload.terms) {
      if (findTerm.get(workId, t.title)) continue;
      const cat = findCat.get(workId, t.category);
      insertRowSql(dbConn, 'terms', {
        work_id: workId, category_id: cat?.id ?? null,
        title: t.title, content: t.content, tags: t.tags,
      });
      insertedTerms += 1;
    }

    const charIdMap = new Map(
      dbConn.prepare('SELECT id, name FROM characters WHERE work_id = ?').all(workId).map((c) => [c.name, c.id]),
    );
    for (const c of payload.characters) {
      if (charIdMap.has(c.name)) continue;
      charIdMap.set(c.name, insertRowSql(dbConn, 'characters', {
        work_id: workId, name: c.name, identity: c.identity || '', appearance: c.appearance || '',
        personality: c.personality || '', background: c.background || '', status: c.status || '',
        avatar_color: '#6366f1', mes_example: c.mes_example || '', tags: c.tags || '',
        system_prompt: c.system_prompt || '', aliases: c.aliases || '',
      }));
      insertedChars += 1;
    }

    const findRel = dbConn.prepare('SELECT id FROM character_relations WHERE work_id = ? AND from_character_id = ? AND to_character_id = ?');
    for (const r of payload.relations) {
      const fromId = charIdMap.get(r.from);
      const toId = charIdMap.get(r.to);
      if (fromId && toId && !findRel.get(workId, fromId, toId)) {
        insertRowSql(dbConn, 'character_relations', {
          work_id: workId, from_character_id: fromId, to_character_id: toId,
          relation: r.relation, description: r.description,
        });
      }
    }

    const chIdMap = new Map();
    const updBp = dbConn.prepare('UPDATE chapters SET blueprint_json = ? WHERE id = ?');
    for (const row of dbConn.prepare('SELECT id, position, blueprint_json FROM chapters WHERE work_id = ?').all(workId)) {
      const num = Number(row.position) + 1;
      chIdMap.set(num, row.id);
      if (!String(row.blueprint_json || '').trim()) {
        const chSeed = payload.chapters.find((c) => c.num === num);
        if (chSeed?.blueprintJson) {
          updBp.run(chSeed.blueprintJson, row.id);
          insertedBlueprints += 1;
        }
      }
    }

    const findEv = dbConn.prepare('SELECT id FROM story_events WHERE work_id = ? AND dedup_key = ?');
    for (const ev of payload.events) {
      const dkey = `ny-ev-ch${ev.chNum}-${ev.kind}`;
      if (findEv.get(workId, dkey)) continue;
      const chId = chIdMap.get(ev.chNum) ?? null;
      const evId = insertRowSql(dbConn, 'story_events', {
        work_id: workId, chapter_id: chId, kind: ev.kind, summary: ev.summary,
        payload: JSON.stringify(ev.payload || {}),
        foreshadow_status: ev.kind === 'foreshadow' ? 'open' : '',
        dedup_key: dkey,
      });
      insertRowSql(dbConn, 'story_timeline_entries', {
        work_id: workId, chapter_id: chId, event_id: evId,
        chapter_index: Math.max(0, ev.chNum - 1), scene_index: 0, seq: ev.chNum,
        story_time: `KL-${ev.chNum <= 20 ? 1 : 2}+ (Ch.${ev.chNum})`,
        kind: ev.kind, label: ev.summary.slice(0, 120),
        payload: JSON.stringify(ev.payload || {}), source: 'namuyen_ssot',
      });
      insertedEvents += 1;
    }

    const findFact = dbConn.prepare('SELECT id FROM story_facts WHERE work_id = ? AND dedup_key = ?');
    for (const f of payload.facts) {
      const dkey = `ny-fact-${f.chNum}-${f.subject}-${f.predicate}`;
      if (findFact.get(workId, dkey)) continue;
      insertRowSql(dbConn, 'story_facts', {
        work_id: workId, chapter_id: chIdMap.get(f.chNum) ?? null,
        subject: f.subject, predicate: f.predicate, value: f.value,
        scope: 'CANON_KNOWLEDGE', state: 'known', status: 'established',
        effective_from: f.chNum - 1, story_time: f.storyTime, dedup_key: dkey,
      });
      insertedFacts += 1;
    }

    const findKnow = dbConn.prepare('SELECT id FROM character_knowledge WHERE work_id = ? AND character_id = ? AND fact_key = ?');
    for (const k of payload.knowledge) {
      const cId = charIdMap.get(k.charName);
      if (!cId || findKnow.get(workId, cId, k.factKey)) continue;
      insertRowSql(dbConn, 'character_knowledge', {
        work_id: workId, character_id: cId, fact_key: k.factKey, state: k.state,
        learned_chapter_id: chIdMap.get(k.chNum) ?? null,
        learned_chapter_index: Math.max(0, k.chNum - 1),
        story_time: k.storyTime, source: 'namuyen_ssot', note: k.note,
      });
      insertedKnowledge += 1;
    }

    const memRow = dbConn.prepare('SELECT id FROM story_memories WHERE work_id = ? ORDER BY id DESC LIMIT 1').get(workId);
    if (memRow) {
      dbConn.prepare("UPDATE story_memories SET summary = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
        .run(payload.memorySummary, memRow.id);
    } else {
      insertRowSql(dbConn, 'story_memories', { work_id: workId, summary: payload.memorySummary });
    }
  });

  return {
    ok: true,
    work_id: workId,
    world_entries_total: payload.worldEntries.length,
    world_entries_updated: updatedWorld,
    world_entries_inserted: insertedWorld,
    terms_inserted: insertedTerms,
    characters_inserted: insertedChars,
    blueprints_filled: insertedBlueprints,
    events_inserted: insertedEvents,
    facts_inserted: insertedFacts,
    knowledge_inserted: insertedKnowledge,
  };
}

const translateLintMsg = (s) => String(s || '')
  .replace(/篇幅超上限：本章\s*(\d+)\s*字（[^）]*），上限\s*(\d+)\s*字（[^）]*）。?/g, 'Vượt trần độ dài: chương này $1 chữ, giới hạn tối đa $2 chữ.')
  .replace(/剧情线《([^》]+)》已连续\s*(\d+)\s*章没有推进（最近一次推进在第\s*(\d+)\s*章，当前第\s*(\d+)\s*章；阈值\s*(\d+)\s*章）。?/g, 'Tuyến «$1» đã $2 chương liên tiếp chưa tiến triển (gần nhất Chương $3, hiện tại Chương $4; ngưỡng $5 chương).')
  .replace('先砍重复盘算与内心独白，再补外部事件；砍完再跑一次本预检。', 'Cắt bớt độc thoại lặp và bổ sung sự kiện bên ngoài rồi kiểm tra lại.')
  .replace('要么在这一章给它一个推进点，要么把它标为"这是故意的"（豁免会记住，不再重复报）。', 'Bổ sung tiến triển tuyến này hoặc đánh dấu miễn trừ.');

export function lintNamUyen({ dbConn = db } = {}) {
  const work = findNamUyenWork(dbConn);
  if (!work) return { ok: false, reason: `Không tìm thấy "${NAMUYEN_WORK_TITLE}" trong DB.` };
  const deps = {
    all: (sql, ...p) => dbConn.prepare(sql).all(...p),
    get: (sql, ...p) => dbConn.prepare(sql).get(...p),
  };
  const written = dbConn.prepare("SELECT id, title, position, content FROM chapters WHERE work_id = ? AND LENGTH(TRIM(COALESCE(content,''))) > 0 ORDER BY position ASC").all(work.id);
  const reports = [];
  let warningTotal = 0;
  for (const ch of written) {
    const g = computeContinuityGuard(deps, { workId: work.id, chapterId: ch.id });
    const hits = (g.ok ? g.result.findings : []).map((h) => ({
      ...h,
      message: translateLintMsg(h.message),
      suggestion: translateLintMsg(h.suggestion),
    }));
    const warns = hits.filter((h) => h.severity === 'warning' || h.severity === 'critical');
    warningTotal += warns.length;
    reports.push({
      chNum: Number(ch.position) + 1,
      title: ch.title,
      words: g.ok ? g.result.checked.plainLength : 0,
      warnings: warns,
      infos: hits.filter((h) => h.severity === 'info'),
    });
  }
  return { ok: warningTotal === 0, work_id: work.id, checked_chapters: written.length, warning_total: warningTotal, reports };
}

// ---------- CLI Entry ----------

function parseArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const cmd = process.argv[2] || 'help';
  const root = parseArg('--src', parseArg('--dst', parseArg('--root', DEFAULT_SOURCE_ROOT)));
  const force = process.argv.includes('--force');
  const dryRun = process.argv.includes('--dry-run');

  if (cmd === 'import') {
    const res = importNamUyen({ srcDir: root, force, dryRun });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (cmd === 'export') {
    const from = Number(parseArg('--from', '1'));
    const to = Number(parseArg('--to', '2000'));
    const res = exportNamUyen({ dstDir: root, from, to, dryRun });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (cmd === 'sync') {
    const res = syncNamUyen({ rootDir: root, dryRun });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (cmd === 'push-world') {
    const res = pushNamUyenWorld({ srcDir: root });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (cmd === 'lint') {
    const res = lintNamUyen();
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else {
    console.log('Lệnh: node namuyen-bridge.mjs <import|export|sync|push-world|lint> [--src|--dst|--root PATH] [--force] [--dry-run]');
  }
}
