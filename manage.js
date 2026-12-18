/*
 * manage.js — หน้าจัดการข้อมูลบน LIFF จริง (ย้ายจาก public/manage.html ของระบบจำลอง หน้าตาและขั้นตอนเดิม)
 *   แท็บร้านค้า: ค้นหา / เพิ่ม (ลำดับ = สูงสุด + 1 ที่เซิร์ฟเวอร์) / แก้ / ปิด-เปิดใช้งาน — ห้ามลบ เอกสารเก่าไม่เปลี่ยน (snapshot)
 *   แท็บสินค้า: เพิ่ม (บาร์โค้ดห้ามซ้ำ) / แก้ / เลิกขาย — ห้ามลบ
 *   แท็บยกเลิกเอกสาร: ต้องใส่เหตุผลแล้วกดยืนยัน → cancelDocument บันทึกสถานะแล้วตอบทันที
 *     → แสดง "บันทึกการยกเลิกแล้ว กำลังทำ PDF ลายน้ำ…" แล้วเรียก regeneratePdf { replace } เขียนทับ PDF เดิม (ลิงก์เดิม)
 * ต่างจากระบบจำลอง: เรียก Apps Script ผ่าน LiffApp.api (ส่ง idToken) / คำเตือน check digit ของเลขภาษีมาจากเซิร์ฟเวอร์
 * รอบ 6 ข้อ 3.5: หน้าจอหนึ่งของแอปหน้าเดียว (shell.js) — ร้าน / สินค้า / เอกสารจาก AppData (appData ตอนเปิดแอป)
 *   สลับแท็บไม่เรียกเซิร์ฟเวอร์ / บันทึกแล้วแก้ข้อมูลในแอปจากคำตอบ (putShop, putProduct, patchDoc) ไม่โหลดรายการใหม่ทั้งหมด
 * รอบ 10: โหมดใบเงินสด — ร้านของไฟล์ใบเงินสด (ชื่อ ชื่อเต็ม ที่อยู่ โทร) + ยกเลิกใบเงินสด / สินค้าใช้รายการเดียวกับใบกำกับ
 *   สินค้าใหม่เว้นบาร์โค้ดว่างได้ (เซิร์ฟเวอร์สร้างรหัสภายใน NB-xxxx — บนจอแสดง "ไม่มีบาร์โค้ด")
 * รอบ 33: แท็บแจ้งเตือน — แจ้งเตือนลูกหนี้ทาง LINE เปิด/ปิด + จำนวนวัน (debtData / debtAlertSet ของใบกำกับ ใช้ร่วมทั้งสองประเภท)
 */
(function () {
  var esc = LiffApp.esc;
  var CASH = LiffApp.isCash();
  var scr = null;
  var view = null;
  var tabs = null;
  var tab = 'shops';
  var TAB_NAMES = ['shops', 'products', 'cancel', 'alert']; // รอบ 33: + แจ้งเตือน
  var failed = false;
  function $(id) { return scr.$(id); }

  function setTab(t) {
    if (TAB_NAMES.indexOf(t) < 0) t = 'shops';
    tab = t;
    tabs.querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === t); });
    Shell.setParams(scr, t === 'shops' ? {} : { tab: t });
    render();
  }

  function errText(msg) { return LiffApp.errorHtml(msg); }

  /** ข้อผิดพลาดจากเซิร์ฟเวอร์: ไม่มีสิทธิ์ / หมดอายุ → เต็มหน้า, อื่น ๆ → คืน true ให้ผู้เรียกแสดงเอง */
  function fatal(r) {
    if (LiffApp.isDenied(r.code) || r.code === 'token_expired' || r.code === 'no_token' || r.code === 'token_invalid') {
      tabs.classList.add('hidden');
      LiffApp.showApiError(r, scr);
      return true;
    }
    return false;
  }

  var LOADING = { shops: 'กำลังโหลดรายชื่อร้านค้า…', products: 'กำลังโหลดรายการสินค้า…', cancel: 'กำลังโหลดบิลที่ยกเลิกได้…', alert: 'กำลังโหลดการแจ้งเตือน…' };

  var CANCEL_LIMIT = 50; // แท็บยกเลิกเอกสาร: ใบที่ยังไม่ยกเลิก ล่าสุดกี่ใบ

  /** ข้อมูลของแท็บจาก AppData (รูปแบบเดียวกับคำตอบ listShops / listProducts all / listDocuments issued เดิม) */
  function source(t) {
    if (t === 'shops') return { shops: AppData.shops() };
    if (t === 'products') return { products: AppData.products() };
    if (t === 'alert') return {};
    return { documents: AppData.recentDocs().filter(function (d) { return d.status !== 'cancelled'; }).slice(0, CANCEL_LIMIT) };
  }

  /**
   * แสดงรายการของแท็บจากข้อมูลในแอป (ไม่เรียกเซิร์ฟเวอร์ ยกเว้นยังไม่มีข้อมูลเลย)
   * @param {boolean} keepTerm true = ข้อมูลเปลี่ยน (บันทึก / ดึงใหม่) → คงคำค้นและตำแหน่งเลื่อน
   */
  async function render(keepTerm) {
    var t = tab;
    if (!AppData.has()) LiffApp.loading(LOADING[t], view);
    var r = await AppData.ensure();
    if (!r.ok) { failed = true; tabs.classList.add('hidden'); return LiffApp.showApiError(r, scr); }
    failed = false;
    if (tab !== t) return; // เปลี่ยนแท็บไปแล้ว
    tabs.classList.remove('hidden');
    var q = $('q');
    var term = keepTerm === true && q ? q.value : '';
    ({ shops: renderShops, products: renderProducts, cancel: renderCancel, alert: renderAlert })[t](source(t));
    if (term) { var q2 = $('q'); q2.value = term; q2.dispatchEvent(new Event('input')); }
    if (keepTerm !== true) Shell.scrollTop(scr);
    Shell.drawn(scr);
  }

  /** ข้อมูลในแอปเปลี่ยน — กำลังแก้ข้อมูลในแผ่นอยู่ ไม่วาดทับ (วาดหลังปิดแผ่น) / แท็บแจ้งเตือนไม่ใช้ข้อมูลในแอป */
  function update() {
    if (document.querySelector('.sheet-back') || tab === 'alert') return;
    render(true);
  }

  // ---------- ร้านค้า
  function renderShops(r) {
    var rows = r.shops;
    view.innerHTML = '<section class="card"><div class="toolbar"><input type="search" id="q" placeholder="ค้นหาร้าน" autocomplete="off">' +
      '<button type="button" class="btn primary" id="add">' + iconSvg('plus') + '<span>เพิ่มร้าน</span></button></div><ul class="list" id="list"></ul></section>';
    var q = $('q');
    function draw() {
      var list = searchShops(rows, q.value);
      $('list').innerHTML = list.map(function (s) {
        var detail = CASH
          ? '<div class="s">' + esc(s.address || '-') + (s.tel ? ' · ' + esc(s.tel) : '') + '</div>'
          : '<div class="s">สาขา ' + esc(s.branch || '-') + ' · ' + esc(s.tax_id || 'ไม่มีเลขภาษี') + ' · เครดิต ' + (s.credit_days === '' ? 'ค่าเริ่มต้น' : esc(s.credit_days) + ' วัน') + '</div>';
        return '<li role="button" tabindex="0" class="tap item" data-id="' + esc(s.shop_id) + '"><div class="t"><div class="n">' + esc(s.short_name) +
          ' <span class="small muted">#' + esc(s.shop_id) + '</span></div>' + (s.legal_name ? '<div class="s">' + esc(s.legal_name) + '</div>' : '') + detail + '</div>' +
          (s.active ? '' : '<span class="badge gray">ปิด</span>') +
          (!CASH && s.tax_id && !taxIdCheckDigitOk(s.tax_id) ? '<span class="badge amber">เช็กเลขภาษี</span>' : '') + '</li>';
      }).join('') || '<li class="empty">ไม่พบร้าน</li>';
    }
    q.addEventListener('input', draw);
    $('list').addEventListener('click', function (e) {
      var li = e.target.closest('li[data-id]');
      if (li) shopForm(rows.find(function (s) { return String(s.shop_id) === li.dataset.id; }));
    });
    $('add').addEventListener('click', function () { shopForm(null); });
    draw();
  }

  /** ช่องของฟอร์มร้าน: ใบกำกับ (เดิม) / ใบเงินสด (ไม่มีแฟกซ์ สาขา เครดิต เลขภาษี) */
  var SHOP_KEYS = CASH ? ['short_name', 'legal_name', 'address', 'tel'] : ['short_name', 'legal_name', 'address', 'tel', 'fax', 'branch', 'credit_days', 'tax_id'];

  function shopForm(shop) {
    var s = shop || { short_name: '', legal_name: '', address: '', tel: '', fax: '', branch: 'สำนักงานใหญ่', tax_id: '', credit_days: '', active: true };
    var requestId = LiffApp.uuid(); // รอบ 24: 1 ค่าต่อการเปิดฟอร์ม — กดซ้ำ/ส่งใหม่ได้คำตอบเดิม ไม่เพิ่มร้านซ้ำ
    var f = function (key, label, type, extra) {
      return '<div class="field"><label class="f" for="f-' + key + '">' + label + '</label><input type="' + (type || 'text') + '" id="f-' + key + '" value="' + esc(s[key]) + '"' + (extra || '') + '></div>';
    };
    var sh = LiffApp.sheet(shop ? 'แก้ไขร้าน #' + shop.shop_id : 'เพิ่มร้านใหม่',
      (shop ? '<div class="alert warn small" style="margin-bottom:10px">มีผลกับบิลใหม่เท่านั้น บิลเก่าไม่เปลี่ยน</div>' : '') +
      f('short_name', 'ชื่อร้านค้า (ชื่อย่อ ใช้ค้นหา)') +
      f('legal_name', 'ชื่อเต็มบนบิล') +
      '<div class="field"><label class="f" for="f-address">ที่อยู่ (บรรทัดเดียว)</label><textarea id="f-address" rows="3">' + esc(s.address) + '</textarea><div class="hint" id="addr-preview"></div></div>' +
      (CASH
        ? f('tel', 'โทรศัพท์', 'tel')
        : '<div class="two">' + f('tel', 'โทรศัพท์', 'tel') + f('fax', 'แฟกซ์', 'tel') + '</div>' +
          '<div class="two">' + f('branch', 'สาขา', 'text', ' placeholder="สำนักงานใหญ่ หรือ 00001"') + f('credit_days', 'เครดิต (วัน)', 'number', ' min="0" inputmode="numeric" placeholder="ว่าง = ค่าเริ่มต้น"') + '</div>' +
          f('tax_id', 'เลขประจำตัวผู้เสียภาษี (13 หลัก หรือว่าง)', 'text', ' inputmode="numeric"')) +
      '<div class="field"><label class="chk"><input type="checkbox" id="f-active"' + (s.active ? ' checked' : '') + '> ใช้งานอยู่</label></div>' +
      '<div id="f-msg"></div>',
      '<button type="button" class="btn grow" data-close>ยกเลิก</button><button type="button" class="btn primary grow" id="f-save">บันทึก</button>');
    var addr = sh.el.querySelector('#f-address');
    function preview() {
      var p = splitAddress(addr.value);
      sh.el.querySelector('#addr-preview').innerHTML = 'บนบิล: <b>' + esc(p[0]) + '</b><br>' + (p[1] ? '<b>' + esc(p[1]) + '</b>' : '');
    }
    addr.addEventListener('input', preview);
    preview();
    sh.el.querySelector('#f-save').addEventListener('click', async function () {
      var btn = this;
      var payload = { active: sh.el.querySelector('#f-active').checked };
      SHOP_KEYS.forEach(function (k) { payload[k] = sh.el.querySelector('#f-' + k).value; });
      if (shop) payload.shop_id = shop.shop_id;
      btn.disabled = true;
      btn.textContent = 'กำลังบันทึก…';
      var r = await LiffApp.api('upsertShop', { shop: payload, requestId: requestId });
      btn.disabled = false;
      btn.textContent = 'บันทึก';
      if (!r.ok) {
        if (fatal(r)) { sh.close(); return; }
        sh.el.querySelector('#f-msg').innerHTML = '<div class="alert err" id="f-error">' + errText(r.error) + '</div>';
        return;
      }
      sh.close();
      LiffApp.toast((r.created ? 'เพิ่มร้าน #' + r.shop.shop_id + ' แล้ว' : 'บันทึกแล้ว') + (r.warnings.length ? '\n' + r.warnings.join('\n') : ''), r.warnings.length > 0);
      AppData.putShop(r.shop); // แก้เฉพาะร้านนี้ในแอป → รายการวาดใหม่
    });
  }

  // ---------- สินค้า
  function renderProducts(r) {
    var rows = r.products;
    view.innerHTML = '<section class="card"><p class="small muted" style="margin-top:0" id="products-note">สินค้าใช้ร่วมกันทั้งใบเงินสดและใบกำกับภาษี</p>' +
      '<div class="toolbar"><input type="search" id="q" placeholder="ค้นหาสินค้า" autocomplete="off">' +
      '<button type="button" class="btn primary" id="add">' + iconSvg('plus') + '<span>เพิ่มสินค้า</span></button></div>' +
      '<div class="bf-row"><button type="button" class="btn" id="brands-btn">รายชื่อยี่ห้อ</button>' + // รอบ 40
      '<button type="button" class="btn" id="bf-btn">เติมยี่ห้อให้สินค้า</button></div>' + // รอบ 42
      '<p class="small muted hidden" id="cost-audit"></p>' + // รอบ 44: ผลตรวจระบบต้นทุนล่าสุด
      '<ul class="list" id="list"></ul></section>' +
      '<section class="card hidden" id="shadow-card"></section>'; // จุด B: ผลเทียบกับระบบใหม่ (เฉพาะคนที่ api ให้ผ่าน)
    var q = $('q');
    function draw() {
      var term = q.value.trim().toLowerCase();
      $('list').innerHTML = rows.filter(function (p) {
        return !term || (p.name + ' ' + printedBarcode(p.barcode) + ' ' + (p.brand || '')).toLowerCase().indexOf(term) >= 0;
      }).map(function (p) {
        return '<li role="button" tabindex="0" class="tap item" data-bc="' + esc(p.barcode) + '"><div class="t"><div class="n">' + esc(p.name) + '</div>' +
          '<div class="s">' + esc(printedBarcode(p.barcode) || 'ไม่มีบาร์โค้ด') + ' · ' + esc(p.unit) + (p.brand ? ' · ' + esc(p.brand) : '') + '</div></div><div class="right"><b class="num">' + formatMoney(p.price) + '</b><br>' +
          (p.active ? '' : '<span class="badge gray">เลิกขาย</span>') + '</div></li>';
      }).join('') || '<li class="empty">ไม่พบสินค้า</li>';
    }
    q.addEventListener('input', draw);
    $('list').addEventListener('click', function (e) {
      var li = e.target.closest('li[data-bc]');
      if (li) productForm(rows.find(function (p) { return p.barcode === li.dataset.bc; }), rows);
    });
    $('add').addEventListener('click', function () { productForm(null, rows); });
    $('brands-btn').addEventListener('click', knownBrandsForm);
    $('bf-btn').addEventListener('click', brandFillFlow);
    draw();
    auditLine();
    shadowCard();
  }

  /**
   * จุด B (ย้ายฐานข้อมูล): การ์ด "เทียบกับระบบใหม่" — เห็นเมื่อ api ของ Supabase ให้ผ่าน (รายชื่อ ALLOWED_LINE_USER_IDS + สถานะ TRUE ในแท็บผู้ใช้ / ปฏิเสธ = ไม่แสดง)
   * ปิด (config.js ไม่มี SHADOW_API_URL) / ล่ม = ไม่แสดง ไม่กระทบหน้านี้
   */
  async function shadowCard() {
    if (typeof Shadow !== 'object') return;
    Shadow.flush(); // ผลเทียบที่ค้าง (รอรอบซิงก์) ลองอีกครั้ง
    var r = await Shadow.status();
    var box = $('shadow-card');
    if (!box || !r) return;
    var mark = function (ok) { return '<span class="badge' + (ok ? '' : ' gray') + '">' + (ok ? 'ผ่าน' : 'ยังไม่') + '</span>'; };
    var dayText = function (iso) { return typeof formatThaiDateShort === 'function' ? formatThaiDateShort(iso) : iso; };
    // api รุ่นก่อนรายงานสต็อก (มีแค่ verdict ของสรุปยอดขาย) → แสดงเฉพาะสรุปยอดขาย
    var reports = r.reports || { summaryData: r.verdict || {} };
    var NAMES = [['summaryData', 'สรุปยอดขาย'], ['stockData', 'รายการสต็อก'], ['stockReport', 'รายงานสต็อก'], ['profitData', 'การ์ดกำไร'], ['profitBills', 'กำไรรายบิล']].filter(function (x) { return reports[x[0]]; });
    var all = NAMES.every(function (x) { return reports[x[0]].passed; });
    var first = reports[NAMES[0][0]] || {};
    var rep = reports.stockReport && reports.stockReport.periods;
    var prof = reports.profitData && reports.profitData.periods;
    var EXTRA = { thisyear: 'ปีนี้', year: 'ปีอื่น', day: 'เลือกวัน', pick: 'เลือกเดือน' };
    var extras = prof ? (prof.seen || []).filter(function (p) { return EXTRA[p]; }).map(function (p) { return EXTRA[p]; }) : [];
    // 2026-11-27: การเทียบที่ถูกข้าม แยกตามเหตุผล (api รุ่นก่อนไม่มี = ไม่แสดง) / วันนับตามเวลาที่เปิดหน้า
    var SKIPS = [['no_sync', 'ไม่มีรอบซิงก์ใหม่'], ['changed', 'ข้อมูลเปลี่ยนหลังเวลาอ่าน'], ['other', 'อื่น ๆ']];
    var skipOf = function (d) { var k = d.skips || {}; return SKIPS.reduce(function (n, x) { return n + Number(k[x[0]] || 0); }, 0); };
    var days = (r.days || []).filter(function (d) { return d.bills > 0 || d.checks > 0 || (d.by && Object.keys(d.by).length) || skipOf(d) > 0; }).slice(0, 7);
    var cnt = function (d, a) { var x = d.by && d.by[a]; return x ? x : (a === 'summaryData' ? { checks: d.checks || 0, bad: d.bad || 0 } : { checks: 0, bad: 0 }); };
    box.innerHTML = '<h2>เทียบกับระบบใหม่</h2>' +
      '<p id="shadow-verdict"><b class="' + (all ? 'audit-ok' : 'audit-bad') + '">' + (all ? 'ผ่านเกณฑ์สลับแล้วทุกรายงาน' : 'ยังไม่ผ่านเกณฑ์สลับ') + '</b></p>' +
      '<ul class="list shadow-crit" id="shadow-crit">' + NAMES.map(function (x) {
        var v = reports[x[0]];
        return '<li data-report="' + x[0] + '"><span class="grow">' + esc(x[1]) + ': ตรงติดกัน ' + (v.streak || 0) + ' จาก 3 วันทำการ</span>' + mark(!!v.passed) + '</li>';
      }).join('') +
      '<li><span class="grow">ในช่วงนั้นมียกเลิกบิล</span>' + mark(first.cancelled) + '</li>' +
      '<li><span class="grow">ในช่วงนั้นมีแก้ต้นทุนมือ</span>' + mark(first.costEdited) + '</li>' +
      '<li><span class="grow">ซิงก์ไม่มีรายการค้าง</span>' + mark(first.queueEmpty) + '</li></ul>' +
      (rep ? '<p class="small muted" id="shadow-periods">รายงานสต็อกที่เทียบแล้ว: วันนี้ ' + (rep.today ? 'แล้ว' : 'ยัง') + ' · เดือน ' + (rep.month ? 'แล้ว' : 'ยัง') +
        '<br>วันนี้: ที่แท็บรายงาน กด "เลือกวันเอง" แล้วเลือกวันนี้วันเดียว / เดือน: กด "เดือนนี้" หรือ "เลือกเดือน"</p>' : '') +
      (prof ? '<p class="small muted" id="shadow-profit-periods">การ์ดกำไรที่เทียบแล้ว: วันนี้ ' + (prof.today ? 'แล้ว' : 'ยัง') + ' · เดือนนี้ ' + (prof.month ? 'แล้ว' : 'ยัง') +
        (extras.length ? ' · เสริม: ' + esc(extras.join(', ')) : '') + '<br>ที่หน้าสรุป กด "วันนี้" และ "เดือนนี้" อย่างละครั้ง (ปีนี้ / เลือกวัน นับเสริม)</p>' : '') +
      (days.length ? '<p class="small muted">วันที่มีบิล: เทียบ / ไม่ตรง (' + NAMES.map(function (x) { return x[1]; }).join(' · ') + ')</p><ul class="list small" id="shadow-days">' + days.map(function (d) {
        var bad = NAMES.reduce(function (n, x) { return n + cnt(d, x[0]).bad; }, 0);
        return '<li><span class="grow">' + esc(dayText(d.day)) + ' · บิล ' + d.bills + '</span><span>เทียบ ' + NAMES.map(function (x) { return cnt(d, x[0]).checks; }).join(' · ') +
          (bad ? ' · <b class="audit-bad">ไม่ตรง ' + bad + '</b>' : '') + (skipOf(d) ? ' · ข้าม ' + skipOf(d) : '') + '</span></li>';
      }).join('') + '</ul>' : '<p class="small muted" id="shadow-days">ยังไม่มีผลเทียบ เปิดหน้าสรุป / หน้าสต็อกแล้วรอรอบซิงก์ถัดไป</p>') +
      (r.skips ? '<p class="small muted" id="shadow-skips">ข้ามการเทียบ (14 วัน): ' + SKIPS.map(function (x) { return esc(x[1]) + ' ' + Number(r.skips[x[0]] || 0); }).join(' · ') +
        (r.touchAt ? '<br>สัญญาณซิงก์ล่าสุด ' + esc(r.touchAt) + ' น.' : '') + '</p>' : '') +
      ((r.diffs || []).length ? '<p class="small muted">ช่องที่ไม่ตรงล่าสุด</p><ul class="list small" id="shadow-diffs">' + r.diffs.slice(0, 5).map(function (x) {
        var name = (NAMES.filter(function (n) { return n[0] === x.action; })[0] || [])[1];
        return '<li><span class="grow">' + (name ? esc(name) + ' · ' : '') + esc(x.path) + '</span><span>' + esc(x.note) + '</span></li>';
      }).join('') + '</ul>' : '') + issueBox(r.issue);
    box.classList.remove('hidden');
  }

  /**
   * เฟส A (2026-12-15): ระบบออกบิลใหม่ — บิลที่รอเข้าชีต + ผลเทียบโหมดเงา 14 วัน (api รุ่นก่อน / ฐานยังไม่ลง migration = ไม่แสดง)
   */
  function issueBox(x) {
    if (!x || typeof x !== 'object') return '';
    var v = x.shadow || {};
    var n = function (k) { return Number(v[k] || 0); };
    var late = Number(x.pending || 0) > 0 && Number(x.oldestMin || 0) >= 10;
    return '<h3 id="issue-head">ระบบออกบิลใหม่</h3><ul class="list small" id="issue-status">' +
      '<li><span class="grow">บิลที่รอเข้าชีต: </span><b id="issue-pending" class="' + (late ? 'audit-bad' : '') + '">' + Number(x.pending || 0) + ' ใบ' +
        (Number(x.pending || 0) > 0 ? ' (ค้างนานสุด ' + Number(x.oldestMin || 0) + ' นาที)' : '') + '</b></li>' +
      '<li><span class="grow">เทียบเงา 14 วัน: </span><span id="issue-shadow">ตรง ' + n('match') + ' · ไม่ตรง ' + (n('mismatch') + n('fallback_but_gas_ok') + n('edge_ok_gas_none')) +
        ' · ข้าม ' + (n('skip_stale') + n('no_bill')) + ' · ส่งระบบเดิมตามคาด ' + n('fallback_expected') + ' · รอเทียบ ' + n('waiting') + '</span></li>' +
      (x.lastBad ? '<li><span class="grow">ไม่ตรงล่าสุด: </span><span>' + esc(x.lastBad) + ' น.</span></li>' : '') + '</ul>';
  }

  /** รอบ 44: "ตรวจต้นทุนล่าสุด: ปกติ / ผิดปกติ N รายการ (วันที่)" — ยังไม่ได้เปิดระบบต้นทุน / ยังไม่เคยตรวจ / โหลดไม่ได้ = ไม่แสดง */
  var auditOnce = null; // ขอครั้งเดียวต่อการเปิดแอป (สลับแท็บไม่ขอซ้ำ)
  async function auditLine() {
    if (!auditOnce) auditOnce = tapi('costSettings', {}).then(function (x) { if (!x.ok) auditOnce = null; return x; });
    var r = await auditOnce;
    var p = $('cost-audit');
    if (!p || !r.ok || !r.ready || !r.lastAudit) return;
    var a = r.lastAudit;
    p.innerHTML = 'ตรวจต้นทุนล่าสุด: <b class="' + (a.ok ? 'audit-ok' : 'audit-bad') + '">' + (a.ok ? 'ปกติ' : 'ผิดปกติ ' + a.count + ' รายการ') + '</b> (' +
      esc(formatThaiDateShort(String(a.at).slice(0, 10))) + ')';
    p.classList.remove('hidden');
  }

  // รอบ 53: ส่วน "ตั้งค่าต้นทุน" ในหน้านี้ลบแล้ว — วันเริ่มคิดต้นทุน / cost_vat_mode / profit_sales_vat_mode แก้ที่ชีตแท็บ "ตั้งค่า" เท่านั้น

  /**
   * รอบ 40: ยี่ห้อที่รู้จัก (แท็บตั้งค่าของใบกำกับ ใช้ร่วมทั้งสองประเภท) — เมนู "เติมยี่ห้อ" ในชีตหาคำเหล่านี้ในชื่อสินค้า
   * เพิ่ม: พิมพ์แล้วกด "เพิ่ม" (หรือ Enter) / ลบ: ปุ่ม × / บันทึกทั้งรายการครั้งเดียว (setKnownBrands)
   */
  async function knownBrandsForm() {
    var list = [];
    var sh = LiffApp.sheet('รายชื่อยี่ห้อ',
      '<p class="small muted" style="margin-top:0">เมนู "เติมยี่ห้อ" ในชีตจะหาชื่อเหล่านี้ในชื่อสินค้า แล้วใส่ยี่ห้อให้</p>' +
      '<div class="kb-add"><input type="text" id="kb-input" maxlength="50" autocomplete="off" placeholder="พิมพ์ชื่อยี่ห้อ" aria-label="ชื่อยี่ห้อที่จะเพิ่ม">' +
      '<button type="button" class="btn" id="kb-add">' + iconSvg('plus') + '<span>เพิ่ม</span></button></div>' +
      '<ul class="list kb-list" id="kb-list"><li class="empty">กำลังโหลด…</li></ul><div id="kb-in"></div><div id="kb-msg"></div>' +
      '<button type="button" class="btn block" id="kb-fill" disabled>เติมยี่ห้อให้สินค้า</button>', // รอบ 42: บันทึกรายชื่อ (ถ้าแก้) แล้วดูตัวอย่าง
      '<button type="button" class="btn grow" data-close>ยกเลิก</button><button type="button" class="btn primary grow" id="kb-save" disabled>บันทึก</button>');
    var el = function (sel) { return sh.el.querySelector(sel); };
    function draw() {
      el('#kb-list').innerHTML = list.length ? list.map(function (b, i) {
        return '<li class="kb-item"><span class="grow">' + esc(b) + '</span><button type="button" class="btn ghost kb-del" data-i="' + i + '" aria-label="ลบ ' + esc(b) + '">' + iconSvg('x') + '</button></li>';
      }).join('') : '<li class="empty">ยังไม่มีรายชื่อยี่ห้อ</li>';
    }
    function msg(text, bad) { el('#kb-msg').innerHTML = text ? '<div class="alert ' + (bad ? 'err' : 'warn') + '" id="kb-error" style="margin-top:10px">' + errText(text) + '</div>' : ''; }
    function add() {
      var v = el('#kb-input').value.trim();
      if (!v) return;
      var key = v.toLowerCase().split(' ').join('');
      if (list.some(function (b) { return b.toLowerCase().split(' ').join('') === key; })) { msg('มียี่ห้อ "' + v + '" อยู่แล้ว'); return; }
      list.push(v);
      el('#kb-input').value = '';
      msg('');
      draw();
      el('#kb-input').focus();
    }
    el('#kb-add').addEventListener('click', add);
    el('#kb-input').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    el('#kb-list').addEventListener('click', function (e) {
      var b = e.target.closest('.kb-del');
      if (!b) return;
      list.splice(Number(b.dataset.i), 1);
      draw();
    });
    var r = await tapi('knownBrands', {});
    if (!r.ok) {
      if (fatal(r)) { sh.close(); return; }
      el('#kb-list').innerHTML = '';
      return msg(r.error || 'โหลดไม่สำเร็จ ลองอีกครั้ง', true);
    }
    list = r.known.slice();
    var loaded = JSON.stringify(list);
    draw();
    el('#kb-in').innerHTML = r.inProducts.length ? '<p class="small muted" id="kb-products">ยี่ห้อที่ใส่ในสินค้าแล้ว (รวมให้เอง ไม่ต้องเพิ่ม): ' + esc(r.inProducts.join(', ')) + '</p>' : '';
    el('#kb-save').disabled = false;
    el('#kb-fill').disabled = false;
    /** บันทึกรายชื่อ — true = สำเร็จ */
    async function save(btn, label) {
      if (el('#kb-input').value.trim()) add(); // พิมพ์ค้างไว้แต่ยังไม่กดเพิ่ม
      btn.disabled = true;
      btn.textContent = 'กำลังบันทึก…';
      var s = await tapi('setKnownBrands', { brands: list });
      btn.disabled = false;
      btn.textContent = label;
      if (!s.ok) {
        if (fatal(s)) { sh.close(); return false; }
        msg(s.error || 'บันทึกไม่สำเร็จ ลองอีกครั้ง', true);
        return false;
      }
      LiffApp.toast('บันทึกรายชื่อยี่ห้อแล้ว ' + s.known.length + ' ยี่ห้อ');
      return true;
    }
    el('#kb-save').addEventListener('click', async function () {
      if (await save(this, 'บันทึก')) sh.close();
    });
    el('#kb-fill').addEventListener('click', async function () {
      if (el('#kb-input').value.trim()) add();
      if (JSON.stringify(list) !== loaded && !(await save(this, 'เติมยี่ห้อให้สินค้า'))) return;
      sh.close();
      brandFillFlow();
    });
  }

  /**
   * รอบ 42: เติมยี่ห้อให้สินค้า (เหมือนเมนูชีต "เติมยี่ห้อ") — ดูตัวอย่างก่อน (brandFill dryRun) → "ยืนยันเติม" → สรุปผล
   * ตรงหลายยี่ห้อ / ยังไม่มียี่ห้อ แตะเพื่อเลือกเองในฟอร์มสินค้า / requestId ต่อการเปิดแผ่น (กดสองครั้ง = เติมครั้งเดียว)
   */
  async function brandFillFlow() {
    var requestId = LiffApp.uuid();
    var sh = LiffApp.sheet('เติมยี่ห้อให้สินค้า', '<div id="bf-body"></div><div id="bf-msg"></div>',
      '<button type="button" class="btn grow" data-close id="bf-cancel">ยกเลิก</button><button type="button" class="btn primary grow" id="bf-ok" disabled>ยืนยันเติม</button>');
    sh.el.classList.add('bf-sheet');
    var el = function (sel) { return sh.el.querySelector(sel); };
    var byName = function (a, b) { return a.localeCompare(b, 'th'); };
    LiffApp.loading('กำลังตรวจชื่อสินค้า…', el('#bf-body'));
    function item(x, extra) {
      return '<li role="button" tabindex="0" class="tap item" data-bc="' + esc(x.barcode) + '"><div class="t"><div class="n">' + esc(x.name) + '</div>' +
        (extra ? '<div class="s">' + esc(extra) + '</div>' : '') + '</div></li>';
    }
    function rest(r) {
      return (r.many.length ? '<h3 class="bf-h" id="bf-many-h">ชื่อตรงหลายยี่ห้อ ' + r.many.length + ' รายการ (ไม่เติม แตะเพื่อเลือกเอง)</h3><ul class="list" id="bf-many">' +
          r.many.map(function (x) { return item(x, x.brands.join(' / ')); }).join('') + '</ul>' : '') +
        (r.noneItems.length ? '<h3 class="bf-h" id="bf-none-h">ยังไม่มียี่ห้อ ' + r.noneItems.length + ' รายการ (แตะเพื่อใส่เอง)</h3><ul class="list" id="bf-none">' +
          r.noneItems.map(function (x) { return item(x); }).join('') + '</ul>' : '');
    }
    function fail(text) { el('#bf-msg').innerHTML = '<div class="alert err" id="bf-error">' + errText(text) + '</div>'; }
    // แตะสินค้าที่ต้องเลือกเอง → ฟอร์มสินค้า / ปิดแผ่น → วาดรายการสินค้าใหม่ (ระหว่างแผ่นเปิดอยู่ update() ไม่วาด)
    sh.el.addEventListener('click', function (e) {
      if (e.target === sh.el || (e.target.closest && e.target.closest('[data-close]'))) { setTimeout(update, 0); return; }
      var li = e.target.closest && e.target.closest('#bf-many li[data-bc], #bf-none li[data-bc]');
      if (!li) return;
      var p = AppData.products().find(function (x) { return x.barcode === li.dataset.bc; });
      sh.close();
      if (p) productForm(p, AppData.products());
    });
    var dry = await tapi('brandFill', { dryRun: true });
    if (!dry.ok) {
      if (fatal(dry)) { sh.close(); return; }
      el('#bf-body').innerHTML = '';
      return fail(dry.error || 'ตรวจไม่สำเร็จ ลองอีกครั้ง');
    }
    var groups = {};
    dry.fills.forEach(function (x) { (groups[x.brand] = groups[x.brand] || []).push(x); });
    el('#bf-body').innerHTML = '<p id="bf-sum" style="margin-top:0"><b>' + (dry.filled ? 'จะเติมยี่ห้อ ' + dry.filled + ' รายการ' : 'ไม่มีสินค้าที่เติมยี่ห้อได้') + '</b></p>' +
      (dry.filled ? '<p class="small muted">เติมเฉพาะสินค้าที่ยังไม่มียี่ห้อ ไม่แก้ยี่ห้อที่ใส่ไว้แล้ว</p><div id="bf-plan">' + Object.keys(groups).sort(byName).map(function (b) {
        return '<h3 class="bf-h">' + esc(b) + ' (' + groups[b].length + ')</h3><ul class="list bf-plan">' +
          groups[b].map(function (x) { return '<li class="item" data-bc="' + esc(x.barcode) + '"><div class="n">' + esc(x.name) + '</div></li>'; }).join('') + '</ul>';
      }).join('') + '</div>' : '') + rest(dry);
    if (!dry.filled) { el('#bf-ok').classList.add('hidden'); el('#bf-cancel').textContent = 'ปิด'; }
    else el('#bf-ok').disabled = false;
    el('#bf-ok').addEventListener('click', async function () {
      var btn = this;
      btn.disabled = true;
      btn.textContent = 'กำลังเติม…';
      var r = await tapi('brandFill', { requestId: requestId });
      if (!r.ok) {
        btn.disabled = false;
        btn.textContent = 'ยืนยันเติม';
        if (fatal(r)) { sh.close(); return; }
        return fail(r.error || 'เติมไม่สำเร็จ ลองอีกครั้ง');
      }
      // ข้อมูลในแอป + หน้าสต็อกดึงใหม่ (จัดกลุ่มตามยี่ห้อใหม่ทันที)
      (r.products || []).forEach(function (p) {
        var old = AppData.products().find(function (x) { return x.barcode === p.barcode; });
        if (old && (old.brand || '') !== (p.brand || '')) AppData.putProduct(Object.assign({}, old, { brand: p.brand }));
      });
      document.dispatchEvent(new Event('app:stock-stale'));
      btn.classList.add('hidden');
      el('#bf-cancel').textContent = 'ปิด';
      el('#bf-msg').innerHTML = '';
      el('#bf-body').innerHTML = '<div class="alert ok" id="bf-done">' + (r.filled ? 'เติมยี่ห้อแล้ว ' + r.filled + ' รายการ' : 'ไม่มีสินค้าที่ต้องเติมแล้ว') + '</div>' +
        (r.filled ? '<ul class="list" id="bf-counts">' + Object.keys(r.byBrand).sort(byName).map(function (b) {
          return '<li class="item"><div class="n grow">' + esc(b) + '</div><b class="num">' + r.byBrand[b] + ' รายการ</b></li>';
        }).join('') + '</ul>' : '') + rest(r);
      sh.el.querySelector('.body').scrollTop = 0;
    });
  }

  /** รอบ 39: ยี่ห้อที่มีอยู่แล้ว (ไม่ซ้ำ ไม่สนตัวพิมพ์) เรียง ก-ฮ — ตัวเลือกของช่องยี่ห้อ (พิมพ์ใหม่ได้) */
  function brandsOf(rows) {
    var seen = {};
    return (rows || []).map(function (p) { return String(p.brand || '').trim(); }).filter(function (b) {
      var k = b.toLowerCase();
      if (!b || seen[k]) return false;
      seen[k] = true;
      return true;
    }).sort(function (a, b) { return a.localeCompare(b, 'th'); });
  }

  function productForm(p, rows) {
    var v = p || { barcode: '', name: '', unit: 'ลัง', price: '', active: true, brand: '' };
    var requestId = LiffApp.uuid(); // รอบ 24: กันเพิ่มสินค้าซ้ำ (สินค้าไม่มีบาร์โค้ดได้รหัส NB- ใหม่ทุกครั้ง)
    var shown = p ? printedBarcode(v.barcode) : '';
    var sh = LiffApp.sheet(p ? 'แก้ไขสินค้า' : 'เพิ่มสินค้าใหม่',
      '<div class="field"><label class="f" for="p-barcode">บาร์โค้ดลัง' + (p ? '' : ' (ไม่บังคับ)') + '</label><input type="text" id="p-barcode" inputmode="numeric" value="' + esc(shown) + '"' +
      (p ? ' disabled' + (shown ? '' : ' placeholder="ไม่มีบาร์โค้ด"') : ' placeholder="เว้นว่างได้ ระบบสร้างรหัสให้"') + '>' +
      (p ? '<div class="hint">แก้บาร์โค้ดไม่ได้ ถ้าผิดให้เพิ่มสินค้าใหม่ แล้วปิด "ยังขายอยู่" ของอันเดิม</div>' : '') + '</div>' +
      '<div class="field"><label class="f" for="p-name">รายการสินค้า</label><input type="text" id="p-name" value="' + esc(v.name) + '"></div>' +
      '<div class="two"><div><label class="f" for="p-unit">หน่วย</label><input type="text" id="p-unit" value="' + esc(v.unit) + '" list="units"></div>' +
      '<div><label class="f" for="p-price">ราคา' + (CASH ? '' : ' (รวม VAT)') + '</label><input type="number" id="p-price" class="num" min="0" step="any" inputmode="decimal" placeholder="0.00" value="' + esc(v.price) + '"></div></div>' +
      '<datalist id="units"><option value="ลัง"><option value="กล่อง"><option value="แพ็ค"></datalist>' +
      // รอบ 39: ยี่ห้อ/หมวด — เลือกจากที่มี หรือพิมพ์ใหม่ (หน้าสต็อกจัดกลุ่มตามช่องนี้ / เว้นว่าง = ไม่ระบุยี่ห้อ)
      '<div class="field"><label class="f" for="p-brand">ยี่ห้อ/หมวด (ไม่บังคับ)</label><input type="text" id="p-brand" maxlength="50" list="brands" autocomplete="off" placeholder="เลือกหรือพิมพ์ใหม่" value="' + esc(v.brand || '') + '">' +
      '<datalist id="brands">' + brandsOf(rows).map(function (b) { return '<option value="' + esc(b) + '">'; }).join('') + '</datalist>' +
      '<div class="hint">หน้าสต็อกจัดกลุ่มสินค้าตามช่องนี้</div></div>' +
      '<div class="field"><label class="chk"><input type="checkbox" id="p-active"' + (v.active ? ' checked' : '') + '> ยังขายอยู่</label></div><div id="p-msg"></div>',
      '<button type="button" class="btn grow" data-close>ยกเลิก</button><button type="button" class="btn primary grow" id="p-save">บันทึก</button>');
    sh.el.querySelector('#p-save').addEventListener('click', async function () {
      var btn = this;
      var product = {
        barcode: p ? p.barcode : sh.el.querySelector('#p-barcode').value, // แก้สินค้า: รหัสเดิม (รวมรหัสภายใน NB-xxxx)
        name: sh.el.querySelector('#p-name').value,
        unit: sh.el.querySelector('#p-unit').value,
        price: sh.el.querySelector('#p-price').value.trim() || '0', // รอบ 13: ช่องว่าง = 0
        active: sh.el.querySelector('#p-active').checked,
        brand: sh.el.querySelector('#p-brand').value.trim()
      };
      btn.disabled = true;
      btn.textContent = 'กำลังบันทึก…';
      var r = await LiffApp.api('upsertProduct', { mode: p ? 'update' : 'create', product: product, requestId: requestId });
      btn.disabled = false;
      btn.textContent = 'บันทึก';
      if (!r.ok) {
        if (fatal(r)) { sh.close(); return; }
        sh.el.querySelector('#p-msg').innerHTML = '<div class="alert err" id="p-error">' + errText(r.error) + '</div>';
        return;
      }
      sh.close();
      LiffApp.toast((r.created ? 'เพิ่มสินค้าแล้ว' : 'บันทึกแล้ว') + (r.warnings.length ? '\n' + r.warnings.join('\n') : ''), r.warnings.length > 0);
      AppData.putProduct(r.product);
    });
  }

  // ---------- ยกเลิกเอกสาร
  function renderCancel(r) {
    view.innerHTML =
      '<section class="card"><p class="small muted" style="margin-top:0" id="cancel-note">บิลที่ออกแล้วลบไม่ได้ ถ้าออกผิดให้ยกเลิก แล้วออกใบใหม่<br>บิลที่ยกเลิกจะยังอยู่ในประวัติ และ PDF จะมีคำว่า "ยกเลิก"</p>' +
      '<div class="toolbar"><input type="search" id="q" inputmode="' + (CASH ? 'text' : 'numeric') + '" placeholder="กรองด้วยเลขที่" autocomplete="off"></div>' +
      '<ul class="list" id="list"></ul></section>';
    var q = $('q');
    function draw() {
      var term = q.value.replace(/[^0-9-]/g, ''); // ใบเงินสดมีขีด เช่น 1069-15
      $('list').innerHTML = r.documents.filter(function (d) { return !term || String(d.doc_no).indexOf(term) >= 0; }).map(function (d) {
        return '<li class="item" data-no="' + esc(d.doc_no) + '" data-dt="' + esc(d.doc_type || '') + '"><div class="t"><div class="n">' + esc(LiffApp.docLabel(d.doc_no, d.doc_type)) + ' · ' + esc(d.shop_short_name) + '</div>' +
          '<div class="s">' + formatThaiDate(d.doc_date) + ' · ' + formatMoney(d.total) + ' บาท</div></div>' +
          (d.hasPdf ? '<a class="btn sm" href="' + esc(LiffApp.viewHref(d.doc_no, d.doc_type)) + '">' + iconSvg('file') + '<span>PDF</span></a>' : '<span class="badge amber">ไม่มี PDF</span>') +
          '<button type="button" class="btn sm danger" data-cancel="' + esc(d.doc_no) + '" data-dt="' + esc(d.doc_type || '') + '">ยกเลิก</button></li>';
      }).join('') || '<li class="empty">ไม่มีบิลที่ยกเลิกได้</li>';
    }
    q.addEventListener('input', draw);
    $('list').addEventListener('click', function (e) {
      var b = e.target.closest('[data-cancel]');
      if (b) cancelForm(r.documents.find(function (d) { return LiffApp.sameDoc(d, b.dataset.cancel, b.dataset.dt); })); // รอบ 24: เลขที่ + ประเภท
    });
    draw();
  }

  function cancelForm(d) {
    var sh = LiffApp.sheet('ยกเลิกบิล ' + LiffApp.docLabel(d.doc_no, d.doc_type),
      '<p style="margin-top:0">' + esc(d.shop_legal_name || d.shop_short_name) + '<br><span class="muted">' + formatThaiDate(d.doc_date) + ' · ' + formatMoney(d.total) + ' บาท</span></p>' +
      '<label class="f" for="reason">เหตุผลที่ยกเลิก (ต้องระบุ)</label><textarea id="reason" rows="3" maxlength="200" placeholder="เช่น ออกผิดร้าน, ลูกค้าคืนสินค้า"></textarea><div id="c-msg" style="margin-top:8px"></div>',
      '<button type="button" class="btn grow" data-close>ไม่ยกเลิก</button><button type="button" class="btn danger grow" id="c-ok">ยืนยันยกเลิก</button>');
    var reason = sh.el.querySelector('#reason');
    var msg = sh.el.querySelector('#c-msg');
    var ok = sh.el.querySelector('#c-ok');
    // ขั้น 1: บันทึกการยกเลิก (เซิร์ฟเวอร์ตอบทันที) → ขั้น 2: ทำ PDF ลายน้ำ (regeneratePdf replace) ต่อเอง
    ok.addEventListener('click', async function () {
      if (ok.dataset.done) return sh.close();
      if (ok.dataset.retry) return makePdf();
      if (!reason.value.trim()) { msg.innerHTML = '<div class="alert err" id="c-error">กรุณาระบุเหตุผลที่ยกเลิก</div>'; return; }
      ok.disabled = true;
      ok.textContent = 'กำลังบันทึกการยกเลิก…';
      var r = await LiffApp.api('cancelDocument', { docNo: LiffApp.docParam(d.doc_no), docType: LiffApp.isCash() ? '' : d.doc_type || '', reason: reason.value });
      if (!r.ok) {
        ok.disabled = false;
        ok.textContent = 'ยืนยันยกเลิก';
        if (fatal(r)) { sh.close(); return; }
        msg.innerHTML = '<div class="alert err" id="c-error">' + errText(r.error) + '</div>';
        return;
      }
      reason.disabled = true;
      stockNote = r.stockMessage || r.stockReturnNote || ''; // รอบ 21: "คืนสต็อกแล้ว N รายการ" / ออกก่อนเริ่มนับ / ยังตัดไม่ครบ
      AppData.patchDoc(LiffApp.docParam(d.doc_no), r.document, d.doc_type); // สถานะยกเลิก + เหตุผล + ยกเลิกโดย (ทุกหน้าจอในแอปเห็นทันที)
      ok.dataset.retry = '1'; // ยกเลิกแล้ว: ปุ่มนี้ต่อจากนี้ = ทำ PDF ใหม่ (ห้ามส่งยกเลิกซ้ำ)
      makePdf();
    });
    var stockNote = '';
    async function makePdf() {
      ok.disabled = true;
      ok.textContent = 'กำลังทำ PDF…';
      msg.innerHTML = '<div class="alert ok" id="c-wait">ยกเลิกแล้ว กำลังใส่ลายน้ำใน PDF…' + (stockNote ? '<div id="c-stock">' + LiffApp.esc(stockNote) + '</div>' : '') + '</div>';
      var r = await LiffApp.api('regeneratePdf', { docNo: LiffApp.docParam(d.doc_no), docType: LiffApp.isCash() ? '' : d.doc_type || '', replace: true });
      ok.disabled = false;
      if (!r.ok) {
        if (fatal(r)) { sh.close(); return; }
        // ยกเลิกแล้ว แต่ทำ PDF ลายน้ำไม่สำเร็จ → ปุ่มเดิมกลายเป็น "ลองอีกครั้ง" (สาเหตุอยู่ใน console)
        if (r.error) { try { console.error('[ใส่ลายน้ำ] ' + r.error); } catch (e) { /* ไม่เป็นไร */ } }
        ok.textContent = 'ลองอีกครั้ง';
        msg.innerHTML = '<div class="alert err" id="c-error">' + errText('ยกเลิกบิล ' + LiffApp.docLabel(d.doc_no, d.doc_type) + ' แล้ว แต่ใส่ลายน้ำใน PDF ไม่สำเร็จ กด "ลองอีกครั้ง"') + '</div>';
        return;
      }
      var done = 'ยกเลิกบิล ' + LiffApp.docLabel(d.doc_no, d.doc_type) + ' แล้ว';
      // รอบ 29: นอกแอป LINE → เปิดแชท OA พร้อมข้อความ "บิล N" (ผู้ใช้กดส่ง บอทตอบการ์ดที่มีป้ายยกเลิก) / เปิดเองไม่ได้ → ปุ่มในแผ่นนี้
      // รอบ 33: ปิดอยู่ (common.js ENABLE_OA_HANDOFF) → chatUrl '' = ปิดแผ่น + toast
      var cmd = LiffApp.chatCommand(d.doc_no, d.doc_type);
      var chatUrl = LiffApp.inClient() ? '' : LiffApp.oaMessageUrl(cmd);
      if (!chatUrl) {
        sh.close();
        LiffApp.toast(done + (stockNote ? String.fromCharCode(10) + stockNote : ''));
        AppData.patchDoc(LiffApp.docParam(d.doc_no), { pdfUrl: r.pdfUrl, hasPdf: !!r.pdfUrl }, d.doc_type); // PDF เปลี่ยน (ลายน้ำ) → หน้าจอดู PDF ของใบนี้โหลดใหม่
        return;
      }
      AppData.patchDoc(LiffApp.docParam(d.doc_no), { pdfUrl: r.pdfUrl, hasPdf: !!r.pdfUrl }, d.doc_type); // PDF เปลี่ยน (ลายน้ำ) → หน้าจอดู PDF ของใบนี้โหลดใหม่
      var opened = LiffApp.openChat(cmd);
      msg.innerHTML = '<div class="alert ok" id="c-done">' + LiffApp.esc(done) + (stockNote ? '<div id="c-stock">' + LiffApp.esc(stockNote) + '</div>' : '') +
        '<div>' + LiffApp.esc(opened ? 'เปิดแชท LINE แล้ว กดส่ง "' + cmd + '" เพื่อดูการ์ดบิล' : 'กดปุ่ม "ส่งเข้าแชท LINE" แล้วกดส่ง "' + cmd + '"') + '</div></div>' +
        '<a class="btn block" id="c-chat" href="' + LiffApp.esc(chatUrl) + '" target="_blank" rel="noopener" style="margin-top:8px">' + iconSvg('send') + '<span>ส่งเข้าแชท LINE</span></a>';
      var keep = sh.el.querySelector('.btn.grow[data-close]'); // ปุ่ม "ไม่ยกเลิก" ไม่มีความหมายแล้ว
      if (keep) keep.classList.add('hidden');
      ok.dataset.done = '1';
      ok.classList.remove('danger');
      ok.textContent = 'ปิด';
    }
    // เมื่อปิดแผ่น ให้รายการอัปเดตเสมอ (เผื่อยกเลิกไปแล้วแต่ PDF ล้มเหลว)
    sh.el.addEventListener('click', function (e) {
      if (ok.dataset.retry && (e.target === sh.el || e.target.closest('[data-close]') || (ok.dataset.done && e.target.closest('#c-ok')))) setTimeout(update, 0);
    });
  }

  // ---------- รอบ 33: แจ้งเตือนลูกหนี้ทาง LINE (ค่าในแท็บตั้งค่าของไฟล์ใบกำกับ ใช้ร่วมทั้งสองประเภท)
  function tapi(action, payload) { return LiffApp.api(action, Object.assign({}, payload, { type: 'tax' })); }

  async function renderAlert() {
    LiffApp.loading(LOADING.alert, view);
    var r = await tapi('debtData', {});
    if (tab !== 'alert') return;
    if (!r.ok) {
      if (fatal(r)) return;
      view.innerHTML = '<section class="card alert err" id="al-error">' + errText(r.error || 'โหลดการแจ้งเตือนไม่สำเร็จ') + '</section>' +
        '<div style="margin:0 12px"><button type="button" class="btn block" id="al-retry">ลองอีกครั้ง</button></div>';
      $('al-retry').addEventListener('click', renderAlert);
      return;
    }
    drawAlert(r);
  }

  function drawAlert(r) {
    var s = r.settings;
    view.innerHTML = '<section class="card" id="al-card"><h2>แจ้งเตือนลูกหนี้ทาง LINE</h2>' +
      '<div class="field"><label class="chk"><input type="checkbox" id="al-on"' + (s.enabled ? ' checked' : '') + '> ส่งแจ้งเตือนทุกเช้า</label></div>' +
      '<div class="field"><label class="f" for="al-days">แจ้งเมื่อเหลือไม่เกินกี่วันก่อนครบกำหนด</label>' +
      '<input type="number" id="al-days" min="0" max="60" step="1" inputmode="numeric" value="' + esc(s.days) + '"></div>' +
      '<ul class="small muted al-notes" id="al-notes">' +
      '<li>ส่งวันละ 1 ข้อความ เฉพาะวันที่มีบิลเลยกำหนดหรือใกล้ครบกำหนด</li>' +
      '<li>ผู้รับตอนนี้ <b id="al-count">' + esc(r.recipients) + '</b> คน (ผู้ใช้ทุกคนที่ใช้งานอยู่ ยกเว้นคนที่ผู้ดูแลปิดไว้)</li>' +
      '<li>ใช้ 0 วัน = แจ้งเฉพาะบิลที่ครบกำหนดวันนี้หรือเลยกำหนดแล้ว</li></ul>' +
      '<div id="al-msg"></div>' +
      '<button type="button" class="btn primary block" id="al-save" style="margin-top:10px">บันทึก</button></section>';
    $('al-save').addEventListener('click', saveAlert);
    Shell.drawn(scr);
  }

  async function saveAlert() {
    var btn = $('al-save');
    var days = $('al-days').value.trim();
    var msg = $('al-msg');
    if (!/^[0-9]{1,2}$/.test(days) || Number(days) > 60) {
      msg.innerHTML = '<div class="alert err" id="al-bad">' + errText('จำนวนวันต้องเป็นตัวเลข 0 ถึง 60') + '</div>';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'กำลังบันทึก…';
    var r = await tapi('debtAlertSet', { enabled: $('al-on').checked, days: Number(days) });
    if (tab !== 'alert' || !$('al-save')) return;
    if (!r.ok) {
      if (fatal(r)) return;
      btn.disabled = false;
      btn.textContent = 'ลองอีกครั้ง';
      msg.innerHTML = '<div class="alert err" id="al-save-error">' + errText(r.error || 'บันทึกไม่สำเร็จ') + '</div>';
      return;
    }
    drawAlert(r);
    LiffApp.toast('บันทึกการแจ้งเตือนแล้ว');
  }

  Shell.define('manage', {
    title: 'จัดการข้อมูล',
    build: function (s) {
      scr = s;
      s.root.innerHTML =
        '<div class="topbar"><h1>จัดการข้อมูล</h1><div class="sub" id="subtitle">ร้านค้า · สินค้า · ยกเลิกบิล · แจ้งเตือน</div></div>' +
        '<nav class="tabs hidden" id="tabs">' +
        '<button type="button" data-tab="shops">ร้านค้า</button>' +
        '<button type="button" data-tab="products">สินค้า</button>' +
        '<button type="button" data-tab="cancel">ยกเลิกบิล</button>' +
        '<button type="button" data-tab="alert">แจ้งเตือน</button></nav>' +
        '<div id="view" aria-live="polite"></div>';
      view = $('view');
      tabs = $('tabs');
      tabs.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-tab]');
        if (b) setTab(b.dataset.tab);
      });
    },
    /** เข้าหน้าจอ: แท็บตาม URL (?tab=) / แท็บเดิม ข้อมูลเดิม → ไม่ต้องวาดใหม่ */
    show: function (s, params) {
      var t = TAB_NAMES.indexOf(params.tab) >= 0 ? params.tab : 'shops';
      if (!failed && t === tab && s.seen === AppData.version() && $('q')) return;
      var same = t === tab && s.seen !== -1 && !failed;
      tab = t;
      tabs.querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === t); });
      return render(same);
    },
    update: update
  });
})();
