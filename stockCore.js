/**
 * stock.js — ระบบสต็อก (รอบ 16) กติกาทั้งหมดแบบ pure (ไม่อ่าน/เขียนชีตเอง)
 *
 *   ข้อมูลอยู่ในไฟล์ใบกำกับที่เดียว (ใช้กับทั้งใบกำกับและใบเงินสด):
 *     แท็บ "ความเคลื่อนไหวสต็อก" (stock_moves) = ประวัติทุกรายการ ห้ามลบ — ยอดจริงคำนวณจากแท็บนี้ได้เสมอ (stockBalancesFromMoves)
 *     แท็บ "รายการ" คอลัมน์ "คงเหลือ" + "เริ่มนับสต็อก" (product_stock) = ยอดล่าสุดเก็บไว้ให้อ่านเร็ว / "เริ่มนับสต็อก" ว่าง = ไม่ติดตาม
 *   เริ่มนับเมื่อมี "ยอดเริ่มต้น" (นับสต็อกครั้งแรก) / บิลที่ออกหลังเวลาเริ่มนับเท่านั้นที่ถูกหัก (เทียบเวลาที่ออก created_at ไม่ใช่วันที่บิล)
 *   ออกบิลจริง → หักทุกบรรทัด (รวมของแถม) / บิลทดสอบ 0000 ไม่หัก / ยกเลิก → คืน (รายการใหม่) เฉพาะที่เคยหักจริง
 *   1 บิลหัก 1 สินค้าได้ครั้งเดียว (อ้างอิง + บาร์โค้ด) → ตามแก้ (stockSyncPlan) รันซ้ำกี่ครั้งก็ไม่หักเกิน / ติดลบได้
 *   จำนวนเป็นจำนวนหน่วยของสินค้า (สินค้าละ 1 หน่วย โกดังเดียว) ปัดทศนิยม 3 ตำแหน่ง
 *
 * ใช้ได้ทั้ง Node (test), เบราว์เซอร์ (liff-site/stockCore.js) และ Apps Script (gas/stockCore.gs) — สำเนาตรงตัวทุกไฟล์
 * ทุกชื่อระดับบนสุดขึ้นต้นด้วย stock / STOCK (Apps Script ใช้ global scope ร่วมกันทุกไฟล์ — Store.gs ใช้ store) / ระบบจำลองไม่ใช้ไฟล์นี้
 */

if (typeof require === 'function' && typeof module !== 'undefined') {
  var cashDocParse = require('./cashDoc').cashDocParse;
  var taxItemOwners = require('./invoice').taxItemOwners;
}

/** ประเภทของรายการ (ค่าในคอลัมน์ "ประเภท") */
var STOCK_KIND = {
  open: 'ยอดเริ่มต้น',
  sale: 'ขาย',
  ret: 'คืนจากยกเลิก',
  in: 'ของเข้า',
  out: 'ของออก (ไม่มีบิล)',
  count: 'แก้ยอดตามที่นับ'
};
/** รอบ 18: ชื่อประเภทเดิมในชีต (รอบ 16) → ชื่อปัจจุบัน (แถวเก่าในแท็บความเคลื่อนไหวยังอ่านได้ — ไม่แก้แถวเดิม) */
var STOCK_KIND_OLD = { 'รับเข้า': 'ของเข้า', 'หักออก': 'ของออก (ไม่มีบิล)', 'นับสต็อก': 'แก้ยอดตามที่นับ' };
var STOCK_LOW_DEFAULT = 10;  // ใกล้หมดเมื่อเหลือไม่เกินเท่านี้ (แท็บตั้งค่า stock_low_threshold)
var STOCK_MAX_LINES = 50;    // ของเข้า / ของออก / แก้ยอดตามที่นับ ได้ครั้งละไม่เกินกี่สินค้า
var STOCK_MAX_QTY = 1000000; // จำนวนต่อบรรทัดไม่เกินเท่านี้ (กันพิมพ์เกิน)
var STOCK_TEXT_MAX = 200;    // เหตุผล / หมายเหตุ
/** รอบ 21: ใบกำกับประเภทนี้ไม่หัก/ไม่คืนสต็อก (ใบที่ 2 ของการขายเดียวกัน — ของออกไปแล้วตอนออกใบกำกับภาษี/ใบส่งสินค้า) */
var STOCK_NO_DEDUCT_DOC_TYPE = 'ใบเสร็จรับเงิน';

/** บิลนี้หักสต็อกไหม — ใบกำกับประเภท "ใบเสร็จรับเงิน" ไม่หัก / ใบกำกับภาษี/ใบส่งสินค้า และใบเงินสด หักตามปกติ */
function stockDeducts(kind, docType) {
  return !(kind === 'tax' && stockText(docType) === STOCK_NO_DEDUCT_DOC_TYPE);
}

function stockText(v) {
  return v === undefined || v === null ? '' : String(v).trim();
}

/** ชื่อประเภทสำหรับแสดง (ชื่อเดิมของรอบ 16 → ชื่อปัจจุบัน) */
function stockKindText(v) {
  var k = stockText(v);
  return STOCK_KIND_OLD[k] || k;
}

function stockRound(n) {
  return Math.round(Number(n) * 1000) / 1000;
}

/**
 * รอบ 22–23: ค่าในช่อง "เตือนเมื่อเหลือ" ของสินค้า → ตัวเลข ≥ 0 / ว่าง หรืออ่านไม่ได้ → null (ไม่เตือน)
 * รอบ 23: ไม่มีค่ากลางแล้ว (stock_low_threshold ไม่อ่าน) — 0 = เตือนเมื่อของหมด
 */
function stockAlertValue(v) {
  var s = stockText(v);
  if (s === '') return null;
  var n = Number(s);
  return isFinite(n) && n >= 0 ? stockRound(n) : null;
}

/** ช่อง "เริ่มนับสต็อก" ไม่ว่าง = ติดตามสต็อกสินค้านี้ */
function stockTracked(p) {
  return !!p && stockText(p.stock_since) !== '';
}

/** ค่าในช่อง "อ้างอิง": ประเภทบิล + เลขที่ เช่น "ใบกำกับภาษี 1705" / "ใบเงินสด 1069-15" ('cash' / อื่น ๆ = ใบกำกับ) */
/**
 * อ้างอิงของบิลในแท็บความเคลื่อนไหว
 * รอบ 24: ใบกำกับเลขที่ซ้ำได้ถ้าคนละประเภท → ใบเสร็จรับเงิน = "ใบเสร็จรับเงิน N" (ไม่หักสต็อกอยู่แล้ว) / ประเภทอื่น = "ใบกำกับภาษี N" เหมือนเดิม
 * (แถวเดิมในชีตไม่ต้องแก้ — ประเภทที่หักสต็อกได้มีประเภทเดียวตามค่าเริ่มต้น จึงไม่ชนกัน)
 */
function stockRef(kind, docNo, docType) {
  if (kind === 'cash') {
    var p = cashDocParse(docNo);
    return 'ใบเงินสด ' + (p ? p.text : stockText(docNo));
  }
  return (stockText(docType) === STOCK_NO_DEDUCT_DOC_TYPE ? STOCK_NO_DEDUCT_DOC_TYPE : 'ใบกำกับภาษี') + ' ' + Number(docNo);
}

/** ค่าเกณฑ์ใกล้หมดจากแท็บตั้งค่า (ไม่มี / ไม่ใช่ตัวเลข ≥ 0 → 10) */
function stockLowThreshold(config) {
  var n = Number(config && config.stock_low_threshold);
  return config && stockText(config.stock_low_threshold) !== '' && isFinite(n) && n >= 0 ? n : STOCK_LOW_DEFAULT;
}

/**
 * สถานะยอด: 'neg' ติดลบ / 'low' ใกล้หมด (≤ "เตือนเมื่อเหลือ" ของสินค้านั้น) / 'ok' / 'off' ยังไม่ติดตาม
 * รอบ 23: ช่อง "เตือนเมื่อเหลือ" ว่าง = ไม่เตือน (ไม่มีค่ากลาง) / 0 = เตือนเมื่อหมด / ติดลบเตือนเสมอ
 */
function stockLevel(p) {
  if (!stockTracked(p)) return 'off';
  var q = Number(p.stock_qty) || 0;
  if (q < 0) return 'neg'; // ติดลบ = ยอดผิด เตือนเสมอ
  var alert = stockAlertValue(p.low_alert);
  return alert !== null && q <= alert ? 'low' : 'ok';
}

/**
 * แถวของแท็บรายการ (products + product_stock) → สินค้าพร้อมยอด { barcode, name, unit, active, tracked, qty, since }
 * @param {object[]} products แถว products (ชื่อ หน่วย สถานะ)
 * @param {object[]} stockRows แถว product_stock (barcode, stock_qty, stock_since)
 */
function stockProducts(products, stockRows) {
  var byBc = {};
  // รอบ 25: บาร์โค้ดซ้ำหลายแถว → ใช้แถวแรก (ตรงกับแถวที่ Store.gs เขียนยอด) — เดิมใช้แถวสุดท้าย สินค้าจึงดูเหมือนยังไม่เริ่มนับ แล้วถูกตั้งยอดเริ่มต้นซ้ำ
  (stockRows || []).forEach(function (r) { var bc = stockText(r.barcode); if (bc && !byBc[bc]) byBc[bc] = r; });
  return (products || []).filter(function (p) { return stockText(p.barcode) !== ''; }).map(function (p) {
    var bc = stockText(p.barcode);
    var s = byBc[bc] || {};
    var tracked = stockTracked(s);
    return {
      barcode: bc, name: stockText(p.name), unit: stockText(p.unit), active: p.active !== false,
      tracked: tracked, qty: tracked ? stockRound(Number(s.stock_qty) || 0) : 0, since: tracked ? stockText(s.stock_since) : '',
      lowAlert: stockAlertValue(s.low_alert), // รอบ 22: null = ไม่เตือน (รอบ 23)
      brand: stockText(p.brand) // รอบ 39: ยี่ห้อ/หมวด ('' = ไม่ระบุ)
    };
  });
}

/** จำนวนรวมต่อบาร์โค้ดของรายการในบิล (รวมของแถม / บรรทัดสินค้าเดียวกันหลายบรรทัดรวมกัน) — ลำดับตามที่พบครั้งแรก */
function stockSaleLines(items) {
  var out = [];
  var at = {};
  (items || []).forEach(function (it) {
    var bc = stockText(it.barcode);
    var q = Number(it.qty);
    if (!bc || !isFinite(q) || q === 0) return;
    if (at[bc] === undefined) { at[bc] = out.length; out.push({ barcode: bc, name: stockText(it.name), qty: 0 }); }
    out[at[bc]].qty = stockRound(out[at[bc]].qty + q);
  });
  return out;
}

/**
 * คำเตือน "สต็อกไม่พอ" ของบิลที่กำลังจะออก (ไม่ block — ออกบิลได้ ยอดติดลบได้)
 * @param {object[]} items รายการในบิล (barcode, qty)
 * @param {object} stock { barcode: { qty, tracked, name, unit } }
 * @returns {string[]}
 */
function stockShortages(items, stock) {
  var out = [];
  stockSaleLines(items).forEach(function (l) {
    var s = stock && stock[l.barcode];
    if (!s || !s.tracked) return;
    var after = stockRound((Number(s.qty) || 0) - l.qty);
    if (after < 0) {
      out.push((s.name || l.name || l.barcode) + ': คงเหลือ ' + stockRound(s.qty) + ' ' + (s.unit || '') + ' หลังออกบิลนี้เหลือ ' + after);
    }
  });
  return out;
}

/**
 * รายการหักสต็อกของบิลที่เพิ่งบันทึก (เฉพาะสินค้าที่ติดตาม และเริ่มนับก่อนเวลาที่ออกบิล)
 * @param {object} o { items, stock: {bc: {qty, since, tracked}}, ref, at (เวลาที่ออก = created_at), by, kind?, docType? }
 *   รอบ 21: kind 'tax' + docType "ใบเสร็จรับเงิน" → ไม่หัก (stockDeducts)
 * @returns {{moves: object[], balances: {bc: qty}}} moves พร้อม "คงเหลือหลังรายการ" (balance)
 */
function stockPlanSale(o) {
  var moves = [];
  var balances = {};
  if (o.kind && !stockDeducts(o.kind, o.docType)) return { moves: moves, balances: balances };
  stockSaleLines(o.items).forEach(function (l) {
    var s = o.stock && o.stock[l.barcode];
    if (!s || !s.tracked || !(stockText(s.since) <= stockText(o.at))) return;
    var cur = balances[l.barcode] !== undefined ? balances[l.barcode] : Number(s.qty) || 0;
    var bal = stockRound(cur - l.qty);
    balances[l.barcode] = bal;
    moves.push({ at: o.at, barcode: l.barcode, name: s.name || l.name, kind: STOCK_KIND.sale, qty: -l.qty, balance: bal, ref: o.ref, reason: '', by: o.by || '', request_id: '' });
  });
  return { moves: moves, balances: balances };
}

/**
 * รายการคืนสต็อกของบิลที่ยกเลิก — คืนเท่าที่เคยหักจริง (รายการ "ขาย" ของอ้างอิงนี้) และยังไม่เคยคืน
 * @param {object} o { ref, moves (ทั้งแท็บ หรืออย่างน้อยของอ้างอิงนี้), stock: {bc: {qty}}, at, by }
 */
function stockPlanReturn(o) {
  var sold = {};
  var back = {};
  (o.moves || []).forEach(function (m) {
    if (stockText(m.ref) !== o.ref) return;
    var bc = stockText(m.barcode);
    var q = Number(m.qty) || 0;
    if (stockText(m.kind) === STOCK_KIND.sale) sold[bc] = stockRound((sold[bc] || 0) - q);
    if (stockText(m.kind) === STOCK_KIND.ret) back[bc] = stockRound((back[bc] || 0) + q);
  });
  var moves = [];
  var balances = {};
  Object.keys(sold).forEach(function (bc) {
    var q = stockRound(sold[bc] - (back[bc] || 0));
    if (q <= 0) return;
    var s = (o.stock && o.stock[bc]) || {};
    var cur = balances[bc] !== undefined ? balances[bc] : Number(s.qty) || 0;
    var bal = stockRound(cur + q);
    balances[bc] = bal;
    var name = s.name || '';
    if (!name) (o.moves || []).forEach(function (m) { if (stockText(m.barcode) === bc && stockText(m.name)) name = stockText(m.name); });
    moves.push({ at: o.at, barcode: bc, name: name, kind: STOCK_KIND.ret, qty: q, balance: bal, ref: o.ref, reason: '', by: o.by || '', request_id: '' });
  });
  return { moves: moves, balances: balances };
}

/**
 * รับเข้า / หักออก / นับสต็อก (หลายสินค้าในครั้งเดียว) — ตรวจข้อมูล + สร้างรายการ
 * @param {object} o {
 *   kind: 'in' | 'out' | 'count', lines: [{ barcode, qty }] (นับสต็อก: qty = ยอดที่นับได้),
 *   reason, stock: {bc: {qty, tracked, name}}, at, by, requestId
 * }
 *   รับเข้า: จำนวน > 0 / หักออก: จำนวน > 0 + ต้องมีหมายเหตุ / ทั้งสองแบบใช้กับสินค้าที่เริ่มนับแล้วเท่านั้น
 *   นับสต็อก: ยอดที่นับได้ ≥ 0 — สินค้าที่ยังไม่เริ่มนับ = "ยอดเริ่มต้น" (ไม่ต้องมีเหตุผล) / เริ่มนับแล้ว = บันทึกส่วนต่าง (มีส่วนต่าง → ต้องมีเหตุผล)
 * @returns {{errors: string[], moves: object[], balances: {bc: qty}, opened: string[], same: string[]}} opened = บาร์โค้ดที่เริ่มนับครั้งนี้ / same = นับแล้วตรงกับระบบ
 */
function stockPlanManual(o) {
  var errors = [];
  var moves = [];
  var balances = {};
  var opened = [];
  var same = [];
  var reason = stockText(o.reason);
  var lines = Array.isArray(o.lines) ? o.lines : [];
  if (['in', 'out', 'count'].indexOf(o.kind) < 0) return { errors: ['ไม่รู้จักรายการนี้'], moves: [], balances: {}, opened: [], same: [] };
  if (!lines.length) errors.push('กรุณาเลือกสินค้าอย่างน้อย 1 รายการ');
  if (lines.length > STOCK_MAX_LINES) errors.push('บันทึกได้ครั้งละไม่เกิน ' + STOCK_MAX_LINES + ' รายการ');
  if (reason.length > STOCK_TEXT_MAX) errors.push('หมายเหตุยาวเกิน ' + STOCK_TEXT_MAX + ' ตัวอักษร');
  if (o.kind === 'out' && !reason) errors.push('กรุณาใส่หมายเหตุว่าของออกเพราะอะไร');
  var seen = {};
  var needReason = false;
  lines.forEach(function (l, i) {
    var bc = stockText(l && l.barcode);
    var s = o.stock && o.stock[bc];
    var label = s && s.name ? s.name : 'รายการที่ ' + (i + 1);
    if (!bc || !s) { errors.push('รายการที่ ' + (i + 1) + ': ไม่พบสินค้านี้'); return; }
    if (seen[bc]) { errors.push(label + ': เลือกซ้ำ'); return; }
    seen[bc] = true;
    var raw = l.qty;
    var q = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*-?[0-9]+(\.[0-9]+)?\s*$/.test(raw) ? Number(raw) : NaN;
    if (!isFinite(q)) { errors.push(label + ': กรุณาใส่จำนวนเป็นตัวเลข'); return; }
    q = stockRound(q);
    if (Math.abs(q) > STOCK_MAX_QTY) { errors.push(label + ': จำนวนมากเกินไป'); return; }
    var cur = Number(s.qty) || 0;
    if (o.kind === 'count') {
      if (q < 0) { errors.push(label + ': ยอดที่นับได้ต้องไม่ติดลบ'); return; }
      if (!s.tracked) {
        opened.push(bc);
        balances[bc] = q;
        moves.push({ kind: STOCK_KIND.open, barcode: bc, name: s.name, qty: q, balance: q });
        return;
      }
      var diff = stockRound(q - cur);
      if (diff === 0) { same.push(bc); return; }
      needReason = true;
      balances[bc] = q;
      moves.push({ kind: STOCK_KIND.count, barcode: bc, name: s.name, qty: diff, balance: q, note: 'นับได้ ' + q + ' (ระบบมี ' + stockRound(cur) + ')' });
      return;
    }
    if (!s.tracked) { errors.push(label + ': ยังไม่เริ่มนับสต็อก กด "แก้ยอดตามที่นับ" ใส่ยอดเริ่มต้นก่อน'); return; }
    if (!(q > 0)) { errors.push(label + ': จำนวนต้องมากกว่า 0'); return; }
    var signed = o.kind === 'in' ? q : -q;
    var bal = stockRound(cur + signed);
    balances[bc] = bal;
    moves.push({ kind: o.kind === 'in' ? STOCK_KIND.in : STOCK_KIND.out, barcode: bc, name: s.name, qty: signed, balance: bal });
  });
  if (o.kind === 'count' && needReason && !reason) errors.push('ยอดที่นับได้ไม่ตรงกับระบบ กรุณาใส่เหตุผล');
  if (errors.length) return { errors: errors, moves: [], balances: {}, opened: [], same: [] };
  moves = moves.map(function (m) {
    var why = m.note ? m.note + (reason ? ' · ' + reason : '') : reason;
    return { at: o.at, barcode: m.barcode, name: m.name, kind: m.kind, qty: m.qty, balance: m.balance, ref: '', reason: why, by: o.by || '', request_id: o.requestId || '' };
  });
  return { errors: [], moves: moves, balances: balances, opened: opened, same: same };
}

/**
 * รอบ 63: รายการนี้สร้างล็อตต้นทุนใหม่ไหม (ต้องมีต้นทุนต่อหน่วย) — ของเข้า / ยอดเริ่มต้นที่มากกว่า 0 / แก้ยอดตามที่นับแบบเพิ่ม
 * แก้ยอดแบบลด / ของออก / ขาย / คืนจากยกเลิก ไม่ต้องมี
 */
function stockCostNeeded(m) {
  if (!m) return false;
  var kind = stockKindText(m.kind);
  var q = Number(m.qty) || 0;
  return (kind === STOCK_KIND.in || kind === STOCK_KIND.open || kind === STOCK_KIND.count) && q > 0;
}

/**
 * รอบ 63: ตรวจต้นทุนต่อหน่วยของรายการที่สร้างล็อตใหม่ (หน้าเว็บ + Apps Script ใช้ตัวเดียวกัน)
 * @param {object[]} moves ผลของ stockPlanManual / lines ที่ส่งมา ([{barcode, cost}] cost = บาท) / stock = {barcode: {name}}
 * @returns {string[]} ข้อความ (ว่าง = ผ่าน) — ต้องเป็นตัวเลขบาทมากกว่า 0 ทศนิยมไม่เกิน 2 ตำแหน่ง
 */
function stockCostCheck(moves, lines, stock) {
  var costOf = {};
  (Array.isArray(lines) ? lines : []).forEach(function (l) {
    if (l && typeof l === 'object' && typeof l.barcode === 'string') costOf[stockText(l.barcode)] = l.cost;
  });
  var errors = [];
  (moves || []).forEach(function (m) {
    if (!stockCostNeeded(m)) return;
    var bc = stockText(m.barcode);
    var name = (stock && stock[bc] && stock[bc].name) || m.name || bc;
    var v = costOf[bc];
    var s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim().split(',').join('') : '';
    if (s === '') { errors.push(name + ': กรุณาใส่ต้นทุนต่อหน่วย (บาท)'); return; }
    if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(s)) { errors.push(name + ': ต้นทุนต่อหน่วยต้องเป็นตัวเลขบาท เช่น 125 หรือ 125.50'); return; }
    if (!(Number(s) > 0)) errors.push(name + ': ต้นทุนต่อหน่วยต้องมากกว่า 0');
  });
  return errors;
}

/**
 * ยอดจากแท็บความเคลื่อนไหว (ยอดจริง) — ใช้ตรวจ/ซ่อมคอลัมน์ "คงเหลือ" ในแท็บรายการ (มีคนแก้ในชีตเอง / เขียนไม่ครบ)
 * @returns {{bc: {qty, since}}} since = เวลาของ "ยอดเริ่มต้น" แรก / สินค้าที่ไม่มียอดเริ่มต้น = ไม่ติดตาม (ไม่อยู่ในผล)
 */
function stockBalancesFromMoves(moves) {
  var out = {};
  var eff = stockMoveEffects(moves);
  (moves || []).forEach(function (m, i) {
    var e = eff[i];
    if (!e.counted) return; // รายการก่อนเริ่มนับ (ไม่ควรมี) ไม่นับ
    var bc = stockText(m.barcode);
    if (e.first) out[bc] = { qty: 0, since: stockText(m.at) };
    out[bc].qty = e.after;
  });
  return out;
}

/**
 * รอบ 25: ผลจริงของแต่ละแถวในแท็บความเคลื่อนไหว (ตามลำดับแถว) — ใช้ทุกที่ที่คิดยอดจากแท็บนี้ (ตามแก้ / รายงาน / หน้าประวัติ)
 *   "ยอดเริ่มต้น" และ "แก้ยอดตามที่นับ" = ตั้งยอดเป็น X (X = คงเหลือหลังรายการ) → ส่วนต่างจริง = X − ยอดก่อนหน้า (ไม่ใช่ +X)
 *     เคยเกิด: ยอดเริ่มต้น 3,570 ถูกบันทึก 3 ครั้ง → เดิมรวมได้ 10,710 แต่ของจริง 3,570
 *     ช่องคงเหลือหลังรายการว่าง/อ่านไม่ได้ → ยอดเริ่มต้นใช้จำนวน / แก้ยอดใช้ยอดก่อนหน้า + จำนวน
 *   รายการอื่น (ขาย / คืน / ของเข้า / ของออก) = บวกจำนวนตามเดิม / ก่อน "ยอดเริ่มต้น" แรก = ไม่นับ
 *   แถวในชีตไม่ถูกแก้ — คิดใหม่ตอนอ่านเท่านั้น
 * @returns {Array<{counted:boolean, first:boolean, setTo:(number|null), delta:number, before:number, after:number}>} เรียงตรงกับ moves
 */
function stockMoveEffects(moves) {
  var run = {};
  return (moves || []).map(function (m) {
    var bc = stockText(m.barcode);
    var kind = stockKindText(m.kind);
    var q = Number(m.qty) || 0;
    var bal = stockText(m.balance) !== '' && isFinite(Number(m.balance)) ? stockRound(Number(m.balance)) : null;
    if (!bc || (run[bc] === undefined && kind !== STOCK_KIND.open)) return { counted: false, first: false, setTo: null, delta: 0, before: 0, after: 0 };
    var first = run[bc] === undefined;
    var before = first ? 0 : run[bc];
    var setTo = null;
    if (kind === STOCK_KIND.open) setTo = bal !== null ? bal : stockRound(q);
    else if (kind === STOCK_KIND.count) setTo = bal !== null ? bal : stockRound(before + q);
    var after = setTo !== null ? setTo : stockRound(before + q);
    run[bc] = after;
    return { counted: true, first: first, setTo: setTo, delta: stockRound(after - before), before: before, after: after };
  });
}

/**
 * ตามแก้สต็อกให้ตรงกับบิล (หลังบันทึกสต็อกไม่สำเร็จ / เมนู "ตรวจสต็อกกับบิล") — รันซ้ำได้ ไม่หักเกิน
 *   บิลจริงที่ยังไม่ยกเลิก + ออกหลังเวลาเริ่มนับของสินค้า + ยังไม่มีรายการ "ขาย" (อ้างอิง + บาร์โค้ด) → เพิ่มรายการขาย
 *   บิลที่ยกเลิกแล้ว + มีรายการขาย + คืนยังไม่ครบ → เพิ่มรายการคืน
 *   (บิลที่ยกเลิกและไม่เคยถูกหัก → ไม่ทำอะไร)
 * @param {object} o {
 *   books: [{ kind: 'tax'|'cash', docs, items }]   แถวเอกสาร / รายการของแต่ละไฟล์
 *   moves: ทุกแถวของแท็บความเคลื่อนไหว, names: {bc: ชื่อสินค้า}, at, by
 *   billTime: true = รายการขายใช้เวลาออกบิล (created_at) + ผู้ออกบิล (issued_by) ไม่ใส่เหตุผล (รอบ 64 finalize หลังออกบิล)
 * }
 * รอบ 64: รายการขายเรียงตามเวลาออกบิลข้ามสองไฟล์ (เดิมเรียงตามไฟล์แล้วแถว) / คืนจากยกเลิกต่อท้าย
 * @returns {{moves: object[], balances: {bc: {qty, since}}, sales: number, returns: number}} balances = ยอดจริงหลังเพิ่มรายการเหล่านี้
 */
function stockSyncPlan(o) {
  var base = stockBalancesFromMoves(o.moves);
  var bal = {};
  Object.keys(base).forEach(function (bc) { bal[bc] = { qty: base[bc].qty, since: base[bc].since }; });
  var sold = {}; // ref|bc → จำนวนที่หัก (บวก)
  var back = {}; // ref|bc → จำนวนที่คืน
  (o.moves || []).forEach(function (m) {
    var k = stockText(m.ref) + '|' + stockText(m.barcode);
    if (stockText(m.kind) === STOCK_KIND.sale) sold[k] = stockRound((sold[k] || 0) - (Number(m.qty) || 0));
    if (stockText(m.kind) === STOCK_KIND.ret) back[k] = stockRound((back[k] || 0) + (Number(m.qty) || 0));
  });
  var out = [];
  var counts = { sales: 0, returns: 0 };
  function add(bc, qty, kind, ref, d) {
    bal[bc].qty = stockRound(bal[bc].qty + qty);
    // รอบ 64 (billTime): รายการขาย = เวลาออกบิล + ผู้ออกบิล แบบเดียวกับการหักทันที (stockPlanSale) — รายงานรายวัน / ช่วงต้นทุนใช้เวลานี้
    var own = o.billTime && d;
    out.push({
      at: own ? stockText(d.created_at) : o.at, barcode: bc, name: (o.names && o.names[bc]) || '', kind: kind, qty: qty, balance: bal[bc].qty, ref: ref,
      reason: own ? '' : 'ตามแก้อัตโนมัติ', by: own ? stockText(d.issued_by) || o.by || '' : o.by || '', request_id: ''
    });
  }
  // รอบ 64: หักตามเวลาออกบิลข้ามสองไฟล์ (ต้นทุน FIFO ตัดล็อตตามลำดับรายการนี้) — เวลาเท่ากัน = ลำดับไฟล์ แล้วลำดับแถว / คืนจากยกเลิกทำหลังขายทั้งหมด
  var sales = [];
  var returns = [];
  (o.books || []).forEach(function (book, bi) {
    var itemsOf = {};
    // รอบ 24: ใบกำกับ — รายการเป็นของบิล (เลขที่ + ประเภท) / ใบเงินสด — เลขที่อย่างเดียว
    var owners = book.kind === 'tax' ? taxItemOwners(book.docs, book.items) : null;
    (book.items || []).forEach(function (it, i) {
      var key = owners ? (owners[i] >= 0 ? 'd' + owners[i] : '') : stockSyncDocKey(book.kind, it.doc_no);
      if (key) (itemsOf[key] = itemsOf[key] || []).push(it);
    });
    (book.docs || []).forEach(function (d, di) {
      if (!stockSyncDocKey(book.kind, d.doc_no)) return;
      var key = owners ? 'd' + di : stockSyncDocKey(book.kind, d.doc_no);
      var ref = stockRef(book.kind, d.doc_no, d.doc_type);
      var cancelled = stockText(d.status) === 'cancelled';
      var deduct = stockDeducts(book.kind, d.doc_type); // รอบ 21: ใบเสร็จรับเงินไม่หัก (ยกเลิก = คืนเฉพาะที่เคยหักจริง)
      var lines = stockSaleLines(itemsOf[key]);
      if (cancelled) returns.push({ ref: ref, lines: lines });
      else if (deduct) sales.push({ at: stockText(d.created_at), bi: bi, di: di, ref: ref, lines: lines, d: d });
    });
  });
  sales.sort(function (a, b) { return a.at < b.at ? -1 : a.at > b.at ? 1 : a.bi - b.bi || a.di - b.di; });
  sales.forEach(function (s) {
    s.lines.forEach(function (l) {
      var k = s.ref + '|' + l.barcode;
      var b = bal[l.barcode];
      if (!b || sold[k] || !(b.since <= s.at)) return;
      add(l.barcode, -l.qty, STOCK_KIND.sale, s.ref, s.d);
      sold[k] = l.qty;
      counts.sales++;
    });
  });
  returns.forEach(function (r) {
    r.lines.forEach(function (l) {
      var k = r.ref + '|' + l.barcode;
      var need = stockRound((sold[k] || 0) - (back[k] || 0));
      if (bal[l.barcode] && need > 0) { add(l.barcode, need, STOCK_KIND.ret, r.ref); back[k] = stockRound((back[k] || 0) + need); counts.returns++; }
    });
  });
  return { moves: out, balances: bal, sales: counts.sales, returns: counts.returns };
}

/**
 * รอบ 21: ผลการคืนสต็อกของบิลที่ยกเลิก (ข้อความบนจอ)
 * @param {object} o { ref, moves (ทั้งแท็บหลังคืน), items (รายการในบิล), stock: {bc: {tracked, since}}, createdAt, kind, docType }
 * @returns {{returned: number, note: string}} returned = จำนวนสินค้าที่คืนแล้ว (นับรวมที่คืนไว้ก่อนหน้า)
 *   คืนแล้ว → "คืนสต็อกแล้ว N รายการ" / ใบเสร็จรับเงิน → ไม่ได้หักตั้งแต่แรก / ออกก่อนเริ่มนับ → "บิลนี้ออกก่อนเริ่มนับสต็อก จึงไม่ได้คืน" / ไม่มีสินค้าที่นับสต็อก → ''
 */
function stockReturnNote(o) {
  var back = {};
  (o.moves || []).forEach(function (m) {
    if (stockText(m.ref) === o.ref && stockText(m.kind) === STOCK_KIND.ret && Number(m.qty) > 0) back[stockText(m.barcode)] = true;
  });
  var n = Object.keys(back).length;
  if (n) return { returned: n, note: 'คืนสต็อกแล้ว ' + n + ' รายการ' };
  if (o.kind && !stockDeducts(o.kind, o.docType)) return { returned: 0, note: 'ใบเสร็จรับเงินไม่หักสต็อก จึงไม่ได้คืน' };
  var at = stockText(o.createdAt);
  var early = stockSaleLines(o.items).some(function (l) {
    var s = o.stock && o.stock[l.barcode];
    return s && s.tracked && at !== '' && !(stockText(s.since) <= at);
  });
  return { returned: 0, note: early ? 'บิลนี้ออกก่อนเริ่มนับสต็อก จึงไม่ได้คืน' : '' };
}

/**
 * รอบ 26: ชื่อร้านของรายการที่มาจากบิล (ขาย / คืนจากยกเลิก) — ชื่อ ณ วันออกบิล (snapshot ในแถวเอกสาร) ไม่ใช่ชื่อปัจจุบัน
 * แถวในแท็บความเคลื่อนไหวไม่มีชื่อร้าน → หาจากบิลตอนอ่าน (อ้างอิง = stockRef ของบิล แยกใบกำกับ / ใบเสร็จ / ใบเงินสด)
 * อ้างอิงเดียวกันหลายใบ (เลขที่ซ้ำคนละประเภทที่หักสต็อก) → ใบที่ออกตรงเวลารายการ / ใบล่าสุดที่ออกก่อนรายการ
 * @param {Array<{kind:'tax'|'cash', docs:object[]}>} books
 * @returns {function(object):string} move → ชื่อร้าน ('' = ไม่ใช่รายการจากบิล / หาไม่พบ)
 */
function stockRefShops(books) {
  var by = {};
  (books || []).forEach(function (b) {
    (b.docs || []).forEach(function (d) {
      if (!stockSyncDocKey(b.kind, d.doc_no)) return;
      var ref = stockRef(b.kind, d.doc_no, d.doc_type);
      (by[ref] = by[ref] || []).push({ at: stockText(d.created_at), name: stockText(d.shop_short_name) || stockText(d.shop_legal_name) });
    });
  });
  return function (m) {
    var list = by[stockText(m.ref)];
    if (!list) return '';
    if (list.length === 1) return list[0].name;
    var at = stockText(m.at);
    var best = null;
    list.forEach(function (c) { if (c.at === at) best = c; });
    if (!best) list.forEach(function (c) { if (c.at <= at && (!best || c.at > best.at)) best = c; });
    return (best || list[0]).name;
  };
}

/** เลขที่ของบิลจริง ('tax' จำนวนเต็ม ≥ 1 / 'cash' MMYY-ลำดับ) → ข้อความ / บิลทดสอบ 0000 หรืออ่านไม่ได้ → '' */
function stockSyncDocKey(kind, v) {
  if (kind === 'cash') {
    var p = cashDocParse(v);
    return p && !p.test ? p.text : '';
  }
  var s = stockText(v);
  var n = Number(s);
  return s !== '' && isFinite(n) && n >= 1 && Math.floor(n) === n ? String(n) : '';
}

// ---------- รอบ 24: รายงานสต็อก (ช่วงวันที่ → 1 แถวต่อสินค้า)

var STOCK_REPORT_MAX_DAYS = 400; // เลือกวันเองได้ยาวไม่เกินเท่านี้
var STOCK_REPORT_PERIODS = ['week', 'lastweek', 'month', 'pick', 'custom'];

function stockIsoOk(s) {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(s))) return false;
  var p = String(s).split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  return d.getUTCFullYear() === p[0] && d.getUTCMonth() === p[1] - 1 && d.getUTCDate() === p[2];
}

function stockIsoAdd(iso, days) {
  var p = iso.split('-').map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2] + days)).toISOString().slice(0, 10);
}

function stockIsoDays(from, to) {
  var a = from.split('-').map(Number);
  var b = to.split('-').map(Number);
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
}

/**
 * ช่วงเวลาของรายงาน (สัปดาห์เริ่มวันจันทร์)
 * @param {object} o { period: 'week'|'lastweek'|'month'|'pick'|'custom', month: 'YYYY-MM' (pick), from, to (custom) }
 * @param {string} today YYYY-MM-DD (เวลาไทย)
 * @returns {{from, to, period} | {error}} สัปดาห์นี้ / เดือนนี้ = ถึงวันนี้ / เลือกเดือน = ทั้งเดือน (เดือนนี้ = ถึงวันนี้)
 */
function stockReportRange(o, today) {
  o = o || {};
  var period = STOCK_REPORT_PERIODS.indexOf(o.period) >= 0 ? o.period : 'month';
  var p = today.split('-').map(Number);
  var dow = (new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay() + 6) % 7; // จันทร์ = 0
  var monday = stockIsoAdd(today, -dow);
  if (period === 'week') return { period: period, from: monday, to: today };
  if (period === 'lastweek') return { period: period, from: stockIsoAdd(monday, -7), to: stockIsoAdd(monday, -1) };
  if (period === 'month') return { period: period, from: today.slice(0, 8) + '01', to: today };
  if (period === 'pick') {
    var m = stockText(o.month);
    if (!/^[0-9]{4}-[0-9]{2}$/.test(m) || !stockIsoOk(m + '-01')) return { error: 'กรุณาเลือกเดือน' };
    var from = m + '-01';
    if (from > today) return { error: 'เลือกเดือนที่ยังไม่ถึงไม่ได้' };
    var last = stockIsoAdd(stockIsoAdd(from, 32).slice(0, 8) + '01', -1);
    return { period: period, month: m, from: from, to: last < today ? last : today };
  }
  var f = stockText(o.from);
  var t = stockText(o.to);
  if (!stockIsoOk(f) || !stockIsoOk(t)) return { error: 'กรุณาเลือกวันเริ่มและวันจบ' };
  if (f > t) return { error: 'วันเริ่มต้องไม่หลังวันจบ' };
  if (f > today) return { error: 'วันเริ่มต้องไม่เกินวันนี้' };
  if (stockIsoDays(f, t) + 1 > STOCK_REPORT_MAX_DAYS) return { error: 'เลือกได้ไม่เกิน ' + STOCK_REPORT_MAX_DAYS + ' วัน' };
  return { period: period, from: f, to: t };
}

/**
 * รายงานสต็อกจากแท็บความเคลื่อนไหว (ยอดจริง) — เทียบวันที่ของ "เวลา" (at) ของรายการ
 *   ยอดต้นช่วง = รวมทุกรายการก่อนวันเริ่ม / เริ่มนับกลางช่วง → ยอดต้นช่วง = ยอดเริ่มต้นที่นับได้ (startedIn = true)
 *   ขายตามบิล = ขาย − คืนจากยกเลิก (บิลที่ออกและยกเลิกในช่วงเดียวกัน = 0) / 0000 ไม่มีรายการอยู่แล้ว
 *   แก้ยอด = แก้ยอดตามที่นับ (+/−) และรายการอื่นที่ไม่รู้จัก (ยอดปลายช่วงต้องตรงกับยอดจริง)
 *   คงเหลือปลายช่วง = ต้นช่วง + ของเข้า − ขาย − ของออก + แก้ยอด = รวมทุกรายการถึงวันจบ
 *   รายการก่อน "ยอดเริ่มต้น" แรกไม่นับ (เหมือน stockBalancesFromMoves) / เริ่มนับหลังวันจบ → ไม่อยู่ในรายงาน
 * @param {object} o { moves, products: [{barcode, name, unit}], from, to }
 * @returns {object[]} [{ barcode, name, unit, since, startedIn, open, inQty, sale, out, adjust, close }] เรียงตามชื่อ
 */
function stockReportRows(o) {
  var acc = {};
  var order = [];
  var eff = stockMoveEffects(o.moves); // รอบ 25: ยอดเริ่มต้น / แก้ยอดตามที่นับ = ตั้งยอดเป็น X (ส่วนต่างจริง)
  (o.moves || []).forEach(function (m, i) {
    var e = eff[i];
    if (!e.counted) return; // ก่อนเริ่มนับ
    var bc = stockText(m.barcode);
    var kind = stockKindText(m.kind);
    var day = stockText(m.at).slice(0, 10);
    var q = e.delta;
    var a = acc[bc];
    if (!a) {
      a = acc[bc] = { barcode: bc, name: stockText(m.name), since: stockText(m.at), startedIn: false, open: 0, inQty: 0, sale: 0, out: 0, adjust: 0, close: 0, first: true };
      order.push(bc);
    }
    if (day > o.to) return;
    var first = a.first;
    a.first = false;
    if (day < o.from) { a.open = e.after; a.close = a.open; return; }
    a.close = e.after;
    if (first) { a.startedIn = true; a.open = e.after; return; }
    if (kind === STOCK_KIND.sale || kind === STOCK_KIND.ret) a.sale = stockRound(a.sale - q);
    else if (kind === STOCK_KIND.in) a.inQty = stockRound(a.inQty + q);
    else if (kind === STOCK_KIND.out) a.out = stockRound(a.out - q);
    else a.adjust = stockRound(a.adjust + q);
  });
  var info = {};
  (o.products || []).forEach(function (p) { info[stockText(p.barcode)] = p; });
  return order.filter(function (bc) { return stockText(acc[bc].since).slice(0, 10) <= o.to; }).map(function (bc) {
    var a = acc[bc];
    var p = info[bc] || {};
    return {
      barcode: bc, name: stockText(p.name) || a.name, unit: stockText(p.unit), brand: stockText(p.brand), since: a.since, startedIn: a.startedIn,
      open: a.open, inQty: a.inQty, sale: a.sale, out: a.out, adjust: a.adjust, close: a.close
    };
  }).sort(function (x, y) { return String(x.name).localeCompare(String(y.name), 'th'); });
}

// ---------- รอบ 39: ยี่ห้อ/หมวด (จัดกลุ่มหน้าสต็อก / รายงานสต็อก)

var STOCK_NO_BRAND = 'ไม่ระบุยี่ห้อ';

/**
 * เดายี่ห้อจากชื่อสินค้า (เมนู "เติมยี่ห้อ") — คำที่ตามหลัง "ตรา" หรือ "ยี่ห้อ" จนถึงช่องว่าง / ตัวเลข / วงเล็บ
 * เช่น "น้ำส้ม ตราลิซ่า 1 ลิตร" → "ลิซ่า" / เดาไม่ได้ → ''
 */
function stockBrandGuess(name) {
  var m = /(?:ตรา|ยี่ห้อ)\s*([^\s\d()\[\]{}<>,.;:'"/|+*&#%@!?-]+)/.exec(stockText(name));
  return m ? m[1] : '';
}

// รอบ 40: ยี่ห้อที่รู้จัก — แท็บตั้งค่า (ไฟล์ใบกำกับ) ชื่อค่า known_brands = JSON array / ไม่มีแถวนี้ = ค่าเริ่มต้น / แก้ได้ในหน้าจัดการสินค้า
var STOCK_KNOWN_BRANDS_KEY = 'known_brands';
var STOCK_KNOWN_BRANDS_DEFAULT = ['เอ็มดี', 'คูลลี่', 'เจเล่', 'อาซ้อ', 'นาริตะ', 'จินยี่', 'เมจิ', 'ไร่ส้ม'];
var STOCK_KNOWN_BRANDS_MAX = 200;

/** ข้อความสำหรับเทียบ: ตัวเล็ก + ไม่มีช่องว่าง ("เอ็ม ดี" = "เอ็มดี") */
function stockBrandKey(v) {
  return stockText(v).toLowerCase().split(/\s+/).join('');
}

/** ตัดช่องว่างหัวท้าย / ตัดค่าว่าง / ตัดซ้ำ (ไม่สนตัวพิมพ์ ช่องว่าง — เก็บแบบที่พบก่อน) */
function stockBrandUnique(list) {
  var seen = {};
  return (list || []).map(stockText).filter(function (b) {
    var k = stockBrandKey(b);
    if (!k || seen[k]) return false;
    seen[k] = true;
    return true;
  });
}

/** ค่า known_brands จากแท็บตั้งค่า → รายการ (ไม่มีค่า = ค่าเริ่มต้น 8 ยี่ห้อ / [] = ไม่มียี่ห้อที่รู้จัก) */
function stockKnownBrands(v) {
  if (v === undefined || v === null || v === '') return STOCK_KNOWN_BRANDS_DEFAULT.slice();
  return stockBrandUnique(Array.isArray(v) ? v : String(v).split(','));
}

/**
 * ยี่ห้อในรายการที่ชื่อสินค้ามีอยู่ (ตำแหน่งใดก็ได้ ไม่สนตัวพิมพ์ / ช่องว่าง)
 * ยี่ห้อที่เป็นส่วนหนึ่งของอีกยี่ห้อที่ตรงด้วย (เช่น "ส้ม" กับ "ไร่ส้ม") นับเฉพาะยี่ห้อที่ยาวกว่า
 */
function stockBrandMatches(name, brands) {
  var n = stockBrandKey(name);
  var hits = stockBrandUnique(brands).filter(function (b) { return n.indexOf(stockBrandKey(b)) >= 0; });
  return hits.filter(function (b) {
    var k = stockBrandKey(b);
    return !hits.some(function (o) { var ok = stockBrandKey(o); return ok.length > k.length && ok.indexOf(k) >= 0; });
  });
}

/**
 * ยี่ห้อของสินค้าจากชื่อ (เมนู "เติมยี่ห้อ"): ยี่ห้อที่รู้จัก ก่อน คำหลัง "ตรา/ยี่ห้อ"
 * @returns {{brand: string, from: 'known'|'mark'|'', many: string[]}} many = ตรงหลายยี่ห้อ (ไม่เติม ให้ผู้ใช้เลือกเอง)
 */
function stockBrandPick(name, brands) {
  var m = stockBrandMatches(name, brands);
  if (m.length === 1) return { brand: m[0], from: 'known', many: [] };
  if (m.length > 1) return { brand: '', from: '', many: m };
  var g = stockBrandGuess(name);
  return { brand: g, from: g ? 'mark' : '', many: [] };
}

/**
 * สินค้า → กลุ่มตามยี่ห้อ (ลำดับสินค้าในกลุ่มตามที่ส่งมา) เรียงชื่อยี่ห้อ ก-ฮ / ไม่มียี่ห้อ = "ไม่ระบุยี่ห้อ" อยู่ท้ายสุด
 * ยี่ห้อเทียบแบบตัดช่องว่างหัวท้าย ไม่สนตัวพิมพ์เล็ก/ใหญ่ (ชื่อที่แสดง = แบบที่พบก่อน)
 * @param {object[]} list สินค้า { brand, ... }
 * @returns {Array<{key:string, label:string, items:object[]}>} key '' = ไม่ระบุยี่ห้อ
 */
function stockBrandGroups(list) {
  var by = {};
  var keys = [];
  (list || []).forEach(function (p) {
    var label = stockText(p.brand);
    var key = label.toLowerCase();
    if (!by[key]) { by[key] = { key: key, label: label || STOCK_NO_BRAND, items: [] }; keys.push(key); }
    by[key].items.push(p);
  });
  return keys.sort(function (a, b) {
    if (!a !== !b) return a ? -1 : 1;
    return by[a].label.localeCompare(by[b].label, 'th');
  }).map(function (k) { return by[k]; });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    STOCK_NO_BRAND: STOCK_NO_BRAND,
    stockBrandGuess: stockBrandGuess,
    stockBrandGroups: stockBrandGroups,
    STOCK_KNOWN_BRANDS_KEY: STOCK_KNOWN_BRANDS_KEY,
    STOCK_KNOWN_BRANDS_DEFAULT: STOCK_KNOWN_BRANDS_DEFAULT,
    STOCK_KNOWN_BRANDS_MAX: STOCK_KNOWN_BRANDS_MAX,
    stockBrandKey: stockBrandKey,
    stockBrandUnique: stockBrandUnique,
    stockKnownBrands: stockKnownBrands,
    stockBrandMatches: stockBrandMatches,
    stockBrandPick: stockBrandPick,
    STOCK_REPORT_MAX_DAYS: STOCK_REPORT_MAX_DAYS,
    stockReportRange: stockReportRange,
    stockReportRows: stockReportRows,
    STOCK_KIND: STOCK_KIND,
    STOCK_KIND_OLD: STOCK_KIND_OLD,
    stockKindText: stockKindText,
    STOCK_LOW_DEFAULT: STOCK_LOW_DEFAULT,
    STOCK_MAX_LINES: STOCK_MAX_LINES,
    STOCK_NO_DEDUCT_DOC_TYPE: STOCK_NO_DEDUCT_DOC_TYPE,
    stockDeducts: stockDeducts,
    stockReturnNote: stockReturnNote,
    stockTracked: stockTracked,
    stockRef: stockRef,
    stockLowThreshold: stockLowThreshold,
    stockAlertValue: stockAlertValue,
    stockLevel: stockLevel,
    stockProducts: stockProducts,
    stockSaleLines: stockSaleLines,
    stockShortages: stockShortages,
    stockPlanSale: stockPlanSale,
    stockPlanReturn: stockPlanReturn,
    stockPlanManual: stockPlanManual,
    stockCostNeeded: stockCostNeeded,
    stockCostCheck: stockCostCheck,
    stockBalancesFromMoves: stockBalancesFromMoves,
    stockMoveEffects: stockMoveEffects,
    stockRefShops: stockRefShops,
    stockSyncPlan: stockSyncPlan,
    stockSyncDocKey: stockSyncDocKey // costCore / profitCore ดึงผ่าน require (เดิมไม่ได้ export → ต้นทุน/กำไรรันได้เฉพาะแบบ global scope)
  };
}
