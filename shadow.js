/*
 * shadow.js — เทียบรายงานจาก Apps Script กับ Supabase แบบเงียบ ๆ (จุด B ย้ายฐานข้อมูล — docs/supabase-migration-design.md หัวข้อ 14)
 *
 * ผู้ใช้เห็นผลจาก Apps Script เท่านั้น / ไม่มีคำขอไป Apps Script เพิ่ม (ใช้ผลที่หน้าสรุปโหลดอยู่แล้ว)
 * ปิดได้ทั้งหมด: config.js SHADOW_API_URL ว่าง / api ปฏิเสธ (ไม่อยู่ในรายชื่อ ALLOWED_LINE_USER_IDS) → พัก 6 ชั่วโมง ไม่เรียก
 *
 *   Shadow.after(action, args, ผลจาก Apps Script)  เก็บไว้เทียบ (ไม่เกิน 6 รายการ) แล้วลองเทียบ
 *   Shadow.flush()                                 ลองเทียบรายการที่ค้าง (ข้อมูลในฐานยังเก่ากว่าผลของ Apps Script = รอรอบซิงก์ถัดไป)
 *                                                  ระหว่างหน้ายังเปิด ลองซ้ำเองที่ ~6 และ ~11 นาทีหลังได้ผล แล้วหยุด (2026-11-27)
 *                                                  api ตอบ skip changed (ข้อมูลเปลี่ยนหลังเวลาอ่าน) = ทิ้งผลนั้น ลองซ้ำก็ไม่ผ่าน
 *   Shadow.status()                                ผลเทียบสำหรับการ์ดในหน้าจัดการ (null = ไม่แสดง)
 *   Shadow.compareSummary(a, b)                    ช่องที่ไม่ตรง [{path, note}] (ไม่มีตัวเลขเงินในผล) — test ใช้ด้วย
 *   Shadow.compareStock(a, b) / compareReport(a, b) รายงานสต็อก (2026-11-22): รายการสินค้า / แท็บรายงาน
 *   Shadow.compareProfit(a, b) / compareBills(a, b)  รายงานกำไร (2026-11-22): การ์ดกำไร / กำไรรายบิลหน้าแรก
 */
var Shadow = (function () {
  var MAX_PENDING = 8; // 5 รายงาน × ช่วงที่ต่างกัน
  var MAX_DIFFS = 50;
  var KEEP_MS = 6 * 3600 * 1000; // รอเทียบได้นานสุด (เกินนี้ทิ้ง — ข้อมูลเปลี่ยนไปมากแล้ว)
  var TIMEOUT_MS = 10000;
  var RETRY_MS = [6 * 60 * 1000, 11 * 60 * 1000]; // ลองซ้ำหลังได้ผลจาก Apps Script (รอบซิงก์/touch ทุก 5 นาที) แล้วหยุด
  var running = false;
  var timer = null;
  var timerAt = 0;
  // รายงานที่เทียบ → ช่องผลในคำตอบของ api (ฟังก์ชันเทียบกำหนดหลังประกาศ)
  var RESULT = { summaryData: 'summary', stockData: 'stock', stockReport: 'report', profitData: 'profit', profitBills: 'bills' };
  var COMPARE = {};

  function url() {
    var c = typeof window !== 'undefined' && window.APP_CONFIG;
    return c && typeof c.SHADOW_API_URL === 'string' ? c.SHADOW_API_URL : '';
  }

  // ---------- เทียบ (pure)

  /** เวลาของบิล (ข้อความในชีต / จากฐาน) → มิลลิวินาที — ไม่มีเขตเวลา = เวลาไทย */
  function timeMs(s) {
    s = String(s === undefined || s === null ? '' : s).trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00';
    s = s.replace(' ', 'T');
    if (!/(Z|[+-]\d{2}:?\d{2})$/.test(s)) s += '+07:00';
    var ms = Date.parse(s);
    return isNaN(ms) ? s : ms;
  }

  function keyed(list, keyOf, valueOf) {
    var out = {};
    (list || []).forEach(function (r) { out[keyOf(r)] = valueOf ? valueOf(r) : r; });
    return out;
  }

  /** ผล summaryData → ส่วนที่เทียบได้ (รายการที่ลำดับไม่มีความหมายเปลี่ยนเป็น map ตามคีย์) */
  function sections(s) {
    s = s || {};
    return {
      head: { v: s.v, year: s.year, today: s.today, years: (s.years || []).slice().sort() },
      days: s.days || {},
      shops: keyed(s.shops, function (r) { return r[0] + '|' + r[1]; }),
      shopsToday: keyed(s.shopsToday, function (r) { return r[0]; }),
      products: keyed(s.products, function (r) { return r[0] + '|' + r[1]; }),
      productsToday: keyed(s.productsToday, function (r) { return r[0]; }),
      names: s.names || {},
      pnames: s.pnames || {},
      lost: keyed(s.lost, function (r) { return r[0]; }),
      recent: keyed(s.recent, function (r) { return r[0] + ':' + r[1] + ':' + (r[7] || ''); }, function (r) {
        var x = r.slice();
        x[3] = timeMs(x[3]);
        return x;
      }),
      missing: s.missing || {}
    };
  }

  /** ช่องที่ไม่ตรง (สูงสุด MAX_DIFFS) — path = ส่วน/คีย์ / note ไม่มีตัวเลข */
  function compareSummary(a, b) {
    return compareSections(sections(a), sections(b));
  }

  /** stockData → ส่วนที่เทียบได้ (สถานะ "กำลังตามแก้สต็อก" ไม่เทียบ — มาจากค่าใน Apps Script ไม่ใช่ข้อมูลในชีต / ลำดับรายการไม่สำคัญ) */
  function stockSections(s) {
    s = s || {};
    return {
      head: { ready: !!s.ready, costReady: !!s.costReady, noCostCount: s.noCostCount === undefined ? null : s.noCostCount },
      products: keyed(s.products, function (p) { return p.barcode; }, function (p) {
        return [p.name, p.unit, !!p.active, !!p.tracked, p.qty, timeMs(p.since), p.level, p.brand || '', p.lowAlert === undefined ? null : p.lowAlert,
          p.costStart === undefined ? null : p.costStart, p.costLast === undefined ? null : p.costLast];
      }),
      noCostLots: keyed(s.noCostLots, function (l) { return l.lot_id; }, function (l) { return [l.barcode, l.name, timeMs(l.at), l.qty_in, l.qty_left, l.source, l.where]; })
    };
  }

  function compareStock(a, b) {
    return compareSections(stockSections(a), stockSections(b));
  }

  /** stockReport → ส่วนที่เทียบได้ (เวลาพิมพ์ / ชื่อบริษัท ไม่เทียบ) */
  function reportSections(r) {
    r = r || {};
    return {
      head: { ready: r.ready !== false, period: r.period, month: r.month || '', from: r.from, to: r.to },
      rows: keyed(r.rows, function (x) { return x.barcode; }, function (x) {
        return [x.name, x.unit, timeMs(x.since), !!x.startedIn, x.open, x.inQty, x.sale, x.out, x.adjust, x.close, x.brand || ''];
      })
    };
  }

  function compareReport(a, b) {
    return compareSections(reportSections(a), reportSections(b));
  }

  /** การ์ดกำไร (profitData) → ส่วนที่เทียบได้ (ร้าน/สินค้าเทียบตามคีย์ ไม่สนลำดับ) */
  function profitSections(p) {
    p = p || {};
    return {
      head: { ready: p.ready !== false, from: p.from || '', to: p.to || '', start: p.start || '', salesBeforeVat: !!p.salesBeforeVat },
      totals: { cur: p.cur || null, prev: p.prev || null },
      shops: keyed(p.shops, function (x) { return x.key; }),
      products: keyed(p.products, function (x) { return x.barcode; })
    };
  }

  function compareProfit(a, b) {
    return compareSections(profitSections(a), profitSections(b));
  }

  /** กำไรรายบิล หน้าแรก (profitBills) — บิลเทียบตาม ประเภท+เลขที่+ชนิด / สินค้าที่ยังไม่มีต้นทุนตามบาร์โค้ด */
  function billsSections(r) {
    r = r || {};
    return {
      head: { ready: r.ready !== false, total: r.total === undefined ? null : r.total, start: r.start || '', salesBeforeVat: !!r.salesBeforeVat },
      bills: keyed(r.bills, function (b) { return b.kind + ':' + b.no + ':' + (b.docType || ''); }, function (b) {
        var x = JSON.parse(JSON.stringify(b));
        x.at = timeMs(x.at);
        return x;
      }),
      noCost: keyed(r.noCost, function (x) { return x.barcode; })
    };
  }

  function compareBills(a, b) {
    return compareSections(billsSections(a), billsSections(b));
  }

  function compareSections(A, B) {
    var out = [];
    Object.keys(A).forEach(function (sec) {
      var x = A[sec];
      var y = B[sec];
      var keys = {};
      Object.keys(x).forEach(function (k) { keys[k] = true; });
      Object.keys(y).forEach(function (k) { keys[k] = true; });
      Object.keys(keys).sort().forEach(function (k) {
        if (out.length >= MAX_DIFFS) return;
        if (!(k in y)) out.push({ path: sec + '/' + k, note: 'ไม่มีในระบบใหม่' });
        else if (!(k in x)) out.push({ path: sec + '/' + k, note: 'ไม่มีในระบบเดิม' });
        else if (JSON.stringify(x[k]) !== JSON.stringify(y[k])) subDiffs(sec + '/' + k, x[k], y[k], out);
      });
    });
    return out;
  }

  /**
   * 2026-12-02: ค่าเป็นกลุ่มช่อง (เช่น totals/prev = { n, sale, profit, complete, incomplete, before }) → บอกช่องย่อยที่ต่าง (ไม่มีตัวเลข)
   * เช่น totals/prev/incomplete — ครั้งหน้ารู้ทันทีว่าต่างที่จำนวนบิล ต้นทุนไม่ครบ หรือยอด / ไม่ใช่กลุ่มช่อง (ตัวเลข ข้อความ แถว) = แบบเดิม
   */
  function isGroup(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function subDiffs(path, a, b, out) {
    if (!isGroup(a) || !isGroup(b)) return out.push({ path: path, note: 'ค่าต่างกัน' });
    var keys = {};
    Object.keys(a).forEach(function (k) { keys[k] = true; });
    Object.keys(b).forEach(function (k) { keys[k] = true; });
    Object.keys(keys).sort().forEach(function (k) {
      if (out.length >= MAX_DIFFS) return;
      if (!(k in b)) out.push({ path: path + '/' + k, note: 'ไม่มีในระบบใหม่' });
      else if (!(k in a)) out.push({ path: path + '/' + k, note: 'ไม่มีในระบบเดิม' });
      else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push({ path: path + '/' + k, note: 'ค่าต่างกัน' });
    });
  }

  /**
   * 2026-12-02: การ์ดกำไร — ช่วงวันที่ของสองฝั่งไม่ตรงกัน (เช่น api รุ่นก่อน 28 พ.ย. ที่ยังไม่ตรวจช่วง) = เทียบผิดชุด ไม่ใช่ข้อมูลต่าง → ไม่ส่งผล "ไม่ตรง"
   * (api รุ่นปัจจุบันตรวจเองแล้ว: ตอบ drop + จดว่า "ข้าม (อื่น ๆ)" ก่อนถึงตรงนี้)
   */
  function rangeDiffers(action, gas, other) {
    if (action !== 'profitData' || !gas || !other || gas.ready === false || other.ready === false) return false;
    return (gas.from || '') !== (other.from || '') || (gas.to || '') !== (other.to || '');
  }

  // ---------- เรียก api ของ Supabase (ไม่ผ่าน LiffApp.api — คนละเซิร์ฟเวอร์)

  async function call(action, payload) {
    var idToken = '';
    try { idToken = liff.getIDToken() || ''; } catch (e) { idToken = ''; }
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, TIMEOUT_MS) : null;
    try {
      // text/plain = ไม่มี preflight (เหมือนคำขอไป Apps Script)
      var res = await fetch(url(), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(Object.assign({}, payload, { action: action, idToken: idToken })), signal: ctl ? ctl.signal : undefined });
      var j = await res.json();
      return j && typeof j === 'object' ? j : { ok: false, code: 'bad_response' };
    } catch (e) {
      return { ok: false, code: 'network' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 2026-12-05 (รายชื่อเดียว ALLOWED_LINE_USER_IDS + สถานะ TRUE ในแท็บผู้ใช้ สิทธิ์เท่ากันทุกคน):
  //   ไม่อยู่ในรายชื่อ / ไม่ได้ตั้งรายชื่อ → พัก 6 ชั่วโมง (เวลาที่จำไว้ใน 'shadow-off2' — ชื่อเดิม 'shadow-off' จำไว้ตลอด จึงเลิกใช้: เครื่องที่เคยถูกปฏิเสธได้ลองใหม่)
  //   ยังไม่ TRUE ในแท็บผู้ใช้ (หรือรอซิงก์) → ครั้งนี้ใช้ Apps Script ไม่จำ / ล้างที่จำไว้ได้ด้วยการออกจากระบบ
  var OFF_MS = 6 * 3600 * 1000;
  var OFF_CODES = { not_allowed: 1, no_list: 1, not_owner: 1, no_owner: 1 }; // สองตัวหลัง = api รุ่นก่อน 2026-12-05 (กรณีย้อนกลับ)
  function off() {
    var k = LiffApp.remember('shadow-off2');
    var t = k ? Number(k.data) : 0;
    return !url() || (t > 0 && Date.now() - t < OFF_MS);
  }

  function denied(r) {
    if (r && OFF_CODES[r.code] === 1) {
      LiffApp.keep('shadow-off2', Date.now());
      LiffApp.drop('shadow-pending');
      return true;
    }
    return !!(r && r.code === 'not_active');
  }

  /** รหัสของผลที่รอเทียบ (api ใช้นับการข้ามต่อผล ไม่ซ้ำ) */
  function newCid() {
    var out = '';
    while (out.length < 16) out += Math.random().toString(36).slice(2);
    return out.slice(0, 16);
  }

  function pending() {
    var k = LiffApp.remember('shadow-pending');
    var list = k && Array.isArray(k.data) ? k.data : [];
    return list.filter(function (p) { return p && Date.now() - p.gasAt < KEEP_MS; }).map(function (p) {
      if (!/^[a-z0-9]{8,40}$/.test(String(p.cid || ''))) p.cid = newCid(); // รายการจากรุ่นก่อน
      return p;
    });
  }

  /** ตั้งเวลาลองครั้งถัดไป (ตัวเดียว — เลือกเวลาที่ใกล้สุด) */
  function schedule(ms) {
    var at = Date.now() + Math.max(0, ms);
    if (timer && timerAt <= at) return;
    if (timer) clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(function () { timer = null; timerAt = 0; flush(); }, Math.max(0, ms));
  }

  /** ยังมีผลรอเทียบ → ลองซ้ำที่ ~6 / ~11 นาทีหลังได้ผล (ผ่านจุดสุดท้ายแล้ว = หยุด รอเปิดหน้าครั้งหน้า) */
  function planRetry(list) {
    var now = Date.now();
    var next = 0;
    list.forEach(function (p) {
      RETRY_MS.forEach(function (d) {
        var t = p.gasAt + d;
        if (t > now && (!next || t < next)) next = t;
      });
    });
    if (next) schedule(next - now);
  }

  function after(action, args, result) {
    if (off() || !COMPARE[action] || !result || result._src === 'new') return; // 2026-12-02: ผลจากระบบใหม่เอง ไม่เทียบกับตัวเอง
    var list = pending().filter(function (p) { return !(p.action === action && JSON.stringify(p.args) === JSON.stringify(args)); });
    list.push({ action: action, args: args, gasAt: Date.now(), result: result, cid: newCid() });
    LiffApp.keep('shadow-pending', list.slice(-MAX_PENDING));
    schedule(1500); // หลังหน้าวาดเสร็จ
  }

  async function flush() {
    if (running || off()) return;
    running = true;
    var left = [];
    try {
      var list = pending();
      for (var i = 0; i < list.length; i++) {
        var p = list[i];
        var r = await call(p.action, Object.assign({}, p.args, { gasAgoMs: Math.max(0, Date.now() - p.gasAt), cid: p.cid }));
        if (denied(r)) { left = []; return; }
        if (r.ok && !r.comparable && (r.skip === 'changed' || r.drop)) continue; // ข้อมูลเปลี่ยนหลังเวลาอ่าน / ช่วงไม่ตรง → ผลนี้เทียบไม่ได้อีก (api จดเหตุผลแล้ว)
        if (!r.ok || !r.comparable) { left.push(p); continue; } // ยังไม่มีรอบซิงก์ใหม่พอ / ล่ม → ลองใหม่
        if (rangeDiffers(p.action, p.result, r[RESULT[p.action]])) continue; // ช่วงไม่ตรง → ทิ้งผลนี้ (ไม่นับเป็นไม่ตรง)
        var diffs = COMPARE[p.action](p.result, r[RESULT[p.action]]);
        var rep = await call('shadowReport', {
          check: { action: p.action, args: p.args, gasAgoMs: Math.max(0, Date.now() - p.gasAt), syncReadAt: r.syncReadAt, ok: !diffs.length, diffs: diffs, cid: p.cid }
        });
        if (denied(rep)) { left = []; return; }
        if (!rep.ok && rep.skip !== 'changed' && !rep.drop) left.push(p);
      }
      LiffApp.keep('shadow-pending', left);
    } catch (e) {
      /* เงียบ — ไม่กระทบหน้าจอ */
    } finally {
      running = false;
      if (left.length && !off()) planRetry(left);
    }
  }

  async function status() {
    if (off()) return null;
    var r = await call('shadowStatus', {});
    if (denied(r) || !r.ok) return null;
    return r;
  }

  // ---------- 2026-12-02 (เตรียมไว้ ปิดอยู่): หน้ารายงานอ่านจากระบบใหม่ก่อน ทีละรายงาน
  // เปิด: config.js NEW_READS_URL = 'reads.json' + ใน reads.json ตั้งรายงานนั้นเป็น true / ปิดกลับ: ตั้ง false (มีผลตอนเปิดหน้าถัดไป) หรือ NEW_READS_URL ว่าง
  // NEW_READS_URL ว่าง (ค่าเริ่มต้น) = เส้นทางเดิมทุกตัวอักษร ไม่มีคำขอเพิ่ม
  // อ่านจากระบบใหม่ได้เมื่อ: เปิดรายงานนั้น + api ให้ผ่าน (อยู่ในรายชื่อ + สถานะ TRUE ในแท็บผู้ใช้) + เครื่องนี้ไม่ได้บันทึกข้อมูลใน 15 นาที
  //   + api บอกว่าข้อมูลสด (สัญญาณซิงก์ไม่เกิน 10 นาที และไม่มีรอบซิงก์ที่ข้อมูลเปลี่ยนในช่วงนั้น) + ตอบภายใน 4 วินาที
  // ไม่เข้าเงื่อนไข / ล้ม = ใช้ผลของ Apps Script (ขอพร้อมกันตั้งแต่แรก — ไม่ช้ากว่าเดิม) ผู้ใช้ไม่เห็นข้อผิดพลาด
  // ใช้ผลระบบใหม่ → ผลของ Apps Script ที่มาทีหลังยังส่งไปเทียบตามเดิม และถ้าตัวเลขต่างจะวาดใหม่ด้วยผลของ Apps Script (ตัวจริง)
  var READ_FRESH_MS = 10 * 60 * 1000;
  var READ_TIMEOUT_MS = 4000;
  var WROTE_KEY = 'invoice-liff:wrote-at';   // common.js จดเวลาที่เครื่องนี้บันทึกข้อมูลสำเร็จ (ออกบิล ยกเลิก สต็อก ร้าน สินค้า รับชำระ)
  var WROTE_GUARD_MS = 15 * 60 * 1000;
  var flagsP = null;

  function readsUrl() {
    var c = typeof window !== 'undefined' && window.APP_CONFIG;
    return c && typeof c.NEW_READS_URL === 'string' ? c.NEW_READS_URL : '';
  }
  /** สวิตช์ทีละรายงาน (ครั้งเดียวต่อการเปิดหน้า ไม่ใช้แคช) — อ่านไม่ได้ / ไม่ใช่ true = ปิด */
  function readFlags() {
    if (!flagsP) {
      flagsP = (async function () {
        var ctl = typeof AbortController === 'function' ? new AbortController() : null;
        var timer = ctl ? setTimeout(function () { ctl.abort(); }, 3000) : null;
        try {
          var res = await fetch(readsUrl() + (readsUrl().indexOf('?') < 0 ? '?' : '&') + 't=' + Date.now(), { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
          var j = res.ok ? await res.json() : null;
          var out = {};
          Object.keys(RESULT).forEach(function (a) { out[a] = !!(j && j[a] === true); });
          return out;
        } catch (e) {
          return {};
        } finally {
          if (timer) clearTimeout(timer);
        }
      })();
    }
    return flagsP;
  }
  function wroteRecently() {
    try {
      var t = Number(localStorage.getItem(WROTE_KEY)) || 0;
      return t > 0 && Date.now() - t < WROTE_GUARD_MS;
    } catch (e) {
      return true; // อ่านไม่ได้ = ไม่เสี่ยง
    }
  }
  /** ผลจากระบบใหม่ที่ใช้ได้ หรือ null */
  function readNew(action, args) {
    var timeout = new Promise(function (res) { setTimeout(function () { res(null); }, READ_TIMEOUT_MS); });
    var ask = call(action, Object.assign({}, args, { gasAgoMs: READ_FRESH_MS })).then(function (r) {
      if (denied(r)) return null;
      return r && r.ok && r.comparable && r[RESULT[action]] && r[RESULT[action]].ready !== false ? r[RESULT[action]] : null;
    }, function () { return null; });
    return Promise.race([ask, timeout]);
  }
  function gasPart(action, g) { return action === 'summaryData' ? g.summary : g; }
  function wrap(action, data) {
    var d = Object.assign({}, data, { _src: 'new' });
    return action === 'summaryData' ? { ok: true, summary: d, _src: 'new' } : Object.assign(d, { ok: true });
  }

  /**
   * @param {string} action รายงาน / args = อาร์กิวเมนต์แบบที่ใช้เทียบ / gas() = คำขอเดิมไป Apps Script (Promise)
   * @param {function(object, boolean)} late ผลของ Apps Script ที่มาหลังใช้ผลระบบใหม่ (same = ตัวเลขตรงกัน → ไม่ต้องวาดใหม่)
   * @returns {Promise<object>} คำตอบรูปแบบเดียวกับ Apps Script (ผลระบบใหม่มี _src 'new')
   */
  function prefer(action, args, gas, late) {
    if (!readsUrl() || off() || !RESULT[action]) return gas();
    return readFlags().then(function (f) {
      if (f[action] !== true || wroteRecently()) return gas();
      var gp = gas();
      return readNew(action, args).then(function (fresh) {
        if (!fresh) return gp;
        gp.then(function (g) {
          if (!g || !g.ok || !late) return;
          var same = false;
          try { same = !COMPARE[action](gasPart(action, g), fresh).length; } catch (e) { same = false; }
          try { late(g, same); } catch (e) { /* เงียบ */ }
        }, function () { /* Apps Script ล้ม — ผลระบบใหม่ยังแสดง */ });
        return wrap(action, fresh);
      }, function () { return gp; });
    }, function () { return gas(); });
  }

  // ---------- เฟส A (2026-12-15) โหมดเงาของการออกบิล (ปิดอยู่: config.js ISSUE_SHADOW_URL ว่าง = ไม่มีคำขอเพิ่ม)
  // ส่งคำขอเดียวกับ createDocument (requestId เดียวกัน) ไป Edge Function "issue" แบบไม่รอผล — Edge คำนวณอย่างเดียว ไม่บันทึกบิล
  // ซิงก์รอบหลังเทียบกับบิลจริงของ Apps Script / ล้มหรือช้าอย่างไรก็ไม่กระทบการออกบิลจริง (ไม่ await ไม่จับผล)
  function issueUrl() {
    var c = window.APP_CONFIG || {};
    return String(c.ISSUE_SHADOW_URL || '').trim();
  }
  function issueShadow(body) {
    var u = issueUrl();
    if (!u || typeof fetch !== 'function') return false;
    try {
      var idToken = '';
      try { idToken = liff.getIDToken() || ''; } catch (e) { idToken = ''; }
      var p = fetch(u, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, keepalive: true,
        body: JSON.stringify(Object.assign({}, body, { action: 'shadow', idToken: idToken })) });
      if (p && typeof p.catch === 'function') p.catch(function () {});
      return true;
    } catch (e) {
      return false;
    }
  }

  COMPARE = { summaryData: compareSummary, stockData: compareStock, stockReport: compareReport, profitData: compareProfit, profitBills: compareBills };
  return { after: after, flush: flush, status: status, prefer: prefer, issueShadow: issueShadow, WROTE_KEY: WROTE_KEY, compareSummary: compareSummary, compareStock: compareStock, compareReport: compareReport, compareProfit: compareProfit, compareBills: compareBills, timeMs: timeMs };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Shadow;
