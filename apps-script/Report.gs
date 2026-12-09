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
  injs.forEach(function (i) {
    if (!inPcu(i.pcu) || String(i.fiscalYear) !== fy || i.scheduledDate > today) return;
    const r = rateMap[i.pcu] || (rateMap[i.pcu] = { pcu: i.pcu, due: 0, done: 0, missed: 0, overdue: 0 });
    r.due++;
    if (i.status === 'done') r.done++;
    else if (i.status === 'missed') r.missed++;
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
    rate: rate, missed: missed, missedDays: MISSED_DAYS,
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
