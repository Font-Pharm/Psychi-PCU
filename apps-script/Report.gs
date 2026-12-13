/**
 * =====================================================================
 * Report.gs — ข้อมูลสำหรับหน้า "แดชบอร์ดและรายงาน"
 * ---------------------------------------------------------------------
 * คำนวณทุกอย่างในการเรียกครั้งเดียว (อ่านชีตครั้งเดียว แล้วจำผลไว้ใน Cache)
 *   1) ยอดผู้ป่วย รายใหม่/รายเดิม รายเดือน และทั้งปีงบ
 *   2) ยอดยาที่จ่ายออก และยอดที่ฉีดใช้ แยกตามยา (amp)
 *   3) ยอดยาคงเหลือที่ รพ.สต. = จ่ายออก - ฉีดใช้ (เฉพาะรอบจ่ายยาที่ใช้งานอยู่)
 *   4) อัตราการฉีดของแต่ละ รพ.สต. = ฉีดแล้ว / นัดที่ถึงกำหนดแล้ว (เรียงมาก -> น้อย)
 *   5) ผู้ป่วยที่ไม่ได้ฉีดเกิน 60 วัน นับจากวันฉีดจริงครั้งล่าสุด แยกตาม รพ.สต.
 *   6) แนวโน้มการใช้ยา รายเดือน (ปีงบที่เลือก) และรายปีงบ (รวมข้อมูลเก็บถาวร)
 * =====================================================================
 */

const MISSED_DAYS = 60;                                      // ไม่ได้ฉีดเกินกี่วัน ถือว่าขาดการฉีด

/**
 * user = ผู้ใช้ที่เรียก, p = { fy: ปีงบ, pcu: รพ.สต. (ว่าง = ทุกแห่ง) }
 * ผู้ใช้ รพ.สต. เห็นเฉพาะ รพ.สต. ของตัวเองเสมอ
 */
function reportData_(user, p) {
  const today = todayIso_();
  const curFy = String(fiscalYearOf(today));
  const fy = String(p.fy || curFy);
  const pcu = scopePcu_(user, p.pcu);
  const range = fiscalRange(fy);
  const inPcu = function (x) { return !pcu || x === pcu; };

  // เดือนในปีงบ ต.ค. -> ก.ย. เช่น ['2026-10', '2026-11', ...]
  const months = [];
  for (let k = 0; k < 12; k++) {
    const d = new Date(Number(range.from.slice(0, 4)), 9 + k, 1);
    months.push(d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2));
  }
  const mIndex = {};
  months.forEach(function (m, k) { mIndex[m] = k; });

  const drugs = readAll_('DRUG').map(function (d) { return { code: d.code, name: d.name }; });
  const pats = {};
  readAll_('PAT').forEach(function (x) { pats[x.hn] = x; });
  const disps = readAll_('DISP');
  const dispById = {};
  disps.forEach(function (d) { dispById[d.id] = d; });
  const injs = readAll_('INJ').filter(function (i) {
    return ['pending', 'done', 'missed'].indexOf(i.status) >= 0;       // ข้ามยกเลิก/สถานะที่พิมพ์ผิด
  });

  // ---------- 1) ผู้ป่วยรายเดือน ----------
  // ผู้ป่วยในเดือน = มีนัดฉีดในเดือนนั้น / รายใหม่ = วันจ่ายยาครั้งแรกอยู่ในเดือนนั้น
  const monthPat = months.map(function () { return {}; });
  const fyPat = {};
  injs.forEach(function (i) {
    if (!inPcu(i.pcu)) return;
    const k = mIndex[i.scheduledDate.slice(0, 7)];
    if (k === undefined) return;
    monthPat[k][i.hn] = true;
    fyPat[i.hn] = true;
  });
  const firstOf = function (hn) { return (pats[hn] && pats[hn].firstDispenseDate) || ''; };
  const patients = {
    months: monthPat.map(function (set, k) {
      const hns = Object.keys(set);
      const nw = hns.filter(function (hn) { return firstOf(hn).slice(0, 7) === months[k]; }).length;
      return { m: months[k], total: hns.length, nw: nw, old: hns.length - nw };
    })
  };
  const fyHns = Object.keys(fyPat);
  const fyNew = fyHns.filter(function (hn) { const f = firstOf(hn); return f >= range.from && f <= range.to; }).length;
  patients.fy = { total: fyHns.length, nw: fyNew, old: fyHns.length - fyNew };

  // ---------- 2) + 6) ยอดยา amp รายเดือน: จ่ายออก (ตามวันจ่าย) / ฉีดใช้ (ตามวันฉีดจริง) ----------
  const amps = {};
  drugs.forEach(function (d) {
    amps[d.code] = { disp: months.map(function () { return 0; }), used: months.map(function () { return 0; }) };
  });
  const ensure = function (code) {
    if (!amps[code]) amps[code] = { disp: months.map(function () { return 0; }), used: months.map(function () { return 0; }) };
    return amps[code];
  };
  disps.forEach(function (d) {
    if (d.status !== 'active' || !inPcu(d.pcu)) return;
    const k = mIndex[d.dispenseDate.slice(0, 7)];
    if (k !== undefined) ensure(d.drugCode).disp[k] += Number(d.qtyAmp) || 0;
  });
  injs.forEach(function (i) {
    if (i.status !== 'done' || !inPcu(i.pcu)) return;
    const k = mIndex[(i.actualDate || i.scheduledDate).slice(0, 7)];
    if (k !== undefined) ensure(i.drugCode).used[k] += Number(i.ampPerDose) || 0;
  });

  // ---------- 3) ยาคงเหลือที่ รพ.สต. (สะสมทุกรอบที่ใช้งานอยู่ ไม่จำกัดปีงบ) ----------
  // นับตาม รพ.สต. ที่รับยาไป (ของรอบจ่ายยา) เพราะยาอยู่ที่ รพ.สต. นั้นจริง
  const stockMap = {};
  const stockRow = function (name) {
    if (!stockMap[name]) {
      stockMap[name] = { pcu: name, drugs: {} };
      drugs.forEach(function (d) { stockMap[name].drugs[d.code] = { disp: 0, used: 0, left: 0 }; });
    }
    return stockMap[name];
  };
  const cell = function (row, code) {
    if (!row.drugs[code]) row.drugs[code] = { disp: 0, used: 0, left: 0 };
    return row.drugs[code];
  };
  disps.forEach(function (d) {
    if (d.status !== 'active' || !inPcu(d.pcu)) return;
    cell(stockRow(d.pcu), d.drugCode).disp += Number(d.qtyAmp) || 0;
  });
  injs.forEach(function (i) {
    if (i.status !== 'done') return;
    const d = dispById[i.dispenseId];
    if (!d || d.status !== 'active' || !inPcu(d.pcu)) return;
    cell(stockRow(d.pcu), d.drugCode).used += Number(i.ampPerDose) || 0;
  });
  const stockTotal = {};
  const stockRows = Object.keys(stockMap).sort().map(function (n) {
    const r = stockMap[n];
    Object.keys(r.drugs).forEach(function (code) {
      const c = r.drugs[code];
      c.left = c.disp - c.used;
      stockTotal[code] = (stockTotal[code] || 0) + c.left;
    });
    return r;
  });

  // ---------- 4) อัตราการฉีดของแต่ละ รพ.สต. (นัดในปีงบที่ถึงกำหนดแล้ว) ----------
  const rateMap = {};
  const cutIso = addDaysIso(today, -MISSED_CUT_DAYS);       // ค้างยืนยันเกินนี้ นับเป็นไม่มาฉีดทันที ไม่ต้องรองานตอนเช้า
  injs.forEach(function (i) {
    if (!inPcu(i.pcu) || String(i.fiscalYear) !== fy || i.scheduledDate > today) return;
    const r = rateMap[i.pcu] || (rateMap[i.pcu] = { pcu: i.pcu, due: 0, done: 0, missed: 0, overdue: 0 });
    r.due++;
    if (i.status === 'done') r.done++;
    else if (i.status === 'missed' || i.scheduledDate < cutIso) r.missed++;
    else r.overdue++;                                        // ถึงวันนัดแล้ว ยังไม่ยืนยัน
  });
  const rate = Object.keys(rateMap).map(function (n) {
    const r = rateMap[n];
    r.pct = r.due ? Math.round(r.done * 1000 / r.due) / 10 : 0;   // ทศนิยม 1 ตำแหน่ง
    return r;
  }).sort(function (a, b) { return b.pct - a.pct || b.done - a.done; });

  // ---------- 5) ไม่ได้ฉีดเกิน 60 วัน นับจากวันฉีดจริงครั้งล่าสุด ----------
  // ต้องมีนัดหลังวันฉีดล่าสุดที่ "ไม่มา" หรือ "เลยวันนัดแล้วยังไม่ยืนยัน" (คนที่นัดห่างตามคำสั่งแพทย์ไม่ถูกนับ)
  const byHn = {};
  injs.forEach(function (i) { (byHn[i.hn] = byHn[i.hn] || []).push(i); });
  const missed = [];
  Object.keys(byHn).forEach(function (hn) {
    const list = byHn[hn];
    const pat = pats[hn] || {};
    const home = pat.pcu || list[list.length - 1].pcu;
    if (!inPcu(home)) return;
    let lastDone = '';
    list.forEach(function (i) { if (i.status === 'done' && i.actualDate > lastDone) lastDone = i.actualDate; });
    // ไม่เคยฉีดเลย: นับจากวันนัดแรก
    const ref = lastDone || list.reduce(function (m, i) { return !m || i.scheduledDate < m ? i.scheduledDate : m; }, '');
    const gap = daysBetween_(ref, today);
    if (gap <= MISSED_DAYS) return;
    const after = list.filter(function (i) {
      return i.scheduledDate >= ref && i.scheduledDate < today && (i.status === 'missed' || i.status === 'pending');
    });
    if (!after.length) return;
    const next = list.filter(function (i) { return i.status === 'pending' && i.scheduledDate >= today; })
      .map(function (i) { return i.scheduledDate; }).sort()[0] || '';
    missed.push({
      hn: hn, name: pat.name || list[0].name, pcu: home, drugName: list[list.length - 1].drugName,
      lastDone: lastDone, days: gap, missedCount: after.length, nextAppt: next
    });
  });
  missed.sort(function (a, b) { return a.pcu === b.pcu ? b.days - a.days : (a.pcu < b.pcu ? -1 : 1); });

  // ---------- 6) แนวโน้มรายปีงบ (รวมข้อมูลในแท็บเก็บถาวร) ----------
  const years = {};
  const addYear = function (fyKey, code, kind, n) {
    if (!fyKey) return;
    const y = years[fyKey] || (years[fyKey] = {});
    const c = y[code] || (y[code] = { disp: 0, used: 0 });
    c[kind] += n;
  };
  const archD = readArchive_('ARCH_DISP'), archI = readArchive_('ARCH_INJ');
  disps.concat(archD).forEach(function (d) {
    if (d.status === 'active' && inPcu(d.pcu)) addYear(String(fiscalYearOf(d.dispenseDate)), d.drugCode, 'disp', Number(d.qtyAmp) || 0);
  });
  injs.concat(archI.filter(function (i) { return i.status === 'done'; })).forEach(function (i) {
    if (i.status === 'done' && inPcu(i.pcu)) {
      addYear(String(fiscalYearOf(i.actualDate || i.scheduledDate)), i.drugCode, 'used', Number(i.ampPerDose) || 0);
    }
  });
  const fyList = Object.keys(years).concat([curFy]).filter(function (x, k, a) { return a.indexOf(x) === k; }).sort();

  return {
    fy: fy, curFy: curFy, pcu: pcu, today: today, months: months, drugs: drugs,
    patients: patients, amps: amps, stock: { total: stockTotal, rows: stockRows },
    rate: rate, missed: missed, missedDays: MISSED_DAYS, cutDays: MISSED_CUT_DAYS,
    years: fyList.map(function (y) { return { fy: y, drugs: years[y] || {} }; })
  };
}

/** อ่านแท็บเก็บถาวร (ถ้ายังไม่มีแท็บ = ไม่มีข้อมูล) */
function readArchive_(key) {
  if (!ss_().getSheetByName(SHEETS[key].name)) return [];
  return readAll_(key);
}

/** จำนวนวันระหว่างวันที่ 2 วัน (ISO) */
function daysBetween_(a, b) {
  const x = fromIso(a), y = fromIso(b);
  if (!x || !y) return 0;
  return Math.round((y - x) / 86400000);
}

/* =====================================================================
 * ส่งออกรายงานแดชบอร์ดเป็นเอกสารทางการ (PDF หรือ Word)
 * ---------------------------------------------------------------------
 * ตัวเลขทุกตัวคำนวณใหม่จากเซิร์ฟเวอร์ (reportData_) ไม่รับตัวเลขจากหน้าเว็บ
 * รับจากหน้าเว็บเฉพาะ "ภาพกราฟ" (PNG) ที่หน้าเว็บวาดไว้แล้ว
 * ชื่อผู้ป่วยในเอกสารถูกปิดบางส่วน (maskName) เพราะไฟล์อาจถูกส่งต่อ
 * ===================================================================== */

const REPORT_TYPES = {
  pdf: { mime: 'application/pdf', ext: 'pdf' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' }
};

/**
 * p = { fy, pcu, format: 'pdf'|'docx', charts: { pat: {b64,w,h}, trend: {b64,w,h,caption} } }
 * คืนค่า { fileName, base64, mime }
 */
function buildReportDoc_(user, p) {
  const type = REPORT_TYPES[p.format] || REPORT_TYPES.pdf;
  const d = reportData_(user, p);
  const range = fiscalRange(d.fy);
  const sum = function (a) { return a.reduce(function (x, y) { return x + y; }, 0); };
  const nf = function (n) { return Number(n || 0).toLocaleString('en-US'); };
  const dName = function (dr) { return String(dr.name).split(' ')[0]; };      // Fluphenazine / Haloperidol
  const nowM = d.today.slice(0, 7);
  const shownMonths = d.months.filter(function (m) { return m <= nowM; });  // ไม่แสดงเดือนที่ยังมาไม่ถึง
  const disp = {}, used = {};
  d.drugs.forEach(function (dr) {
    const a = d.amps[dr.code] || { disp: [0], used: [0] };
    disp[dr.code] = sum(a.disp); used[dr.code] = sum(a.used);
  });
  const due = sum(d.rate.map(function (r) { return r.due; }));
  const done = sum(d.rate.map(function (r) { return r.done; }));
  const pctAll = due ? Math.round(done * 1000 / due) / 10 : 0;
  const scope = d.pcu ? 'รพ.สต.' + d.pcu : 'ทุก รพ.สต.';
  const drugTxt = function (obj) {
    return d.drugs.map(function (dr) { return dName(dr) + ' ' + nf(obj[dr.code]) + ' amp'; }).join(' และ ');
  };

  const doc = DocumentApp.create('tmp_report_' + Date.now());
  const fileId = doc.getId();
  try {
    const body = doc.getBody();
    body.setPageWidth(21.0 * PDF_CM).setPageHeight(29.7 * PDF_CM);       // A4 แนวตั้ง
    body.setMarginTop(2.5 * PDF_CM).setMarginBottom(2 * PDF_CM);
    body.setMarginLeft(3 * PDF_CM).setMarginRight(2 * PDF_CM);
    const W = 16 * PDF_CM;                                               // ความกว้างเนื้อหา
    const para = function (t, st, align, before, after) {
      const x = body.appendParagraph(t); styleP_(x, st, align || 'left', before || 0, after === undefined ? 6 : after); return x;
    };
    const head = function (t) { para(t, sty_(14, true, '#0B5A54'), 'left', 14, 6); };
    const note = function (t) { para(t, sty_(10, false, '#455A64'), 'left', 2, 6); };

    // ---- หัวเรื่อง ----
    const title = body.getParagraphs()[0];
    title.setText('รายงานการจ่ายยาฉีดจิตเวชให้ รพ.สต.');
    styleP_(title, sty_(18, true), 'center', 0, 2);
    para('กลุ่มงานเภสัชกรรม โรงพยาบาลศีขรภูมิ', sty_(14, false), 'center', 0, 2);
    para('ปีงบประมาณ ' + d.fy + ' (' + thaiDateLong_(range.from) + ' ถึง ' + thaiDateLong_(range.to) + ')', sty_(13, false), 'center', 0, 2);
    para('ขอบเขต: ' + scope + '   ข้อมูล ณ วันที่ ' + thaiDateLong_(d.today), sty_(13, false), 'center', 0, 12);

    // ---- 1. สรุปภาพรวม (ร้อยแก้ว) ----
    head('1. สรุปภาพรวม');
    const best = d.rate[0], worst = d.rate[d.rate.length - 1];
    let txt = 'ปีงบประมาณ ' + d.fy + ' (' + scope + ') มีผู้ป่วยที่มีนัดฉีดยาจิตเวชทั้งหมด ' + nf(d.patients.fy.total) +
      ' ราย เป็นรายใหม่ ' + nf(d.patients.fy.nw) + ' ราย และรายเดิม ' + nf(d.patients.fy.old) + ' ราย ' +
      'จ่ายยาออกไปรวม ' + drugTxt(disp) + ' และฉีดให้ผู้ป่วยแล้ว ' + drugTxt(used);
    para(txt, sty_(13, false), 'left', 0, 6).setIndentFirstLine(1.25 * PDF_CM);
    txt = due
      ? 'นัดฉีดที่ถึงกำหนดแล้วมีทั้งหมด ' + nf(due) + ' นัด ฉีดได้ ' + nf(done) + ' นัด คิดเป็นร้อยละ ' + pctAll.toFixed(1) +
        (d.rate.length > 1 ? ' โดย รพ.สต. ที่ฉีดได้ตามนัดสูงสุดคือ ' + best.pcu + ' (ร้อยละ ' + best.pct.toFixed(1) + ') ' +
          'และต่ำสุดคือ ' + worst.pcu + ' (ร้อยละ ' + worst.pct.toFixed(1) + ')' : '')
      : 'ยังไม่มีนัดฉีดที่ถึงกำหนดในปีงบประมาณนี้';
    para(txt, sty_(13, false), 'left', 0, 6).setIndentFirstLine(1.25 * PDF_CM);
    txt = 'ยาคงเหลือที่ รพ.สต. ขณะนี้ ' + d.drugs.map(function (dr) { return dName(dr) + ' ' + nf(d.stock.total[dr.code] || 0) + ' amp'; }).join(' และ ') + ' ' +
      (d.missed.length ? 'มีผู้ป่วยที่ไม่ได้ฉีดยาเกิน ' + d.missedDays + ' วัน จำนวน ' + d.missed.length + ' ราย ควรติดตามผู้ป่วย (รายชื่อในหัวข้อที่ 7)'
        : 'ไม่มีผู้ป่วยที่ไม่ได้ฉีดยาเกิน ' + d.missedDays + ' วัน');
    para(txt, sty_(13, false), 'left', 0, 6).setIndentFirstLine(1.25 * PDF_CM);

    // ---- 2. ผู้ป่วยรายเดือน ----
    head('2. จำนวนผู้ป่วยรายเดือน');
    addChart_(body, p.charts && p.charts.pat, W, 'ภาพที่ 1 จำนวนผู้ป่วยรายเดือน (สีเขียวอมฟ้า = รายใหม่, สีน้ำเงิน = รายเดิม)');
    // เดือนที่ผ่านมาแล้ว + เดือนข้างหน้าที่มีนัดแล้ว (ให้ตรงกับกราฟ)
    const pm = d.patients.months.filter(function (m) { return m.m <= nowM || m.total; });
    docTable_(body, [['เดือน', 'รายใหม่', 'รายเดิม', 'รวม']].concat(pm.map(function (m) {
      return [monthLong_(m.m) + (m.m > nowM ? ' (นัดล่วงหน้า)' : ''), nf(m.nw), nf(m.old), nf(m.total)];
    })).concat([['ทั้งปีงบ (ไม่นับซ้ำ)', nf(d.patients.fy.nw), nf(d.patients.fy.old), nf(d.patients.fy.total)]]),
    [6, 3, 3, 3], [false, true, true, true], true);
    note('หมายเหตุ: ผู้ป่วยในเดือน = มีนัดฉีดในเดือนนั้น / รายใหม่ = รับยาฉีดครั้งแรกในเดือนนั้น');

    // ---- 3. การจ่ายยาและการใช้ยา ----
    head('3. การจ่ายยาและการใช้ยา (หน่วย: amp)');
    const drugHead = ['เดือน'];
    d.drugs.forEach(function (dr) { drugHead.push(dName(dr) + ' จ่ายออก', dName(dr) + ' ฉีดแล้ว'); });
    const drugRows = shownMonths.map(function (m) {
      const k = d.months.indexOf(m), row = [monthLong_(m)];
      d.drugs.forEach(function (dr) { const a = d.amps[dr.code] || { disp: [], used: [] }; row.push(nf(a.disp[k]), nf(a.used[k])); });
      return row;
    });
    const totRow = ['รวม'];
    d.drugs.forEach(function (dr) { totRow.push(nf(disp[dr.code]), nf(used[dr.code])); });
    const cw = (16 - 4) / (d.drugs.length * 2);
    docTable_(body, [drugHead].concat(drugRows, [totRow]), [4].concat(d.drugs.flatMap(function () { return [cw, cw]; })),
      [false].concat(d.drugs.flatMap(function () { return [true, true]; })), true);
    note('จ่ายออก = จำนวนตามสติ๊กเกอร์ นับตามวันจ่ายยา / ฉีดแล้ว = จำนวนที่ยืนยันการฉีด นับตามวันฉีดจริง');

    // ---- 4. แนวโน้ม ----
    head('4. แนวโน้มการใช้ยา');
    addChart_(body, p.charts && p.charts.trend, W, 'ภาพที่ 2 ' + ((p.charts && p.charts.trend && p.charts.trend.caption) || 'แนวโน้มการใช้ยา'));

    // ---- 5. ยาคงเหลือที่ รพ.สต. ----
    head('5. ยาคงเหลือที่ รพ.สต. (หน่วย: amp)');
    const sHead = ['รพ.สต.'].concat(d.drugs.map(function (dr) { return dName(dr) + ' คงเหลือ'; }));
    const sRows = d.stock.rows.map(function (r) {
      return [r.pcu].concat(d.drugs.map(function (dr) { const c = r.drugs[dr.code] || { left: 0 }; return nf(c.left); }));
    });
    const sTot = ['รวม'].concat(d.drugs.map(function (dr) { return nf(d.stock.total[dr.code] || 0); }));
    docTable_(body, [sHead].concat(sRows.length ? sRows : [['ไม่มีข้อมูล'].concat(d.drugs.map(function () { return '-'; }))], [sTot]),
      [6].concat(d.drugs.map(function () { return 10 / d.drugs.length; })), [false].concat(d.drugs.map(function () { return true; })), true);
    note('คงเหลือ = จำนวนที่จ่ายออก ลบ จำนวนที่ฉีดแล้ว ของทุกรอบจ่ายยาที่ยังอยู่ในระบบ');

    // ---- 6. อัตราการฉีดตามนัด ----
    head('6. การฉีดยาตามนัด แยกตาม รพ.สต.');
    docTable_(body, [['ลำดับ', 'รพ.สต.', 'นัดถึงกำหนด', 'ฉีดแล้ว', 'ไม่มา', 'ค้างยืนยัน', 'ร้อยละ']].concat(
      d.rate.length ? d.rate.map(function (r, k) {
        return [String(k + 1), r.pcu, nf(r.due), nf(r.done), nf(r.missed), nf(r.overdue), r.pct.toFixed(1)];
      }) : [['-', 'ยังไม่มีนัดที่ถึงกำหนด', '-', '-', '-', '-', '-']]),
    [1.4, 3.6, 2.4, 2, 2, 2.4, 2.2], [true, false, true, true, true, true, true], false);
    note('ร้อยละ = ฉีดแล้ว ÷ นัดที่ถึงกำหนดแล้วในปีงบประมาณ × 100 เรียงจากมากไปน้อย / ไม่มา รวมนัดที่ค้างยืนยันเกิน ' + d.cutDays + ' วันนับจากวันนัด');

    // ---- 7. ไม่ได้ฉีดยาเกิน 60 วัน ----
    head('7. ผู้ป่วยที่ไม่ได้ฉีดยาเกิน ' + d.missedDays + ' วัน');
    docTable_(body, [['รพ.สต.', 'HN', 'ชื่อ (ปิดบางส่วน)', 'ฉีดล่าสุด', 'ไม่ได้ฉีด (วัน)', 'ขาดนัด']].concat(
      d.missed.length ? d.missed.map(function (m) {
        return [m.pcu, m.hn, maskName(m.name), m.lastDone ? thaiDate(m.lastDone) : 'ยังไม่เคยฉีด', nf(m.days), nf(m.missedCount)];
      }) : [['-', '-', 'ไม่มีผู้ป่วยที่ขาดฉีด', '-', '-', '-']]),
    [2.8, 2.6, 3.8, 2.4, 2.2, 2.2], [false, true, false, true, true, true], false);
    note('นับจากวันฉีดจริงครั้งล่าสุด และมีนัดที่ไม่มาหรือค้างยืนยันหลังจากนั้น ชื่อผู้ป่วยปิดบางส่วนเพื่อความเป็นส่วนตัว ดูชื่อเต็มได้ในระบบ');

    // ---- ผู้จัดทำ ----
    para('ผู้จัดทำรายงาน ........................................   วันที่ ......................', sty_(13, false), 'right', 2 * PDF_LINE, 4);
    para(APP_FOOTER + '   พิมพ์เมื่อ ' + printedAt_(), sty_(10, false, '#546E7A'), 'right', 0, 0);

    doc.saveAndClose();
    let bytes;
    if (type.ext === 'pdf') {
      bytes = DriveApp.getFileById(fileId).getAs('application/pdf').getBytes();
    } else {
      // Google Docs -> Word (.docx) ผ่านลิงก์ส่งออกของ Google ด้วยสิทธิ์ของเจ้าของสคริปต์
      const res = UrlFetchApp.fetch('https://docs.google.com/document/d/' + fileId + '/export?format=docx', {
        headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true
      });
      if (res.getResponseCode() !== 200) throw new Error('แปลงเป็นไฟล์ Word ไม่สำเร็จ (' + res.getResponseCode() + ')');
      bytes = res.getBlob().getBytes();
    }
    return {
      fileName: 'รายงานยาฉีดจิตเวช_ปีงบ' + d.fy + '_' + (d.pcu || 'ทุกรพสต') + '_' + d.today + '.' + type.ext,
      base64: Utilities.base64Encode(bytes), mime: type.mime
    };
  } catch (e) {
    const at = String(e.stack || '').match(/\w+\.gs:\d+/);
    throw new Error('สร้างรายงานไม่สำเร็จ: ' + e.message + (at ? ' [' + at[0] + ']' : ''));
  } finally {
    DriveApp.getFileById(fileId).setTrashed(true);           // ทิ้งไฟล์ชั่วคราวเสมอ
  }
}

/** ตารางในเอกสาร: rows[0] = หัวตาราง, widths = ซม., center[k] = คอลัมน์ k จัดกึ่งกลาง, lastBold = แถวสุดท้ายตัวหนา (แถวรวม) */
function docTable_(body, rows, widths, center, lastBold) {
  const t = body.appendTable(rows);
  t.setBorderColor('#9AA5AB').setBorderWidth(0.75);
  widths.forEach(function (w, k) { t.setColumnWidth(k, w * PDF_CM); });
  for (let r = 0; r < t.getNumRows(); r++) {
    const row = t.getRow(r);
    for (let c = 0; c < row.getNumCells(); c++) {
      const cell = row.getCell(c);
      cell.setPaddingTop(3).setPaddingBottom(3).setPaddingLeft(5).setPaddingRight(5);
      if (r === 0) cell.setBackgroundColor('#E3ECE8');
      const bold = r === 0 || (lastBold && r === t.getNumRows() - 1);
      for (let k = 0; k < cell.getNumChildren(); k++) {
        const ch = cell.getChild(k);
        if (ch && ch.getType() === DocumentApp.ElementType.PARAGRAPH) {
          styleP_(ch.asParagraph(), sty_(12, bold), r === 0 || center[c] ? 'center' : 'left', 0, 0);
        }
      }
    }
  }
  styleP_(body.appendParagraph(''), sty_(4, false), 'left', 0, 0);  // ย่อหน้าว่างหลังตาราง ทำให้เตี้ยที่สุด
}

/** ใส่ภาพกราฟ (PNG จากหน้าเว็บ) กว้างเต็มหน้า พร้อมคำบรรยายใต้ภาพ ไม่มีภาพ = ข้าม */
function addChart_(body, c, width, caption) {
  if (!c || !c.b64 || !c.w || !c.h) return;
  if (c.b64.length > 3000000) throw new Error('ภาพกราฟใหญ่เกินไป');   // กันข้อมูลผิดปกติจากหน้าเว็บ
  const p = body.appendParagraph('');
  const img = p.appendInlineImage(Utilities.newBlob(Utilities.base64Decode(c.b64), 'image/png', 'chart.png'));
  img.setWidth(width).setHeight(width * c.h / c.w);
  styleP_(p, sty_(12, false), 'center', 4, 2);
  styleP_(body.appendParagraph(caption), sty_(11, false, '#37474F'), 'center', 0, 8);
}

/** "2026-11" -> "พฤศจิกายน 2569" */
function monthLong_(ym) {
  const full = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
    'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
  return full[Number(ym.slice(5, 7)) - 1] + ' ' + (Number(ym.slice(0, 4)) + 543);
}
