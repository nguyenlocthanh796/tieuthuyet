/**
 * namuyen-guard.mjs — Kiểm tra quy luật thế giới Nam Uyên (tách độc lập, không đụng logic tiếng Trung gốc).
 * Quy tắc tham chiếu SSOT: d:\tieuthuyet\world_database\20_writing_rules.md + canon_ssot.json.
 */

export function isNamUyenWork(work = {}) {
  const hay = `${work?.title || ''} ${work?.story_structure || ''} ${work?.description || ''}`.toLowerCase();
  return hay.includes('nam uyên') || hay.includes('nam khê') || hay.includes('kl-1..kl-200');
}

function excerptAround(text, idx, len = 64) {
  const start = Math.max(0, idx - 24);
  const end = Math.min(text.length, idx + len + 24);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

function hasNegativeNear(text, idx, negRe) {
  const ctx = text.slice(Math.max(0, idx - 48), Math.min(text.length, idx + 48));
  return negRe.test(ctx);
}

/**
 * Chạy các rào chắn cứng Nam Uyên trên 1 chương (`chapterPosition` là 0-based: Ch.1 => 0).
 */
export function checkNamUyenRules({ chapter = {}, text = '' } = {}) {
  const plain = String(text ?? '').trim();
  if (!plain) return [];
  const pos = Number(chapter?.position);
  if (!Number.isFinite(pos) || pos < 0) return [];
  const chNum = pos + 1;
  const entityId = `chapter:${chapter.id ?? chNum}`;
  const out = [];

  const pushHit = (ruleId, severity, idx, message, suggestion) => {
    out.push({
      severity,
      category: `namuyen_${ruleId}`,
      entity_id: entityId,
      chapter: pos,
      message,
      suggestion,
      evidence: { chNum, excerpt: excerptAround(plain, idx) },
    });
  };

  // 1) CON-09: Tiền Kỷ 1 (Ch. 1–7) chưa tách được muối trắng tinh / NaCl / dư dả muối
  if (chNum <= 7) {
    const saltRe = /(?<![\p{L}\d_])(muối\s+trắng|muối\s+tinh|nacl|muối\s+lọc)(?![\p{L}\d_])/giu;
    const negSalt = /không\s+có|chẳng\s+(?:đào|có)|hết\s+sạch|cạn\s+sạch|thiếu\s+muối|vét\s+(?:đáy\s+)?hũ/iu;
    for (const m of plain.matchAll(saltRe)) {
      if (hasNegativeNear(plain, m.index, negSalt)) continue;
      pushHit('salt_lock', 'warning', m.index,
        `Ch.${chNum} (Ch.1–7) vi phạm khóa muối CON-09: xuất hiện "${m[0]}".`,
        'Trước Ch.8 dân ấp chỉ ăn nhạt, tro rơm hoặc vét muối quan thô đáy hũ.');
      break;
    }
  }

  // 2) Ch. 1–85: 0 gram sắt mới trong xây dựng / nông cụ dân dụng
  if (chNum < 86) {
    const ironRe = /(?<![\p{L}\d_])(sắt\s+rèn|gang\s+thép|lưỡi\s+cày\s+sắt|cuốc\s+sắt|rìu\s+sắt|nồi\s+sắt|lò\s+cao\s+luyện\s+thép)(?![\p{L}\d_])/giu;
    const negIron = /0\s*(?:gram|g)\s*sắt|không\s+(?:có\s+|dùng\s+|tốn\s+(?:một\s+|1\s+)?(?:tấc|gram|g)\s+)?sắt|chẳng\s+đào\s+đâu\s+ra|thiếu\s+sắt|không\s+sắt|cấm\s+sắt|diêm\s+thiết|quý\s+(?:chẳng\s+)?kém\s+vàng|ngang\s+vàng|khan\s+hiếm/iu;
    for (const m of plain.matchAll(ironRe)) {
      if (hasNegativeNear(plain, m.index, negIron)) continue;
      pushHit('iron_lock', 'warning', m.index,
        `Ch.${chNum} (trước Ch.86) vi phạm khóa Diêm Thiết: nhắc tới "${m[0]}".`,
        'Dân dụng Kỷ 1 chỉ dùng gỗ, tre, đá và mảnh đồng thau phế liệu.');
      break;
    }
  }

  // 3) Vật liệu viết & Đơn vị đo chuẩn theo chương
  if (chNum < 35) {
    const m = plain.match(/(?<![\p{L}\d_])giấy\s+tre(?![\p{L}\d_])/iu);
    if (m) {
      pushHit('paper_lock', 'warning', m.index,
        `Ch.${chNum} (trước Ch.35) chưa có "${m[0]}".`,
        'Dùng khay cát, bảng đá phiến phấn vôi, thẻ tre/gỗ hoặc giấy gai thô.');
    }
  }
  if (chNum < 30) {
    const m = plain.match(/(?<![\p{L}\d_])(xích\s+chuẩn|cân\s+chuẩn)(?![\p{L}\d_])/iu);
    if (m) {
      pushHit('unit_lock', 'warning', m.index,
        `Ch.${chNum} (trước Ch.30) dùng sớm danh xưng đo lường "${m[0]}".`,
        'Trước Ch.30 dùng xích/thước gỗ mộc, bình chia vạch hoặc quả cân đồng quan ty.');
    }
  }

  // 4) Không lọt tri thức Vân Dao / tu tiên trước Ch. 20 và cấm thuật ngữ tu tiên/hệ thống game mọi chương
  if (chNum < 20) {
    const m = plain.match(/(?<![\p{L}\d_])Vân\s+Dao(?![\p{L}\d_])/u);
    if (m) {
      pushHit('vandaolock', 'warning', m.index,
        `Ch.${chNum} (trước Ch.20) lộ tên "Vân Dao" trước đêm trọng sinh Cuối Đông KL-1.`,
        'Ch.1–19 chỉ gọi Tam Công Chúa Thiệu Thanh Huyên (nguyên bản).');
    }
  }

  const forbiddenTropes = /(?<![\p{L}\d_])(linh\s+khí|đan\s+điền|nguyên\s+anh|trúc\s+cơ|kim\s+đan|\[?\s*hệ\s+thống\s*\]?\s*(?:nhắc|giao\s+nhiệm\s+vụ|bảng\s+thuộc\s+tính)|kilômét|kilôgam|centimét)(?![\p{L}\d_])/iu;
  const tropeHit = plain.match(forbiddenTropes);
  if (tropeHit && !hasNegativeNear(plain, tropeHit.index, /không\s+có\s+linh\s+khí|mất\s+(?:sạch\s+)?linh\s+khí/iu)) {
    pushHit('forbidden_trope', 'warning', tropeHit.index,
      `Ch.${chNum} xuất hiện từ cấm/lọt hệ thống hoặc đơn vị hiện đại "${tropeHit[0]}".`,
      'Không dùng thuật ngữ tu tiên ra ngoài, không hệ thống game, không dùng mét/kg hiện đại trong thoại.');
  }

  // 5) Khóa cây trồng Tân Thế Giới trước Kỷ 5 (Ch. 1181)
  if (chNum < 1181) {
    const crops = /(?<![\p{L}\d_])(khoai\s+tây|khoai\s+lang|cà\s+chua|đậu\s+phộng|cây\s+ngô|bắp\s+ngô|trái\s+ớt|quả\s+ớt|cao\s+su)(?![\p{L}\d_])/iu;
    const cropHit = plain.match(crops);
    if (cropHit) {
      pushHit('newworld_crop', 'warning', cropHit.index,
        `Ch.${chNum} (Kỷ 1–4, trước Ch.1181) xuất hiện cây trồng Tân Thế Giới "${cropHit[0]}".`,
        'Ngô, khoai tây, ớt, cà chua, cao su chỉ nhập về từ Kỷ 5 (Ch.1181+).');
    }
  }

  // 6) Khóa công nghệ vượt kỷ
  const eraGates = [
    { minCh: 261, label: 'Kỷ 2', re: /(?<![\p{L}\d_])(lò\s+cao\s+luyện\s+thép|la\s+bàn\s+từ\s+tính|tàu\s+buồm\s+3\s+cột)(?![\p{L}\d_])/iu },
    { minCh: 541, label: 'Kỷ 3', re: /(?<![\p{L}\d_])(thuốc\s+súng|đại\s+bác|tiền\s+giấy\s+bảo\s+chứng|in\s+chữ\s+rời)(?![\p{L}\d_])/iu },
    { minCh: 851, label: 'Kỷ 4', re: /(?<![\p{L}\d_])(động\s+cơ\s+hơi\s+nước|đường\s+sắt|tàu\s+hỏa|đầu\s+máy\s+hơi\s+nước)(?![\p{L}\d_])/iu },
    { minCh: 1481, label: 'Kỷ 6', re: /(?<![\p{L}\d_])(điện\s+báo|máy\s+bay|bê\s+tông\s+cốt\s+thép|thiết\s+giáp\s+hạm|động\s+cơ\s+đốt\s+trong)(?![\p{L}\d_])/iu },
    { minCh: 1751, label: 'Kỷ 7', re: /(?<![\p{L}\d_])(bom\s+hạt\s+nhân|lò\s+(?:điện|phản\s+ứng)\s+hạt\s+nhân|máy\s+ly\s+tâm|uranium)(?![\p{L}\d_])/iu },
  ];
  for (const g of eraGates) {
    if (chNum < g.minCh) {
      const m = plain.match(g.re);
      if (m) {
        pushHit('tech_anachronism', 'warning', m.index,
          `Ch.${chNum} (chưa tới ${g.label} Ch.${g.minCh}+) nhắc tới công nghệ "${m[0]}".`,
          `Kiểm tra lại thứ tự mở khóa trong 08_technology.md / canon_ssot.json.`);
        break;
      }
    }
  }

  // 7) Khóa chức vụ Trình Bưu sau Ch.10
  if (chNum > 10 && chNum <= 40) {
    const m = plain.match(/quản\s+(?:sự|ấp)\s+Trình\s+Bưu/iu);
    if (m && !hasNegativeNear(plain, m.index, /cựu|bị\s+tước|mất\s+chức|trước\s+kia|từng/iu)) {
      pushHit('timeline_trinh_buu', 'info', m.index,
        `Ch.${chNum} vẫn gọi đương chức "quản sự/ấp Trình Bưu" (đã mất chức ở Ch.10).`,
        'Dùng "cựu quản ấp Trình Bưu" hoặc xác nhận bối cảnh hồi tưởng.');
    }
  }

  return out;
}
