import * as pdfjsLib from './lib/pdf.min.mjs';

const abs = p => new URL(p, location.href).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = abs('./lib/pdf.worker.min.mjs');
const PDFOPT = { cMapUrl: abs('./lib/cmaps/'), cMapPacked: true, standardFontDataUrl: abs('./lib/standard_fonts/') };
const PX = 96 / 72;           // 100% = 실제 크기
const BASE = 1.036;           // NotoSansKR, line-height 1.2 에서 위쪽~기준선 비율(em)
const fetchBytes = f => async () => new Uint8Array(await (await fetch(f)).arrayBuffer());
const FONTS = { sans: { css: 'NotoKR', base: 1.036, load: fetchBytes('./lib/fonts/NotoSansKR.ttf') }, serif: { css: 'NotoSerifKR', base: 1.0325, load: fetchBytes('./lib/fonts/NotoSerifKR.ttf') } };
const isSerifName = n => /serif|batang|myeongjo|myungjo|mincho|times|명조|바탕|georgia|garamond|song/i.test(n || '') && !/sans/i.test(n || '');
const LH = 1.2;

const $ = id => document.getElementById(id);
// 탭마다 문서 상태를 따로 가짐. 도구 선택·글꼴은 모든 탭이 공유
const G = { tool: 'select', fontBytes: {} };
const DOCS = []; let docSeq = 0;
const GRP_RUN = Date.now().toString(36); // 복구할 때 같은 그룹이었는지 알아보는 표시
function newDoc() {
  const d = {
    id: ++docSeq, sources: [], pages: [], name: '', handle: null, zoom: 1,
    sel: new Set(), cur: null, dirty: false, undo: [], redo: [], scroll: 0, overwriteOk: false,
    selAnnot: null, splitLines: new Set(), joinLines: new Set(), lines: new Map(), preview: new Map(), tc: new Map(),
    els: new Map(), thumbs: new Map(), fontBytes: G.fontBytes, autoKey: 'auto:' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random()),
  };
  Object.defineProperty(d, 'tool', { get: () => G.tool, set: v => { G.tool = v; } });
  d.box = { pages: document.createElement('div'), thumbs: document.createElement('div') };
  d.box.pages.className = 'pagesBox'; d.box.thumbs.className = 'thumbsBox';
  d.box.pages.hidden = d.box.thumbs.hidden = true;
  $('pages').appendChild(d.box.pages); $('thumbs').appendChild(d.box.thumbs);
  DOCS.push(d); return d;
}
let S = newDoc(); S.box.pages.hidden = S.box.thumbs.hidden = false;
let uid = 1;
let els = S.els;       // page id -> {pg, cv, ov, key, task}
let thumbs = S.thumbs; // page id -> {el, cv, key}

/* ---------- 작은 도우미 ---------- */
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); if (ms) toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
function status(msg) { $('stMsg').textContent = msg || ''; }
function ask(msg, buttons = [['취소', null], ['확인', true]], input, secret) {
  return new Promise(res => {
    const d = $('dlg'); $('dlgMsg').textContent = msg;
    const inp = $('dlgIn'); inp.hidden = input === undefined; if (input !== undefined) inp.value = input;
    inp.type = secret ? 'password' : 'text';
    inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); box.lastChild.click(); d.close(); } };
    const box = $('dlgBtns'); box.innerHTML = '';
    let val = null;
    buttons.forEach(([label, v], i) => {
      const b = document.createElement('button'); b.textContent = label; b.value = 'b' + i;
      if (i === buttons.length - 1) b.className = 'primary';
      b.onclick = () => { val = input !== undefined && v === true ? inp.value : v; };
      box.appendChild(b);
    });
    d.onclose = () => res(val);
    d.showModal();
    if (input !== undefined) { inp.focus(); inp.select(); }
  });
}
const absRot = p => (p.base + p.rot) % 360;
const proxy = p => S.sources[p.src].proxies[p.idx];
const vpOf = (p, scale, rot = absRot(p)) => proxy(p).getViewport({ scale, rotation: rot });
const scale = () => S.zoom * PX;
const normRect = r => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
const clone = o => JSON.parse(JSON.stringify(o));
function setTitle() {
  document.title = (S.name ? S.name + (S.dirty ? ' *' : '') + ' - ' : '') + 'PDF 도구';
  $('stName').textContent = S.name ? S.name + '.pdf' + (S.dirty ? ' (수정됨)' : '') : '';
  renderTabs(); scheduleAuto(S);
}
/* ---------- 작업 자동 보관: 저장 안 한 문서를 PC 안(브라우저 저장소)에 몇 초마다 보관 ---------- */
const autoTimers = new Map();
function scheduleAuto(d) {
  if (!d || !d.autoKey) return;
  clearTimeout(autoTimers.get(d)); autoTimers.set(d, setTimeout(() => autoSave(d), 2500));
}
async function autoSave(d) {
  try {
    if (!DOCS.includes(d) || !d.dirty || !d.pages.length) { await idb('readwrite', s => s.delete(d.autoKey)); return; }
    await idb('readwrite', s => s.put({ name: d.name, t: Date.now(), handle: d.handle || null, zoom: d.zoom, grp: d.grp && GROUPS.has(d.grp) ? { id: GRP_RUN + ':' + d.grp, name: GROUPS.get(d.grp).name, color: GROUPS.get(d.grp).color } : null,
      sources: d.sources.map(x => ({ name: x.name, bytes: x.bytes })), pages: JSON.parse(JSON.stringify(d.pages)),
      stamps: [...new Set(d.pages.flatMap(p => p.annots.filter(a => a.type === 'stamp').map(a => a.sid)))].map(k => STAMPS.get(k)).filter(Boolean) }, d.autoKey));
  } catch (e) { console.warn('자동 보관 실패', e); }
}
async function checkRecovery() {
  let keys = [];
  try { keys = ((await idb('readonly', s => s.getAllKeys())) || []).filter(k => String(k).startsWith('auto:')); } catch { return; }
  if (!keys.length) return;
  const recs = [];
  for (const k of keys) { try { const r = await idb('readonly', s => s.get(k)); if (r && r.pages && r.pages.length) recs.push([k, r]); } catch {} }
  if (!recs.length) return;
  recs.sort((a, b) => b[1].t - a[1].t);
  const list = recs.map(([, r]) => `· ${r.name || '새 문서'} (${new Date(r.t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })})`).join('\n');
  const r = await ask(`저장하지 않고 닫힌 작업이 ${recs.length}개 있어요.\n${list}\n\n복구할까요?`, [['버리기', 'drop'], ['나중에', null], ['복구', 'ok']]);
  if (r === 'drop') { for (const [k] of recs) await idb('readwrite', s => s.delete(k)).catch(() => {}); return; }
  if (r !== 'ok') return;
  const gmap = new Map();
  for (const [k, rec] of recs) {
    try {
      if (S.pages.length) switchDoc(newDoc());
      S.autoKey = k;
      for (const st of rec.stamps || []) if (!STAMPS.has(st.sid)) STAMPS.set(st.sid, st);
      if (rec.grp) { if (!gmap.has(rec.grp.id)) gmap.set(rec.grp.id, newGroup(rec.grp.name, rec.grp.color)); S.grp = gmap.get(rec.grp.id); }
      for (const src of rec.sources) await loadSource(src.bytes, src.name);
      for (const p of rec.pages) { uid = Math.max(uid, p.id + 1); for (const a of p.annots || []) uid = Math.max(uid, (a.id || 0) + 1); }
      S.pages = rec.pages; S.name = rec.name; S.handle = rec.handle || null; S.zoom = rec.zoom || 1; S.dirty = true;
      $('empty').classList.add('hide'); refresh(); setTitle(); fitWidth();
    } catch (e) { console.warn('복구 실패', e); }
  }
  toast('작업을 복구했어요. 저장하면 파일에 반영돼요', 4000);
}

/* ---------- 되돌리기 ---------- */
function snapshot() { return clone(S.pages); }
function change(fn, keepRedo) {
  S.undo.push(snapshot()); if (S.undo.length > 100) S.undo.shift();
  if (!keepRedo) S.redo = [];
  fn(); S.dirty = true; setTitle(); refresh();
}
function undo() { if (!S.undo.length) return; S.redo.push(snapshot()); S.pages = S.undo.pop(); after(); }
function redo() { if (!S.redo.length) return; S.undo.push(snapshot()); S.pages = S.redo.pop(); after(); }
function after() {
  S.selAnnot = null; const ids = new Set(S.pages.map(p => p.id));
  S.sel = new Set([...S.sel].filter(i => ids.has(i))); S.dirty = true; setTitle(); refresh();
}

/* ---------- 열기 ---------- */
/* 암호·제한이 걸린 PDF는 열 때 qpdf로 풀어서 씀 (안 풀면 저장할 때 내용이 깨짐) */
let qpdfP = null;
function getQpdf() {
  if (!qpdfP) qpdfP = (async () => {
    if (!window.QPDF) { await loadScript('./lib/qpdf.js'); window.QPDF = window.Module; }
    return window.QPDF({ locateFile: () => abs('./lib/qpdf.wasm'), print: () => {}, printErr: () => {} });
  })();
  return qpdfP;
}
function isEncrypted(bytes) {
  const n = bytes.length, chunk = 1 << 20;
  const td = new TextDecoder('latin1');
  for (let i = 0; i < n; i += chunk - 16) if (td.decode(bytes.subarray(i, Math.min(n, i + chunk))).includes('/Encrypt')) return true;
  return false;
}
async function decryptIfNeeded(bytes, name) {
  if (!isEncrypted(bytes)) return bytes;
  const q = await getQpdf();
  const run = pw => {
    try { q.FS.unlink('/o.pdf'); } catch {}
    q.FS.writeFile('/i.pdf', bytes);
    let r; try { r = q.callMain(['--password=' + pw, '--decrypt', '/i.pdf', '/o.pdf']); } catch (e) { r = 2; }
    if (r === 0 || r === 3) { try { return q.FS.readFile('/o.pdf'); } catch {} }
    return null;
  };
  let out = run('');
  for (let tries = 0; !out && tries < 5; tries++) {
    const pw = await ask(`'${name}'에 비밀번호가 걸려 있어요.` + (tries ? '\n비밀번호가 맞지 않아요. 다시 입력해 주세요.' : ''), [['취소', null], ['열기', true]], '', true);
    if (pw === null) { const e = new Error('취소'); e.cancel = true; throw e; }
    out = run(pw);
  }
  if (!out) { const e = new Error('비밀번호가 맞지 않아요'); e.cancel = true; throw e; }
  toast(`'${name}'의 암호·제한을 풀어서 열었어요. 저장하면 암호 없는 파일이 돼요`, 5000);
  return out;
}
async function loadSource(bytes, name) {
  bytes = await decryptIfNeeded(bytes, name);
  const pdf = await pdfjsLib.getDocument({ data: bytes.slice(), ...PDFOPT }).promise;
  const proxies = [];
  for (let i = 1; i <= pdf.numPages; i++) proxies.push(await pdf.getPage(i));
  S.sources.push({ name, bytes, pdf, proxies });
  return S.sources.length - 1;
}
function pagesFrom(src) {
  return S.sources[src].proxies.map((pr, idx) => ({ id: uid++, src, idx, rot: 0, base: pr.rotate || 0, annots: [] }));
}
const isImg = f => /^image\/(jpeg|png|webp|gif|bmp)$/.test(f.type) || /\.(jpe?g|png|webp|gif|bmp)$/i.test(f.name);
const isPdf = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
// 이미지 한 장을 A4 한 페이지 PDF로 (가로로 긴 사진은 가로 A4)
async function imageToPdf(f) {
  const { PDFDocument } = PDFLib;
  const doc = await PDFDocument.create();
  const raw = new Uint8Array(await f.arrayBuffer());
  const bmp = await createImageBitmap(new Blob([raw], { type: f.type || 'image/jpeg' })); // 휴대폰 사진 회전 정보 반영
  let img = null;
  const jpg = /jpe?g$/i.test(f.type) || /\.jpe?g$/i.test(f.name), png = /png$/i.test(f.type) || /\.png$/i.test(f.name);
  try { if (jpg) img = await doc.embedJpg(raw); else if (png) img = await doc.embedPng(raw); } catch { img = null; }
  if (!img || img.width !== bmp.width || img.height !== bmp.height) { // 회전됐거나 다른 형식이면 다시 그려서 JPG로
    const cv = document.createElement('canvas'); cv.width = bmp.width; cv.height = bmp.height;
    const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(bmp, 0, 0);
    const b = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.92));
    img = await doc.embedJpg(new Uint8Array(await b.arrayBuffer()));
  }
  const land = img.width > img.height; const W = land ? 841.89 : 595.28, H = land ? 595.28 : 841.89;
  const k = Math.min(W / img.width, H / img.height);
  const pg = doc.addPage([W, H]);
  pg.drawImage(img, { x: (W - img.width * k) / 2, y: (H - img.height * k) / 2, width: img.width * k, height: img.height * k });
  return new File([await doc.save()], f.name.replace(/\.[^.]+$/, '') + '.pdf', { type: 'application/pdf', lastModified: f.lastModified });
}
async function asPdf(f) { return isImg(f) ? imageToPdf(f) : f; }
async function openFile(file, handle) {
  if (isImg(file)) { file = await asPdf(file); handle = null; }
  if (handle) addRecent(handle);
  return openDocs([{ bytes: null, file }], file.name.replace(/\.pdf$/i, ''), handle, false);
}
async function openDocs(list, name, handle, dirty, order) {
  if (S.pages.length) switchDoc(newDoc()); // 이미 문서가 열려 있으면 새 탭으로
  status('여는 중…');
  try {
    const datas = [];
    for (const d of list) datas.push({ bytes: d.bytes || new Uint8Array(await d.file.arrayBuffer()), name: d.name || d.file.name });
    for (const s of S.sources) s.pdf.destroy();
    S.sources = []; S.lines.clear(); S.tc.clear(); for (const v of S.preview.values()) v.doc.destroy(); S.preview.clear();
    const per = [];
    for (const d of datas) per.push(pagesFrom(await loadSource(d.bytes, d.name)));
    S.pages = order ? order.map(([li, pi]) => per[li] && per[li][pi]).filter(Boolean) : per.flat();
    S.name = name; S.handle = handle || null;
    S.undo = []; S.redo = []; S.sel.clear(); S.selAnnot = null; S.dirty = !!dirty;
    els.forEach(e => e.pg.remove()); els.clear(); thumbs.forEach(t => t.el.remove()); thumbs.clear();
    $('empty').classList.add('hide'); setTitle(); fitWidth(); $('view').scrollTop = 0;
    status('');
  } catch (e) {
    console.error(e);
    status('');
    if (!S.pages.length && DOCS.length > 1) closeDoc(S, true);
    if (!e.cancel) ask('PDF를 열지 못했어요.\n' + (e.message || e), [['확인', null]]);
  }
}
async function appendFiles(files, at) {
  files = await Promise.all([...files].map(asPdf));
  if (!S.pages.length) { await openFile(files[0]); files = [...files].slice(1); if (!files.length) return; }
  status('붙이는 중…');
  const add = [];
  for (const f of files) {
    try { const src = await loadSource(new Uint8Array(await f.arrayBuffer()), f.name); add.push(...pagesFrom(src)); }
    catch (e) { toast(f.name + ' 를 열지 못했어요'); }
  }
  status('');
  if (!add.length) return;
  change(() => { const i = at ?? S.pages.length; S.pages.splice(i, 0, ...add); });
  toast(`${add.length}페이지를 붙였어요`);
}
async function pickOpen() {
  if (window.showOpenFilePicker) {
    try {
      const [h] = await showOpenFilePicker({ types: [{ description: 'PDF·이미지', accept: { 'application/pdf': ['.pdf'], 'image/*': ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'] } }] });
      openFile(await h.getFile(), h);
    } catch (e) { if (e.name !== 'AbortError') console.error(e); }
  } else $('fileIn').click();
}

/* ---------- 찾기 (Ctrl+F) ---------- */
async function findLinesOf(p) {
  S.findLines ??= new Map();
  const k = p.src + ':' + p.idx;
  if (!S.findLines.has(k)) S.findLines.set(k, (async () => {
    const out = [];
    const ls = await textLines(p, true);
    for (const l of ls) if (l.chars && l.chars.length) out.push({ chars: l.chars, y: l.y, h: l.h });
    if (!out.length) { // 스캔본: 인식해 둔 OCR 결과가 있으면 그걸로 (글자 위치는 줄 안에서 비율로 추정)
      const ocr = S.lines.get(lineKey(p) + '#ocr') || S.lines.get(lineKey(p)) || [];
      for (const l of ocr) {
        const r = normRect(l.cover), t = [...l.text], w = (r[2] - r[0]) / Math.max(1, t.length);
        out.push({ rect: r, chars: t.map((ch, i) => ({ ch, x0: r[0] + i * w, x1: r[0] + (i + 1) * w })) });
      }
    }
    return out;
  })());
  return S.findLines.get(k);
}
let findTimer = null;
async function runFind(q) {
  const F = S.find = { q, res: [], cur: -1 };
  const norm = t => t.toLowerCase().replace(/\s+/g, '');
  const nq = norm(q);
  if (nq) {
    $('fcount').textContent = '찾는 중…';
    for (const p of S.pages) {
      let ls; try { ls = await findLinesOf(p); } catch { continue; }
      if (S.find !== F) return;
      for (const l of ls) {
        const cs = l.chars.filter(c => !/\s/.test(c.ch)); const str = norm(cs.map(c => c.ch).join(''));
        if (str.length !== cs.length) continue;
        for (let i = str.indexOf(nq); i >= 0; i = str.indexOf(nq, i + 1)) {
          const a = cs[i], b = cs[i + nq.length - 1];
          const rect = l.rect ? [a.x0, l.rect[1], b.x1, l.rect[3]] : [a.x0, l.y - l.h * 0.28, b.x1, l.y + l.h * 0.92];
          F.res.push({ pid: p.id, rect });
        }
      }
    }
  }
  if (S.find !== F) return;
  F.cur = F.res.length ? 0 : -1;
  for (const p of S.pages) drawFind(p);
  findShow();
}
function drawFind(p) {
  const e = els.get(p.id); if (!e) return;
  let fl = e.fl; if (!fl) { fl = e.fl = document.createElement('div'); fl.className = 'findLayer'; }
  if (fl.parentNode !== e.pg) e.pg.insertBefore(fl, e.ov);
  fl.innerHTML = '';
  const F = S.find; if (!F || !F.res.length) return;
  const vp = vpOf(p, scale());
  F.res.forEach((r, i) => {
    if (r.pid !== p.id) return;
    const v = normRect(vp.convertToViewportRectangle(r.rect));
    const d = div('fh' + (i === F.cur ? ' cur' : ''), v[0] - 1, v[1], v[2] - v[0] + 2, v[3] - v[1]);
    fl.appendChild(d);
  });
}
function findShow(scroll = true) {
  const F = S.find;
  $('fcount').textContent = !F || !F.q ? '' : F.res.length ? `${F.cur + 1} / ${F.res.length}` : '없음';
  $('fq').classList.toggle('none', !!(F && F.q && !F.res.length));
  if (!scroll || !F || F.cur < 0) return;
  const r = F.res[F.cur], p = pageOf(r.pid), e = els.get(r.pid); if (!p || !e) return;
  const v = normRect(vpOf(p, scale()).convertToViewportRectangle(r.rect));
  const view = $('view'), vr = view.getBoundingClientRect(), pr = e.pg.getBoundingClientRect();
  view.scrollTop += pr.top - vr.top + v[1] - view.clientHeight / 3;
  const x = pr.left - vr.left + v[0]; if (x < 20 || x > view.clientWidth - 40) view.scrollLeft += x - view.clientWidth / 3;
}
function findStep(d) {
  const F = S.find; if (!F || !F.res.length) return;
  const prev = F.res[F.cur]; F.cur = (F.cur + d + F.res.length) % F.res.length;
  for (const id of new Set([prev.pid, F.res[F.cur].pid])) { const p = pageOf(id); if (p) drawFind(p); }
  findShow();
}
function openFind(ev, text) {
  $('findbar').hidden = false; const q = $('fq');
  const sel = (text ?? getSelection().toString()).trim(); if (sel && sel.length < 60 && !sel.includes('\n')) q.value = sel;
  q.focus(); q.select(); if (q.value && (!S.find || S.find.q !== q.value)) runFind(q.value);
}
function closeFind() { $('findbar').hidden = true; S.find = null; for (const p of S.pages) drawFind(p); }
$('fq').addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(() => runFind($('fq').value), 250); });
$('fq').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); if (!S.find || S.find.q !== $('fq').value) runFind($('fq').value); else findStep(e.shiftKey ? -1 : 1); }
  if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
});
$('fnext').onclick = () => findStep(1); $('fprev').onclick = () => findStep(-1); $('fclose').onclick = closeFind;
$('bFind').onclick = openFind;

/* ---------- 탭 ---------- */
function switchDoc(d) {
  if (d === S) return;
  if (S.box) { S.scroll = $('view').scrollTop; S.scrollX = $('view').scrollLeft; S.box.pages.hidden = S.box.thumbs.hidden = true; }
  S = d; els = d.els; thumbs = d.thumbs;
  d.box.pages.hidden = d.box.thumbs.hidden = false;
  $('bZoom').textContent = Math.round(S.zoom * 100) + '%';
  $('empty').classList.toggle('hide', S.pages.length > 0);
  refresh(); $('view').scrollTop = S.scroll || 0; $('view').scrollLeft = S.scrollX || 0;
  for (const p of S.pages) drawOverlay(p);
  if (S.pages.length && S.vm && S.vm !== VM) { const c = S.cur; fitWidth(); if (c != null) goPage(c); } // 다른 탭에서 보기 형식을 바꿨으면 여기도 맞춤
  setTitle(); updateCur(); updateButtons();
  $('fq').value = S.find?.q || ''; findShow(false); if (!S.find) $('findbar').hidden = true;
}
async function closeDoc(d, force) {
  if (!force && d.dirty) {
    const r = await ask(`'${d.name || '새 문서'}'에 저장하지 않은 변경이 있어요. 닫을까요?`, [['취소', null], ['저장 안 하고 닫기', true]]);
    if (!r) return;
  }
  const i = DOCS.indexOf(d); if (i < 0) return;
  for (const s of d.sources) { try { s.pdf.destroy(); } catch {} }
  for (const v of d.preview.values()) { try { v.doc.destroy(); } catch {} }
  d.box.pages.remove(); d.box.thumbs.remove(); DOCS.splice(i, 1);
  idb('readwrite', s => s.delete(d.autoKey)).catch(() => {});
  if (d === S) { S = null; switchDocAfterClose(DOCS[Math.min(i, DOCS.length - 1)] || newDoc()); }
  renderTabs();
}
function switchDocAfterClose(d) { S = { box: null }; switchDoc(d); }
/* 탭 그룹: 문서의 grp가 같은 것끼리 항상 붙어 있음 */
const GROUPS = new Map(); let grpSeq = 0, tabDrag = null, tabEdit = null, tabSel = new Set();
const GRP_COLORS = [['#2563eb', '파랑'], ['#0d9488', '청록'], ['#15803d', '초록'], ['#b45309', '주황'], ['#dc2626', '빨강'], ['#7c3aed', '보라'], ['#64748b', '회색']];
const membersOf = g => DOCS.filter(d => d.grp === g);
function newGroup(name = '', color) {
  const used = new Set([...GROUPS.values()].map(g => g.color));
  const id = ++grpSeq; GROUPS.set(id, { name, color: color || (GRP_COLORS.find(c => !used.has(c[0])) || GRP_COLORS[grpSeq % GRP_COLORS.length])[0], fold: false });
  return id;
}
function setDocs(list) { DOCS.splice(0, DOCS.length, ...list); }
function tidyGroups() { // 빈 그룹은 없애고, 같은 그룹은 처음 나온 자리로 모음
  for (const id of [...GROUPS.keys()]) if (!membersOf(id).length) GROUPS.delete(id);
  const out = [], seen = new Set();
  for (const d of DOCS) { if (seen.has(d)) continue; for (const x of d.grp ? membersOf(d.grp) : [d]) { out.push(x); seen.add(x); } }
  if (out.some((d, k) => d !== DOCS[k])) setDocs(out);
}
function groupTabs(list, g) { // 고른 탭들을 그룹 g 끝에 넣기
  const rest = DOCS.filter(d => !list.includes(d)), last = rest.findLastIndex(d => d.grp === g);
  const at = last >= 0 ? last + 1 : DOCS.slice(0, DOCS.indexOf(list[0])).filter(d => !list.includes(d)).length;
  for (const d of list) { d.grp = g; if (d.dirty) scheduleAuto(d); }
  setDocs([...rest.slice(0, at), ...list, ...rest.slice(at)]);
}
function ungroupTabs(list) { // 그룹에서 빼면 그 그룹 바로 뒤로
  for (const d of list) {
    if (!d.grp) continue; const rest = DOCS.filter(x => x !== d), last = rest.findLastIndex(x => x.grp === d.grp);
    const at = last >= 0 ? last + 1 : DOCS.indexOf(d); d.grp = null; if (d.dirty) scheduleAuto(d);
    setDocs([...rest.slice(0, at), d, ...rest.slice(at)]);
  }
}
const calm = matchMedia('(prefers-reduced-motion:reduce)');
function tabRects() { const m = new Map(); for (const el of $('tabs').querySelectorAll('[data-k]')) m.set(el.dataset.k, el.getBoundingClientRect().left); return m; }
function slideTabs(before) { // 예전 자리에서 새 자리로 미끄러지게
  if (calm.matches) return;
  for (const el of $('tabs').querySelectorAll('[data-k]')) {
    const o = before.get(el.dataset.k);
    if (o === undefined) { el.animate([{ opacity: 0, transform: 'scale(.94)' }, { opacity: 1, transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.32,.72,0,1)' }); continue; }
    const dx = o - el.getBoundingClientRect().left;
    if (Math.abs(dx) > 1) el.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.32,.72,0,1)' });
  }
}
function changeTabs(fn) { const b = tabRects(); fn(); renderTabs(); slideTabs(b); }
function toggleFold(id) { changeTabs(() => { const g = GROUPS.get(id); if (g) g.fold = !g.fold; }); }
let lastTab = null, lastTap = {};
function renderTabs() {
  if (tabDrag || tabEdit) return; // 끄는 중·이름 바꾸는 중에는 다시 그리지 않음
  tidyGroups(); for (const d of tabSel) if (!DOCS.includes(d)) tabSel.delete(d);
  const bar = $('tabs'), wasHidden = bar.hidden;
  const show = DOCS.length > 1 || DOCS.some(d => d.pages.length);
  bar.hidden = !show; if (bar.hidden !== wasHidden) snapPages();
  if (!show) { bar.replaceChildren(); return; }
  const list = []; let pg = null;
  for (const d of DOCS) {
    const g = d.grp && GROUPS.get(d.grp);
    if (g && d.grp !== pg) list.push(groupChip(d.grp, g));
    pg = g ? d.grp : null;
    if (g && g.fold && d !== S) continue; // 접힌 그룹은 보고 있는 탭만 남김
    const t = document.createElement('div'); t.className = 'tab' + (d === S ? ' on' : '') + (tabSel.has(d) ? ' multi' : '') + (g ? ' ing' : ''); t.dataset.k = 'd' + d.id;
    if (g) t.style.setProperty('--gc', g.color);
    const n = document.createElement('span'); n.className = 'tn'; n.textContent = (d.dirty ? '• ' : '') + (d.name || '새 문서');
    t.title = d.name ? d.name + '.pdf' : '새 문서';
    const x = document.createElement('button'); x.className = 'tx'; x.textContent = '×'; x.title = '탭 닫기';
    x.onclick = e => { e.stopPropagation(); closeDoc(d); };
    t.onpointerdown = e => {
      if (e.button !== 0 || e.target === x) return;
      e.preventDefault(); document.activeElement?.blur(); closeMenus();
      if (e.ctrlKey) { if (!tabSel.size) tabSel.add(S); if (tabSel.has(d) && d !== S) tabSel.delete(d); else tabSel.add(d); renderTabs(); return; }
      tabSel.clear(); if (d !== S) switchDoc(d); else renderTabs();
      startTabDrag(e, 'd' + d.id, () => { const now = performance.now(); if (lastTap.d === d && now - lastTap.t < 400) { lastTap = {}; startRename(d); } else lastTap = { d, t: now }; }); // 두 번 누르면 이름 바꾸기
    };
    t.onauxclick = e => { if (e.button === 1) { e.preventDefault(); closeDoc(d); } };
    t.oncontextmenu = e => { e.preventDefault(); openTabMenu(e, d); };
    t.append(n, x); list.push(t);
  }
  const plus = document.createElement('button'); plus.className = 'tplus'; plus.textContent = '+'; plus.title = '파일 열기';
  plus.onclick = () => pickOpen(); list.push(plus);
  bar.replaceChildren(...list);
  if (lastTab !== S.id + '|' + S.name) { lastTab = S.id + '|' + S.name; bar.querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
}
function groupChip(id, g) {
  const c = document.createElement('div'), cnt = membersOf(id).length;
  c.className = 'gchip' + (g.fold ? ' fold' : '') + (g.name ? '' : ' noname'); c.dataset.k = 'g' + id; c.style.setProperty('--gc', g.color);
  const n = document.createElement('span'); n.textContent = g.name; c.append(n);
  if (g.fold) { const b = document.createElement('b'); b.textContent = cnt; c.append(b); }
  c.title = `${g.name || '이름 없는 그룹'} (${cnt}개)\n누르면 ${g.fold ? '펼치기' : '접기'} · 끌면 그룹째 옮기기 · 오른쪽 클릭: 이름·색`;
  c.onpointerdown = e => { if (e.button !== 0) return; e.preventDefault(); closeMenus(); startTabDrag(e, 'g' + id, () => toggleFold(id)); };
  c.oncontextmenu = e => { e.preventDefault(); openGroupMenu(id, e.clientX, e.clientY); };
  return c;
}
$('tabs').addEventListener('wheel', e => { if (!e.ctrlKey && e.deltaY) { $('tabs').scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });

/* 탭·그룹 끌어서 옮기기 */
function startTabDrag(ev, key, onTap) {
  const bar = $('tabs'), x0 = ev.clientX; let on = false, items, me, mine, from, to, grp, raf = 0, px = x0, sl0;
  const isG = key[0] === 'g', gid = isG ? +key.slice(1) : null, doc = isG ? null : DOCS.find(d => 'd' + d.id === key);
  const kGrp = k => k[0] === 'g' ? +k.slice(1) : DOCS.find(d => 'd' + d.id === k)?.grp || null;
  const begin = () => {
    on = true; sl0 = bar.scrollLeft; tabDrag = {};
    items = [...bar.querySelectorAll('[data-k]')].map(el => ({ el, k: el.dataset.k, l: el.offsetLeft, w: el.offsetWidth, g: kGrp(el.dataset.k) }));
    mine = items.filter(i => i.k === key || (isG && i.g === gid)); me = mine[0]; from = items.indexOf(me);
    items = items.filter(i => !mine.includes(i));
    bar.classList.add('moving'); document.body.classList.add('dragging'); for (const m of mine) m.el.classList.add('drag');
    raf = requestAnimationFrame(edge);
  };
  const edge = () => { // 탭이 많을 때 끝으로 끌면 옆으로 넘김
    const r = bar.getBoundingClientRect(), v = px < r.left + 28 ? -8 : px > r.right - 28 ? 8 : 0;
    if (v) { const b = bar.scrollLeft; bar.scrollLeft += v; if (bar.scrollLeft !== b) place(); }
    raf = requestAnimationFrame(edge);
  };
  const place = () => {
    const last = mine[mine.length - 1], w = last.l + last.w - me.l, gap = 2;
    const end = Math.max(last.l + last.w, ...items.map(i => i.l + i.w)); // 줄 끝을 조금만 넘게
    const dx = Math.max(-me.l + 4, Math.min(end - last.l - last.w + 40, px - x0 + bar.scrollLeft - sl0));
    const L = me.l + dx, R = L + w;
    to = items.filter((i, n) => n < from ? L >= i.l + i.w / 2 : R > i.l + i.w / 2).length;
    const P = () => items[to - 1], N = () => items[to];
    if (isG) { // 그룹은 다른 그룹 한가운데로 못 들어감
      if (P() && N() && P().g && P().g === N().g) {
        const same = items.filter(i => i.g === P().g), a = items.indexOf(same[0]), b = items.indexOf(same[same.length - 1]) + 1; to = to - a < b - to ? a : b;
      }
    } else {
      const p = P(), n = N(), prevEnd = p ? p.l + p.w + (items.indexOf(p) >= from ? -(w + gap) : 0) : 0, over = L - prevEnd > 34;
      if (p && p.g && n && n.g === p.g) grp = p.g;
      else if (p && p.g && p.k[0] === 'g' && !GROUPS.get(p.g).fold) grp = over ? null : p.g;
      else if (p && p.g && doc.grp === p.g) grp = over ? null : p.g;
      else grp = null;
      const g = grp && GROUPS.get(grp); me.el.classList.toggle('ing', !!g); if (g) me.el.style.setProperty('--gc', g.color);
    }
    items.forEach((i, n) => { const s = n < from && n >= to ? w + gap : n >= from && n < to ? -(w + gap) : 0; i.el.style.transform = s ? `translateX(${s}px)` : ''; });
    for (const m of mine) m.el.style.transform = `translateX(${dx}px)`;
  };
  const move = e => { px = e.clientX; if (!on) { if (Math.abs(px - x0) < 5) return; begin(); } place(); };
  const finish = keep => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', cancel); removeEventListener('keydown', esc, true); removeEventListener('blur', cancel);
    if (!on) return;
    cancelAnimationFrame(raf); const b = tabRects(); tabDrag = null; bar.classList.remove('moving'); document.body.classList.remove('dragging');
    if (keep) {
      const seq = [...items.slice(0, to), ...mine, ...items.slice(to)], shown = new Set(seq.filter(i => i.k[0] === 'd').map(i => +i.k.slice(1))), out = [];
      if (doc && doc.grp !== grp) { doc.grp = grp; if (doc.dirty) scheduleAuto(doc); }
      for (const i of seq) {
        if (i.k[0] === 'd') out.push(DOCS.find(d => 'd' + d.id === i.k));
        else out.push(...membersOf(i.g).filter(d => !shown.has(d.id))); // 접혀서 안 보이는 탭도 같이
      }
      const uniq = [...new Set(out)]; if (uniq.length === DOCS.length) setDocs(uniq);
    }
    renderTabs(); slideTabs(b);
  };
  const up = () => { const tap = !on; finish(true); if (tap && onTap) onTap(); };
  const cancel = () => finish(false);
  const esc = e => { if (e.key === 'Escape' && on) { e.preventDefault(); e.stopPropagation(); cancel(); } };
  addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', cancel); addEventListener('keydown', esc, true); addEventListener('blur', cancel);
}

/* 파일 이름 바꾸기: 탭에서 바로 입력 */
const cleanName = v => v.trim().replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
function startRename(d) {
  if (tabEdit) return; if (d !== S) switchDoc(d);
  const t = $('tabs').querySelector(`[data-k="d${d.id}"]`), n = t?.querySelector('.tn'); if (!n) return;
  const inp = document.createElement('input'); inp.className = 'tren'; inp.type = 'text'; inp.value = d.name; inp.spellcheck = false;
  const fit = () => { inp.style.width = '0'; inp.style.width = Math.min(420, Math.max(90, inp.scrollWidth + 14)) + 'px'; };
  let over = false; tabEdit = d; t.classList.add('editing'); n.replaceWith(inp); fit(); inp.focus(); inp.select();
  t.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const end = ok => {
    if (over) return; over = true; const v = cleanName(inp.value); tabEdit = null; renderTabs();
    if (ok && v && v !== d.name) renameDoc(d, v);
  };
  inp.oninput = fit;
  for (const ev of ['pointerdown', 'click', 'contextmenu', 'auxclick']) inp.addEventListener(ev, e => e.stopPropagation());
  inp.onkeydown = e => { e.stopPropagation(); if (e.isComposing) return; if (e.key === 'Enter') { e.preventDefault(); end(true); } else if (e.key === 'Escape') { e.preventDefault(); end(false); } };
  inp.onblur = () => { if (document.hasFocus()) end(true); }; // 다른 창에 다녀오는 동안은 그대로 둠
}
function setDocName(d, name) { d.name = name; if (d === S) setTitle(); else { renderTabs(); scheduleAuto(d); } }
/* 브라우저는 파일 이름만 바꾸는 걸 허용하지 않아서: 저장 창으로 새 이름을 받고 → 원본 내용을 그대로 쓰고 → 확인된 뒤에만 옛 파일을 지움 */
async function renameDoc(d, name) {
  const old = d.handle;
  if (!old || !window.showSaveFilePicker) { setDocName(d, name); toast('이름을 바꿨어요. 저장하면 이 이름으로 만들어져요', 3500); return; }
  let h, bytes;
  try { bytes = new Uint8Array(await (await old.getFile()).arrayBuffer()); }
  catch { ask('원본 파일을 찾지 못해서 이름을 바꾸지 못했어요.\n파일이 옮겨졌거나 지워졌을 수 있어요.', [['확인', null]]); return; }
  try { h = await showSaveFilePicker({ suggestedName: name + '.pdf', startIn: old, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] }); }
  catch (e) { if (e.name !== 'AbortError') ask('이름을 바꾸지 못했어요.\n' + (e.message || e), [['확인', null]]); return; }
  try {
    await writeHandle(h, bytes);
    if ((await h.getFile()).size !== bytes.length) throw new Error('새 파일이 제대로 써지지 않았어요. 원본은 그대로 있어요.');
  } catch (e) { ask('이름을 바꾸지 못했어요.\n' + (e.message || e), [['확인', null]]); return; }
  // 같은 파일을 골랐거나 대소문자만 다르면 같은 파일일 수 있으므로 절대 지우지 않음
  const same = h.name.toLowerCase() === old.name.toLowerCase() || await h.isSameEntry(old).catch(() => true);
  let gone = false;
  if (!same) {
    const allow = async () => { try { return await old.requestPermission({ mode: 'readwrite' }) === 'granted'; } catch { return null; } };
    let ok = await allow();
    if (ok === null && await ask(`새 이름으로 만들었어요. 옛 파일(${old.name})을 지울까요?`, [['남겨 두기', null], ['지우기', true]])) ok = await allow();
    if (ok) try { await old.remove(); gone = true; } catch (e) { console.warn('옛 파일 지우기 실패', e); }
  }
  d.handle = h; setDocName(d, h.name.replace(/\.pdf$/i, ''));
  if (gone) try { // 최근 파일에서도 옛 이름 빼기
    const list = (await idb('readonly', s => s.get('recent'))) || [], keep = [];
    for (const r of list) if (!(await r.h.isSameEntry(old).catch(() => false))) keep.push(r);
    await idb('readwrite', s => s.put(keep, 'recent'));
  } catch {}
  addRecent(h);
  toast(gone || same ? `파일 이름을 '${h.name}'(으)로 바꿨어요` : `'${h.name}'(으)로 만들었어요. 옛 파일(${old.name})은 그대로 남아 있어요`, gone || same ? 3000 : 6000);
}

/* 탭·그룹 오른쪽 클릭 메뉴 */
function menuAt(m, x, y) { m.hidden = false; m.style.left = Math.max(8, Math.min(x, innerWidth - m.offsetWidth - 8)) + 'px'; m.style.top = Math.max(8, Math.min(y, innerHeight - m.offsetHeight - 8)) + 'px'; }
function fillMenu(m, rows) {
  m.replaceChildren(...rows.filter(Boolean).map(r => {
    if (r === '-') return document.createElement('hr');
    const b = document.createElement('button'); if (r.danger) b.className = 'danger';
    const s = document.createElement('span'); s.className = 'mi'; if (r.color) { const i = document.createElement('i'); i.style.background = r.color; s.append(i); }
    s.append(r.t); b.append(s); if (r.key) { const k = document.createElement('kbd'); k.textContent = r.key; b.append(k); } b.onclick = e => { e.stopPropagation(); closeMenus(); r.f(); }; return b;
  }));
}
async function closeMany(list) { for (const d of list) { await closeDoc(d); if (DOCS.includes(d)) return; } }
function openTabMenu(e, d) {
  closeMenus(); if (!tabSel.has(d)) { tabSel.clear(); renderTabs(); }
  const list = tabSel.size > 1 ? DOCS.filter(x => tabSel.has(x)) : [d], many = list.length > 1 ? `탭 ${list.length}개` : '';
  const done = f => () => { changeTabs(() => { f(); tabSel.clear(); }); };
  const others = DOCS.filter(x => !list.includes(x)), x = e.clientX, y = e.clientY;
  fillMenu($('tabMenu'), [
    !many && { t: '파일 이름 변경', key: 'F2', f: () => startRename(d) }, !many && '-',
    { t: many ? `${many}를 새 그룹으로` : '새 그룹 만들기', f: () => { const g = newGroup(); done(() => groupTabs(list, g))(); const r = $('tabs').querySelector(`[data-k="g${g}"]`)?.getBoundingClientRect(); openGroupMenu(g, r ? r.left : x, r ? r.bottom + 6 : y); } },
    ...[...GROUPS].filter(([id]) => !list.every(q => q.grp === id)).map(([id, g]) => ({ t: `'${g.name || '이름 없는 그룹'}'에 넣기`, color: g.color, f: done(() => groupTabs(list, id)) })),
    list.some(q => q.grp) && { t: '그룹에서 빼기', f: done(() => ungroupTabs(list)) },
    '-',
    { t: many ? `${many} 닫기` : '탭 닫기', f: () => closeMany(list) },
    others.length && { t: '다른 탭 모두 닫기', f: () => closeMany(others) },
  ]);
  menuAt($('tabMenu'), x, y);
}
function openGroupMenu(id, x, y) {
  closeMenus(); const g = GROUPS.get(id), m = $('grpMenu'); if (!g) return;
  fillMenu(m, ['-', { t: g.fold ? '펼치기' : '접기', f: () => toggleFold(id) }, { t: '그룹 풀기', f: () => changeTabs(() => { for (const d of membersOf(id)) d.grp = null; }) }, { t: '그룹 탭 모두 닫기', danger: true, f: () => closeMany(membersOf(id)) }]);
  const inp = document.createElement('input'); inp.type = 'text'; inp.value = g.name; inp.placeholder = '그룹 이름'; inp.maxLength = 40;
  const save = () => { for (const d of membersOf(id)) if (d.dirty) scheduleAuto(d); };
  inp.oninput = () => { g.name = inp.value.trim(); renderTabs(); save(); };
  inp.onkeydown = e => { e.stopPropagation(); if (e.isComposing) return; if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); closeMenus(); } };
  const sw = document.createElement('div'); sw.className = 'swatches';
  for (const [c, n] of GRP_COLORS) { const b = document.createElement('button'); b.title = n; b.style.setProperty('--c', c); b.classList.toggle('on', c === g.color); b.onclick = () => { g.color = c; for (const q of sw.children) q.classList.toggle('on', q === b); renderTabs(); save(); }; sw.append(b); }
  m.prepend(inp, sw); menuAt(m, x, y); inp.focus(); inp.select();
}
$('grpMenu').addEventListener('click', e => e.stopPropagation());

/* ---------- 화면 그리기 ---------- */
const io = new IntersectionObserver(ents => {
  for (const en of ents) if (en.isIntersecting) drawPage(+en.target.dataset.id);
}, { root: $('view'), rootMargin: '600px 0px' });
const tio = new IntersectionObserver(ents => {
  for (const en of ents) if (en.isIntersecting) drawThumb(+en.target.dataset.id);
}, { root: $('side'), rootMargin: '400px 0px' });

function refresh() {
  const box = S.box.pages, tb = S.box.thumbs;
  const ids = new Set(S.pages.map(p => p.id));
  for (const [id, e] of els) if (!ids.has(id)) { io.unobserve(e.pg); e.pg.remove(); els.delete(id); }
  for (const [id, t] of thumbs) if (!ids.has(id)) { tio.unobserve(t.el); t.el.remove(); thumbs.delete(id); }
  const sc = scale();
  S.pages.forEach((p, i) => {
    let e = els.get(p.id);
    if (!e) {
      const pg = document.createElement('div'); pg.className = 'pg'; pg.dataset.id = p.id;
      const cv = document.createElement('canvas'); const ov = document.createElement('div'); ov.className = 'ov';
      pg.append(cv, ov); e = { pg, cv, ov, key: '' }; els.set(p.id, e); io.observe(pg);
      bindOverlay(ov, p.id);
    }
    const px = pagePx(p, sc);
    e.pg.style.width = px.w / px.dpr + 'px'; e.pg.style.height = px.h / px.dpr + 'px';
    box.appendChild(e.pg);
    let t = thumbs.get(p.id);
    if (!t) {
      const el = document.createElement('div'); el.className = 'th'; el.dataset.id = p.id; el.draggable = true;
      const cv = document.createElement('canvas'); const n = document.createElement('div'); n.className = 'n';
      el.append(cv, n); t = { el, cv, n, key: '' }; thumbs.set(p.id, t); tio.observe(el); bindThumb(el);
    }
    t.n.textContent = i + 1;
    t.el.classList.toggle('sel', S.sel.has(p.id));
    tb.appendChild(t.el);
    if (t.key && t.key !== String(absRot(p))) drawThumb(p.id);
  });
  box.style.setProperty('--pw', Math.max(0, ...S.pages.map(p => { const x = pagePx(p, sc); return x.w / x.dpr; })) + 'px');
  snapPages();
  for (const p of S.pages) { drawOverlay(p); if (isVisible(els.get(p.id).pg)) drawPage(p.id); }
  $('empty').classList.toggle('hide', S.pages.length > 0);
  updateCur(); updateButtons();
}
/* 어느 배율에서나 또렷하게: 페이지 크기와 위치를 모니터의 실제 픽셀에 딱 맞춤
   (소수점 크기로 두면 브라우저가 그림을 다시 늘려 그려서 흐려짐) */
function pagePx(p, sc) {
  const dpr = window.devicePixelRatio || 1, vp = vpOf(p, sc);
  return { dpr, w: Math.max(1, Math.round(vp.width * dpr)), h: Math.max(1, Math.round(vp.height * dpr)) };
}
function snapPages() {
  const dpr = window.devicePixelRatio || 1, v = $('view'), list = [];
  v.style.marginLeft = v.style.marginTop = '0px'; // 스크롤 영역 자체도 픽셀에 맞춤
  const o = v.getBoundingClientRect(), up = q => (Math.ceil(q * dpr - .02) / dpr - q) + 'px';
  v.style.marginLeft = up(o.left); v.style.marginTop = up(o.top);
  for (const e of els.values()) { e.pg.style.left = e.pg.style.top = '0px'; }
  for (const e of els.values()) { const r = e.pg.getBoundingClientRect(); list.push([e, r.left + v.scrollLeft, r.top + v.scrollTop]); }
  for (const [e, x, y] of list) { e.pg.style.left = Math.round(x * dpr) / dpr - x + 'px'; e.pg.style.top = Math.round(y * dpr) / dpr - y + 'px'; }
}
// 창 크기가 바뀌거나, 배율이 다른 모니터로 옮기면 다시 맞춤
let lastDpr = window.devicePixelRatio;
addEventListener('resize', () => {
  if (devicePixelRatio !== lastDpr) { lastDpr = devicePixelRatio; if (S.pages.length) refresh(); } else snapPages();
});
/* 얇은 가로·세로 선(표 선)이 두 픽셀에 걸쳐 번지지 않게, 화면에 그릴 때만 픽셀에 맞춤. 저장·인쇄에는 영향 없음 */
function crispLines(ctx) {
  const MAXT = 3, P = CanvasRenderingContext2D.prototype;
  let subs = [], cur = null, ok = true, M = null, prev = null;
  const pt = (x, y) => [M.a * x + M.c * y + M.e, M.b * x + M.d * y + M.f];
  const wrap = (n, f) => { ctx[n] = function (...a) { f(...a); return P[n].apply(this, a); }; };
  wrap('beginPath', () => { subs = []; cur = null; ok = true; });
  wrap('moveTo', (x, y) => { if (!ok) return; if (subs.length > 3000) { ok = false; return; } M = ctx.getTransform(); cur = { p: [pt(x, y)], z: false }; subs.push(cur); });
  wrap('lineTo', (x, y) => { if (!ok) return; if (!cur || cur.p.length > 5) { ok = false; return; } cur.p.push(pt(x, y)); });
  wrap('closePath', () => { if (cur) cur.z = true; });
  for (const n of ['bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'ellipse', 'rect', 'roundRect']) wrap(n, () => { ok = false; });
  const flat = (a, b) => Math.abs(a[0] - b[0]) < .02 || Math.abs(a[1] - b[1]) < .02;
  const usable = style => ok && subs.length && typeof style === 'string' && ctx.globalAlpha === 1;
  const paint = (rects, style) => {
    P.save.call(ctx); P.setTransform.call(ctx, 1, 0, 0, 1, 0, 0); ctx.fillStyle = style;
    for (const r of rects) P.fillRect.call(ctx, r[0], r[1], r[2], r[3]);
    P.restore.call(ctx);
  };
  ctx.fill = function (...a) {
    if (!a.some(x => x instanceof Path2D) && usable(ctx.fillStyle)) {
      const out = []; let pv = prev;
      for (const s of subs) {
        const q = s.p; if (q.length < 4 || q.length > 5 || (q.length === 5 && Math.hypot(q[4][0] - q[0][0], q[4][1] - q[0][1]) > .02)) { out.length = 0; break; }
        if (![0, 1, 2, 3].every(i => flat(q[i], q[(i + 1) % 4]))) { out.length = 0; break; }
        const xs = q.map(v => v[0]), ys = q.map(v => v[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
        const w = x1 - x0, h = y1 - y0, hz = h <= w, t = hz ? h : w; if (t > MAXT || (hz ? w : h) < 4) { out.length = 0; break; }
        const a0 = hz ? y0 : x0, T = Math.max(1, Math.round(t));
        let at = Math.round(a0 + t / 2 - T / 2);
        let end = at + T;
        if (pv && pv.hz === hz && Math.abs(pv.b - a0) < .05) { at = pv.end; end = Math.max(at, Math.round(a0 + t)); } // 맞붙은 얇은 띠(그라데이션)는 틈이 안 생기게
        pv = { hz, b: a0 + t, end };
        const l0 = Math.round(hz ? x0 : y0), l1 = Math.round(hz ? x1 : y1);
        out.push(hz ? [l0, at, l1 - l0, end - at] : [at, l0, end - at, l1 - l0]);
      }
      if (out.length === subs.length) { prev = pv; paint(out, ctx.fillStyle); return; }
    }
    prev = null; return P.fill.apply(this, a);
  };
  ctx.stroke = function (...a) {
    if (!a.length && usable(ctx.strokeStyle) && !ctx.getLineDash().length) {
      const m = ctx.getTransform(), lw = ctx.lineWidth, tv = lw * Math.max(Math.abs(m.b), Math.abs(m.d)), th = lw * Math.max(Math.abs(m.a), Math.abs(m.c));
      if (tv <= MAXT && th <= MAXT && (Math.abs(m.b) + Math.abs(m.c) < 1e-6 || Math.abs(m.a) + Math.abs(m.d) < 1e-6)) {
        const out = []; let good = true;
        for (const s of subs) {
          const q = s.z ? [...s.p, s.p[0]] : s.p; if (q.length < 2) continue;
          for (let i = 1; i < q.length && good; i++) {
            const [A, B] = [q[i - 1], q[i]]; if (!flat(A, B)) { good = false; break; }
            const hz = Math.abs(A[1] - B[1]) < .02, t = hz ? tv : th, T = Math.max(1, Math.round(t));
            const ext = ctx.lineCap !== 'butt' || q.length > 2 ? (hz ? th : tv) / 2 : 0;
            const c = hz ? (A[1] + B[1]) / 2 : (A[0] + B[0]) / 2, at = Math.round(c - T / 2);
            const k = hz ? 0 : 1, l0 = Math.round(Math.min(A[k], B[k]) - ext), l1 = Math.round(Math.max(A[k], B[k]) + ext);
            if (l1 > l0) out.push(hz ? [l0, at, l1 - l0, T] : [at, l0, T, l1 - l0]);
          }
          if (!good) break;
        }
        if (good && out.length) { paint(out, ctx.strokeStyle); return; }
      }
    }
    return P.stroke.apply(this, a);
  };
  return ctx;
}
function isVisible(el) {
  const v = $('view').getBoundingClientRect(), r = el.getBoundingClientRect();
  return r.bottom > v.top - 600 && r.top < v.bottom + 600;
}
async function drawPage(id) {
  const p = S.pages.find(x => x.id === id), e = els.get(id); if (!p || !e) return;
  const pv = S.preview.get(id), usePv = pv && pv.key === annKey(p);
  const sc = scale(), px = pagePx(p, sc), key = sc + '|' + px.dpr + '|' + absRot(p) + '|' + p.src + ':' + p.idx + (usePv ? '|pv' + pv.n : '');
  if (e.key === key) return; e.key = key;
  buildTextLayer(p, e, sc);
  const pr = usePv ? pv.proxy : proxy(p);
  const k = Math.min(1, Math.sqrt(9e7 / (px.w * px.h))); // 아주 크게 확대했을 때만 메모리 한도로 낮춤
  const vp = pr.getViewport({ scale: sc * px.dpr * k, rotation: absRot(p) });
  const cv = document.createElement('canvas'); cv.width = Math.round(px.w * k); cv.height = Math.round(px.h * k);
  if (e.task) { try { e.task.cancel(); } catch {} }
  const task = pr.render({ canvasContext: crispLines(cv.getContext('2d')), viewport: vp });
  e.task = task;
  try { await task.promise; } catch (err) { if (err?.name !== 'RenderingCancelledException') console.error(err); return; }
  if (e.key !== key) return;
  e.pg.replaceChild(cv, e.cv); e.cv = cv; e.task = null;
}
/* 글자 선택·복사: 글자가 있는 PDF는 pdf.js 텍스트 레이어, 스캔본은 OCR 결과로 레이어 */
async function textOf(p) { const k = p.src + ':' + p.idx; if (!S.tc.has(k)) S.tc.set(k, proxy(p).getTextContent()); return S.tc.get(k); }
async function buildTextLayer(p, e, sc) {
  const pv = S.preview.get(p.id), usePv = pv && pv.key === annKey(p); // 고친 뒤에는 고친 결과의 글자로 (지운 글자는 선택 안 됨)
  const key = sc + '|' + absRot(p) + '|' + p.src + ':' + p.idx + '|' + (S.lines.has(lineKey(p) + '#ocr') || S.lines.has(lineKey(p)) ? 'L' : '') + (usePv ? '|pv' + pv.n : '');
  if (e.tlKey === key) return; e.tlKey = key;
  e.tl?.remove(); e.ocrBtn?.remove(); e.ocrBtn = null;
  const div = document.createElement('div'); div.className = 'textLayer';
  e.pg.insertBefore(div, e.ov); e.tl = div; e.pg.style.setProperty('--scale-factor', sc);
  try {
    const tc = usePv ? await (pv.tc ||= pv.proxy.getTextContent()) : await textOf(p); if (e.tlKey !== key) return;
    if (tc.items.some(i => i.str && i.str.trim()) || (usePv && (await textOf(p)).items.some(i => i.str && i.str.trim()))) {
      const vp = (usePv ? pv.proxy : proxy(p)).getViewport({ scale: sc, rotation: absRot(p) });
      await new pdfjsLib.TextLayer({ textContentSource: tc, container: div, viewport: vp }).render();
      return;
    }
    // 스캔본: 이미 인식한 결과가 있으면 그걸로, 없으면 '글자 인식' 버튼
    const ls = S.lines.get(lineKey(p) + '#ocr') || S.lines.get(lineKey(p));
    if (ls && ls.length) { ocrLayer(p, div, sc, ls); return; }
    const b = document.createElement('button'); b.className = 'ocrbtn'; b.textContent = '글자 인식해서 복사하기';
    b.title = '스캔본이라 글자를 바로 선택할 수 없어요. 누르면 글자를 인식해요(OCR).';
    b.onclick = async ev => { ev.stopPropagation(); b.disabled = true; b.textContent = '인식 중…'; try { await getLines(p); } catch {} e.tlKey = ''; buildTextLayer(p, e, scale()); };
    e.pg.appendChild(b); e.ocrBtn = b;
  } catch (err) { console.warn('텍스트 레이어 실패', err); }
}
function ocrLayer(p, div, sc, ls) {
  div.classList.add('ocr');
  const vp = vpOf(p, sc);
  const c = document.createElement('canvas').getContext('2d');
  for (const l of ls) {
    for (const w of [l]) {
      const r = normRect(vp.convertToViewportRectangle(w.cover)); const h = r[3] - r[1], wd = r[2] - r[0];
      if (h < 2 || wd < 2) continue;
      const sp = document.createElement('span'); sp.textContent = w.text + ' ';
      const fs = h * 0.85; c.font = `${fs}px sans-serif`; const mw = c.measureText(w.text).width || 1;
      Object.assign(sp.style, { left: r[0] + 'px', top: r[1] + 'px', fontSize: fs + 'px', fontFamily: 'sans-serif', transform: `scaleX(${wd / mw})` });
      div.appendChild(sp);
    }
    div.appendChild(document.createElement('br'));
  }
}
/* 고친 페이지는 실제 저장될 모습으로 다시 그려서 보여줌 */
const annKey = p => JSON.stringify(p.annots);
const pvTimer = new Map();
function schedulePreview(p) { clearTimeout(pvTimer.get(p.id)); pvTimer.set(p.id, setTimeout(() => makePreview(p.id), 250)); }
async function makePreview(id) {
  const p = pageOf(id); if (!p) return;
  const key = annKey(p), old = S.preview.get(id);
  if (!p.annots.some(a => (a.type === 'text' && a.kind === 'pdf') || a.type === 'erase' || a.type === 'img')) {
    if (old) { S.preview.delete(id); old.doc.destroy(); const e = els.get(id); if (e) e.key = ''; drawPage(id); drawOverlay(p); }
    return;
  }
  if (old && old.key === key) { // 같은 상태로 돌아왔으면 (예: 빈 글자 상자 취소) 미리보기를 다시 보여 줌
    const e = els.get(id); if (e && !e.key.endsWith('|pv' + old.n)) { e.key = ''; drawPage(id); drawOverlay(p); }
    return;
  }
  if (els.get(id)?.pg.querySelector('[contenteditable]')) return;
  try {
    const bytes = await buildPdf([p]);
    const cur = pageOf(id); if (!cur || annKey(cur) !== key) return;
    const doc = await pdfjsLib.getDocument({ data: bytes, ...PDFOPT }).promise; const pr = await doc.getPage(1);
    if (old) old.doc.destroy();
    S.preview.set(id, { key, doc, proxy: pr, n: (old?.n || 0) + 1 });
    const e = els.get(id); if (e) e.key = ''; drawPage(id); drawOverlay(cur);
  } catch (err) { console.warn('미리보기 실패', err); }
}
let thumbQ = Promise.resolve();
function drawThumb(id) {
  thumbQ = thumbQ.then(async () => {
    const p = S.pages.find(x => x.id === id), t = thumbs.get(id); if (!p || !t) return;
    const key = String(absRot(p)); if (t.key === key) return;
    const cv = await renderToCanvas(p, 110 * 2);
    cv.style.width = Math.round(cv.width / 2) + 'px';
    t.el.replaceChild(cv, t.cv); t.cv = cv; t.key = key;
  }).catch(console.error);
}
async function renderToCanvas(p, width) {
  const v1 = vpOf(p, 1); const vp = vpOf(p, width / v1.width);
  const cv = document.createElement('canvas'); cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
  await proxy(p).render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
  return cv;
}
function rezoom(z, keepCenter = true) {
  const v = $('view'); const ratio = (v.scrollTop + v.clientHeight / 2) / (v.scrollHeight || 1);
  S.zoom = Math.max(0.25, Math.min(5, z));
  $('bZoom').textContent = Math.round(S.zoom * 100) + '%';
  for (const e of els.values()) e.key = '';
  refresh();
  if (keepCenter) v.scrollTop = ratio * v.scrollHeight - v.clientHeight / 2;
}
/* ---------- 보기 형식: 1 한 쪽 / 2 두 쪽 / 3 여러 쪽 ---------- */
let VM = [1, 2, 3].includes(lsGet('view', 1)) ? lsGet('view', 1) : 1;
const VIEW_GAP = 14;
const viewCols = () => Math.min(VM === 3 ? 4 : VM, S.pages.length || 1);
function fitZoom(whole) { // 폭 맞춤 (whole: 한 쪽 전체가 화면에 들어오게)
  const v = $('view'), n = viewCols(), sz = (n > 1 ? S.pages : S.pages.slice(0, 5)).map(p => vpOf(p, PX)), w = Math.max(...sz.map(q => q.width)) * n;
  const z = Math.min(2, (v.clientWidth - 48 - VIEW_GAP * (n - 1)) / w);
  return whole ? Math.min(z, (v.clientHeight - 28) / Math.max(...sz.map(q => q.height))) : z;
}
function fitWidth() { if (!S.pages.length) return; S.vm = VM; rezoom(fitZoom(false), false); }
function goPage(id, middle) {
  const v = $('view'), e = els.get(id); if (!e) return; const r = e.pg.getBoundingClientRect(), o = v.getBoundingClientRect();
  v.scrollTop += r.top - o.top - (middle ? Math.max(12, (v.clientHeight - r.height) / 2) : 12); updateCur();
}
function applyView() { $('pages').className = 'vm' + VM; $('viewSeg').querySelectorAll('button').forEach(b => b.classList.toggle('on', +b.dataset.v === VM)); moveInd($('viewSeg')); }
function setView(n) { // 보던 쪽을 그대로 보면서 형식만 바꿈
  const cur = S.cur; VM = n; lsSet('view', n); applyView(); if (!S.pages.length) return;
  fitWidth(); if (cur != null) goPage(cur);
}
function fitTo(whole) { const cur = S.cur; if (!S.pages.length) return; rezoom(fitZoom(whole), false); if (cur != null) goPage(cur, whole); }
function updateCur() {
  const v = $('view'), mid = v.getBoundingClientRect().top + v.clientHeight / 3;
  let cur = null, row = -1e9, n = 0;
  for (const p of S.pages) { const e = els.get(p.id); if (!e) continue; const r = e.pg.getBoundingClientRect(); if (r.top > mid) break; if (r.top > row + 4) { cur = p.id; row = r.top; n = 0; } n++; } // 여러 쪽 보기에서는 그 줄의 첫 쪽
  if (cur == null && S.pages.length) cur = S.pages[0].id;
  if (cur !== S.cur) {
    if (S.cur != null) thumbs.get(S.cur)?.el.classList.remove('cur');
    S.cur = cur; const t = thumbs.get(cur);
    if (t) { t.el.classList.add('cur'); const sb = $('side'), r = t.el.getBoundingClientRect(), sr = sb.getBoundingClientRect(); if (r.top < sr.top || r.bottom > sr.bottom) t.el.scrollIntoView({ block: 'nearest' }); }
  }
  const i = S.pages.findIndex(p => p.id === cur);
  $('stPage').textContent = S.pages.length ? `${i + 1}${n > 1 ? '-' + (i + n) : ''} / ${S.pages.length} 페이지` : '';
}
function updateButtons() {
  const has = S.pages.length > 0;
  for (const id of ['bSave', 'bSaveAs', 'bPrint', 'bRotL', 'bRotR', 'bDel', 'bExtract', 'bSplit']) $(id).disabled = !has;
  $('bUndo').disabled = !S.undo.length; $('bRedo').disabled = !S.redo.length;
}
$('view').addEventListener('scroll', () => requestAnimationFrame(updateCur));
window.addEventListener('resize', () => requestAnimationFrame(updateCur));

/* ---------- 썸네일: 선택·순서 변경 ---------- */
let lastClick = null, dragIds = null, dropAt = null;
const mark = document.createElement('div'); mark.className = 'drop-mark';
function bindThumb(el) {
  el.addEventListener('click', ev => {
    const id = +el.dataset.id;
    if (ev.shiftKey && lastClick != null) {
      const a = S.pages.findIndex(p => p.id === lastClick), b = S.pages.findIndex(p => p.id === id);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) S.sel.add(S.pages[i].id);
    } else if (ev.ctrlKey || ev.metaKey) { S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id); lastClick = id; }
    else { S.sel = new Set([id]); lastClick = id; els.get(id)?.pg.scrollIntoView({ block: 'start' }); }
    for (const [i, t] of thumbs) t.el.classList.toggle('sel', S.sel.has(i));
  });
  el.addEventListener('dragstart', ev => {
    const id = +el.dataset.id;
    dragIds = S.sel.has(id) ? S.pages.filter(p => S.sel.has(p.id)).map(p => p.id) : [id];
    ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/x-page', '1');
    requestAnimationFrame(() => dragIds.forEach(i => thumbs.get(i)?.el.classList.add('dragging')));
  });
  el.addEventListener('dragend', () => { thumbs.forEach(t => t.el.classList.remove('dragging')); mark.remove(); dragIds = null; });
}
$('thumbs').addEventListener('dragover', ev => {
  if (!dragIds) return; ev.preventDefault();
  const list = [...thumbs.values()].map(t => t.el);
  let at = list.length;
  for (let i = 0; i < list.length; i++) { const r = list[i].getBoundingClientRect(); if (ev.clientY < r.top + r.height / 2) { at = i; break; } }
  dropAt = at; const ref = S.pages[at] ? thumbs.get(S.pages[at].id).el : null;
  S.box.thumbs.insertBefore(mark, ref);
});
$('thumbs').addEventListener('drop', ev => {
  if (!dragIds) return; ev.preventDefault(); ev.stopPropagation(); mark.remove();
  const ids = dragIds, at = dropAt; dragIds = null;
  change(() => {
    const target = S.pages[at]?.id;
    const moving = S.pages.filter(p => ids.includes(p.id));
    S.pages = S.pages.filter(p => !ids.includes(p.id));
    let i = target == null ? S.pages.length : S.pages.findIndex(p => p.id === target);
    if (i < 0) i = S.pages.length;
    S.pages.splice(i, 0, ...moving);
  });
});

/* ---------- 페이지 작업 ---------- */
function targets() {
  const sel = S.pages.filter(p => S.sel.has(p.id));
  return sel.length ? sel : S.pages.filter(p => p.id === S.cur);
}
function rotate(d) {
  const ts = targets(); if (!ts.length) return;
  const ids = ts.map(p => p.id);
  change(() => S.pages.forEach(p => { if (ids.includes(p.id)) p.rot = (p.rot + d + 360) % 360; }));
}
async function delPages() {
  const ts = targets(); if (!ts.length) return;
  if (ts.length >= S.pages.length) { ask('모든 페이지를 지울 수는 없어요.', [['확인', null]]); return; }
  const ids = new Set(ts.map(p => p.id));
  change(() => { S.pages = S.pages.filter(p => !ids.has(p.id)); });
  S.sel.clear(); toast(`${ids.size}페이지를 지웠어요 (Ctrl+Z로 되돌리기)`);
}

/* ---------- 주석(글자·지우기·형광펜) ---------- */
function findAnnot(aid) {
  for (const p of S.pages) { const a = p.annots.find(x => x.id === aid); if (a) return [p, a]; }
  return [];
}
function drawOverlay(p) {
  const e = els.get(p.id); if (!e) return;
  const ov = e.ov; ov.innerHTML = '';
  const sc = scale(), vp = vpOf(p, sc), rotNow = absRot(p);
  const pv = S.preview.get(p.id), fresh = !!pv && pv.key === annKey(p);
  if (pv && !fresh && e.key.includes('|pv')) { e.key = ''; if (isVisible(e.pg)) drawPage(p.id); }
  if (p.annots.length || pv) schedulePreview(p);
  const gh = fresh ? ' ghost' : '';
  for (const a of p.annots) {
    if (a.type === 'box' || a.type === 'hl') {
      const r = normRect(vp.convertToViewportRectangle(a.rect));
      const d = div('an ' + a.type + gh, r[0], r[1], r[2] - r[0], r[3] - r[1]); d.dataset.aid = a.id; if (a.color) d.style.setProperty('--hc', a.color);
      if (S.selAnnot === a.id) { d.classList.add('sel'); for (const c of ['tl', 'tr', 'bl', 'br']) { const h = document.createElement('div'); h.className = 'hd ' + c; h.dataset.c = c; d.appendChild(h); } addX(d); }
      ov.appendChild(d);
    } else if (a.type === 'erase') {
      const r = normRect(vp.convertToViewportRectangle(a.rect));
      const d = div('an erase' + (fresh ? ' ghost' : ''), r[0], r[1], r[2] - r[0], r[3] - r[1]); d.dataset.aid = a.id; d.dataset.mode = a.mode;
      if (fresh) continue; d.classList.add('passive'); delete d.dataset.aid; // 지운 자리는 상자로 남기지 않음 (되돌리기는 Ctrl+Z)
      if (false) { d.classList.add('sel'); for (const c of ['tl', 'tr', 'bl', 'br']) { const h = document.createElement('div'); h.className = 'hd ' + c; h.dataset.c = c; d.appendChild(h); } addX(d); }
      ov.appendChild(d);
    } else if (a.type === 'img') {
      if (!fresh) { const o = normRect(vp.convertToViewportRectangle(a.orig)); ov.appendChild(div('an cover', o[0], o[1], o[2] - o[0], o[3] - o[1])); }
      if (a.del) continue;
      const r = normRect(vp.convertToViewportRectangle(a.rect));
      const d = div('an img' + gh, r[0], r[1], r[2] - r[0], r[3] - r[1]); d.dataset.aid = a.id;
      const bmp = IMGBMP.get(a.bmp); if (bmp && !fresh) d.style.backgroundImage = `url(${bmp})`;
      if (S.selAnnot === a.id) { d.classList.add('sel'); for (const c of ['tl', 'tr', 'bl', 'br']) { const h = document.createElement('div'); h.className = 'hd ' + c; h.dataset.c = c; d.appendChild(h); } addX(d); }
      ov.appendChild(d);
    } else if (a.type === 'stamp') {
      const r = normRect(vp.convertToViewportRectangle(a.rect)), w = r[2] - r[0], h = r[3] - r[1];
      const d = div('an stamp' + gh, r[0], r[1], w, h); d.dataset.aid = a.id;
      const im = STAMPS.get(a.sid);
      if (im && !fresh) {
        const t = (rotNow - a.rot + 360) % 360, sw = t % 180 ? h : w, sh = t % 180 ? w : h, g = document.createElement('img');
        g.src = im.url; g.draggable = false; g.style.cssText = `left:${(w - sw) / 2}px;top:${(h - sh) / 2}px;width:${sw}px;height:${sh}px;transform:rotate(${t}deg)`; d.appendChild(g);
      }
      if (S.selAnnot === a.id) { d.classList.add('sel'); for (const c of ['tl', 'tr', 'bl', 'br']) { const q = document.createElement('div'); q.className = 'hd ' + c; q.dataset.c = c; d.appendChild(q); } addX(d); }
      ov.appendChild(d);
    } else if (a.type === 'pen') {
      const vpts = a.pts.map(q => vp.convertToViewportPoint(q[0], q[1])), w = a.w * sc;
      const xs = vpts.map(q => q[0]), ys = vpts.map(q => q[1]);
      const l = Math.min(...xs) - w / 2, t = Math.min(...ys) - w / 2;
      const d = div('an pen' + gh, l, t, Math.max(...xs) - l + w / 2, Math.max(...ys) - t + w / 2); d.dataset.aid = a.id;
      d.innerHTML = penSvg(vpts.map(q => [q[0] - l, q[1] - t]), w, a.color);
      if (S.selAnnot === a.id) { d.classList.add('sel'); addX(d); }
      ov.appendChild(d);
    } else if (a.type === 'text') {
      if (a.cover && !fresh) { const r = normRect(vp.convertToViewportRectangle(a.cover)); ov.appendChild(div('an cover', r[0], r[1], r[2] - r[0], r[3] - r[1])); }
      const [x, y] = vp.convertToViewportPoint(a.ax, a.ay);
      const d = document.createElement('div'); d.className = 'an tx' + (a.white ? ' wh' : '') + gh; d.style.fontFamily = `"${FONTS[fontOf(a)].css}", NotoKR, sans-serif`;
      d.dataset.aid = a.id;
      Object.assign(d.style, { left: x + 'px', top: y + 'px', fontSize: a.size * sc + 'px', color: a.color });
      const delta = (rotNow - a.rot + 360) % 360; if (delta) d.style.transform = `rotate(${delta}deg)`;
      d.textContent = a.text;
      if (S.selAnnot === a.id) { d.classList.add('sel'); addX(d); }
      ov.appendChild(d);
    }
  }
  if (S.tool === 'edit') drawImgHits(p);
  if (S.tool === 'edit') drawHints(p);
  if (S.find) drawFind(p);
}
/* ---------- 진짜 지우개 ---------- */
const ER = { mode: lsGet('erase', 'text') }; // text: 글자만, all: 전부, box: 흰 상자
function syncErUi() {
  $('erMode').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === ER.mode)); moveInd($('erMode'));
  $('erTip').textContent = { text: '표 선·칸 색은 두고 글자만 지워요', all: '글자·선·그림까지 그 자리를 비워요', box: '흰 상자로 덮어요 (스캔본용)' }[ER.mode];
}
$('erMode').onclick = e => { const b = e.target.closest('button'); if (!b) return; ER.mode = b.dataset.v; lsSet('erase', ER.mode); syncErUi(); };
function eraseMany(p, list, mode) { // list: PDF 좌표 사각형들. 한 번에 되돌릴 수 있게 묶어서 지움
  const vp = vpOf(p, scale()), vrs = list.map(r => normRect(vp.convertToViewportRectangle(r)));
  // 이 자리에 있던 내가 넣은 것들도 같이 정리 (고친 글자는 빈 글자로, 넣은 것은 삭제)
  const ov = els.get(p.id).ov, o = ov.getBoundingClientRect();
  const inside = el => { const b = el.getBoundingClientRect(), cx = (b.left + b.right) / 2 - o.left, cy = (b.top + b.bottom) / 2 - o.top; return vrs.some(v => cx >= v[0] && cx <= v[2] && cy >= v[1] && cy <= v[3]); };
  const hitIds = new Set([...ov.querySelectorAll('.an[data-aid]:not(.erase):not(.cover)')].filter(inside).map(el => +el.dataset.aid));
  change(() => {
    p.annots = p.annots.filter(x => {
      if (!hitIds.has(x.id)) return true;
      if (x.type === 'text' && x.lineKey) { x.text = ''; x.ax = x.ax0 ?? x.ax; x.ay = x.ay0 ?? x.ay; return true; }
      if (x.type === 'img') { x.del = true; return true; }
      return false;
    });
    for (const r of list) p.annots.push(mode === 'box' ? { id: uid++, type: 'box', rect: r } : { id: uid++, type: 'erase', rect: r, mode });
  });
  S.selAnnot = null; drawOverlay(p); return hitIds.size;
}
async function eraseArea(p, r) {
  const n = eraseMany(p, [r], ER.mode);
  if (ER.mode === 'text') { // 지울 글자가 없으면 알려 줌 (스캔본 등)
    try {
      const tc = await textOf(p);
      const any = tc.items.some(it => { if (!it.str || !it.str.trim()) return false; const [, , , d, e, f] = it.transform; const cy = f + Math.abs(d) * 0.35; return e + it.width > r[0] && e < r[2] && cy >= r[1] && cy <= r[3]; });
      if (!any && !n) toast('이 자리엔 지울 글자가 없어요. 선이나 그림까지 지우려면 위에서 \'전부\'를 고르세요.', 5000);
    } catch {}
  }
}

/* ---------- 원래 문서의 그림 옮기기 ---------- */
const IMGBMP = new Map(); let bmpSeq = 0;
async function pageImages(p) {
  S.imgs ||= new Map(); const key = lineKey(p);
  if (S.imgs.has(key)) return S.imgs.get(key);
  S.imgs.set(key, null);
  const out = [];
  try {
    const pr = proxy(p), ol = await pr.getOperatorList(), O = pdfjsLib.OPS;
    const [vx0, vy0, vx1, vy1] = pr.view, pageA = (vx1 - vx0) * (vy1 - vy0);
    let ctm = [1, 0, 0, 1, 0, 0], form = 0; const st = [];
    for (let i = 0; i < ol.fnArray.length; i++) {
      const f = ol.fnArray[i], a = ol.argsArray[i];
      if (f === O.save) st.push(ctm);
      else if (f === O.restore) ctm = st.pop() || ctm;
      else if (f === O.transform) ctm = mmul(a, ctm);
      else if (f === O.paintFormXObjectBegin) form++;
      else if (f === O.paintFormXObjectEnd) form--;
      else if (f === O.paintImageXObject && !form) {
        if (Math.abs(ctm[1]) > 1e-3 || Math.abs(ctm[2]) > 1e-3) continue; // 돌아간 그림은 제외
        const pts = [[0, 0], [1, 1]].map(([x, y]) => mpt(ctm, x, y));
        const r = [Math.min(pts[0][0], pts[1][0]), Math.min(pts[0][1], pts[1][1]), Math.max(pts[0][0], pts[1][0]), Math.max(pts[0][1], pts[1][1])];
        const w = r[2] - r[0], h = r[3] - r[1];
        if (w < 6 || h < 6 || w * h > pageA * 0.8) continue; // 너무 작거나 페이지 전체(스캔본)는 제외
        out.push({ orig: r.map(v => Math.round(v * 1000) / 1000) });
      }
    }
  } catch (e) { console.warn('그림 찾기 실패', e); }
  S.imgs.set(key, out); return out;
}
function drawImgHits(p) {
  S.imgs ||= new Map();
  const ims = S.imgs.get(lineKey(p));
  if (ims === undefined) { pageImages(p).then(() => { const cur = pageOf(p.id); if (cur && S.tool === 'edit') drawOverlay(cur); }); return; }
  if (!ims) return;
  const e = els.get(p.id), vp = vpOf(p, scale());
  ims.forEach((im, i) => {
    if (p.annots.some(a => a.type === 'img' && a.orig.every((v, j) => Math.abs(v - im.orig[j]) < 0.01))) return;
    const r = normRect(vp.convertToViewportRectangle(im.orig));
    const d = div('imghit', r[0], r[1], r[2] - r[0], r[3] - r[1]); d.dataset.ii = i;
    d.title = '그림 — 끌어서 옮기기 · 모서리로 크기 · Delete로 지우기';
    if (S.selImg === p.id + ':' + i) { d.classList.add('sel'); for (const c of ['tl', 'tr', 'bl', 'br']) { const h = document.createElement('div'); h.className = 'hd ' + c; h.dataset.c = c; d.appendChild(h); } addX(d); }
    e.ov.appendChild(d);
  });
}
function selectImg(p, i) {
  const prevA = S.selAnnot; S.selAnnot = null; S.selImg = p.id + ':' + i;
  if (prevA != null) { const [pp] = findAnnot(prevA); if (pp && pp !== p) drawOverlay(pp); }
  drawOverlay(p);
}
function imgAnnot(p, im) { // 처음 손댈 때 지금 화면에서 그림을 잘라 둠 (옮기는 동안 보여 줄 용도)
  const a = { id: uid++, type: 'img', orig: im.orig.slice(), rect: im.orig.slice(), del: false, bmp: ++bmpSeq };
  try {
    const e = els.get(p.id), cv = e.cv, k = cv.width / e.pg.clientWidth;
    const r = normRect(vpOf(p, scale()).convertToViewportRectangle(im.orig));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round((r[2] - r[0]) * k)); c.height = Math.max(1, Math.round((r[3] - r[1]) * k));
    c.getContext('2d').drawImage(cv, r[0] * k, r[1] * k, c.width, c.height, 0, 0, c.width, c.height);
    IMGBMP.set(a.bmp, c.toDataURL());
  } catch {}
  return a;
}
// 고른 것을 방향키로 조금씩 (Shift: 10칸)
function nudge(dxp, dyp) {
  if (S.selImg) {
    const [pid, i] = S.selImg.split(':').map(Number), p = pageOf(pid), im = p && (S.imgs.get(lineKey(p)) || [])[i]; if (!im) return false;
    const a = imgAnnot(p, im); change(() => p.annots.push(a)); S.selImg = null; S.selAnnot = a.id;
  }
  if (S.selAnnot == null) return false;
  const [p, a] = findAnnot(S.selAnnot); if (!p) return false;
  const vp = vpOf(p, scale());
  const sh = (x, y) => { const [vx, vy] = vp.convertToViewportPoint(x, y); return vp.convertToPdfPoint(vx + dxp, vy + dyp); };
  change(() => {
    if (a.type === 'text') [a.ax, a.ay] = sh(a.ax, a.ay);
    else if (a.type === 'pen') a.pts = a.pts.map(q => sh(q[0], q[1]));
    else if (a.rect) a.rect = normRect([...sh(a.rect[0], a.rect[1]), ...sh(a.rect[2], a.rect[3])]);
  });
  drawOverlay(p); return true;
}

/* ---------- 형광펜 ---------- */
const HL = (() => { try { return Object.assign({ mode: 'pen', color: '#ffe600', w: 11 }, JSON.parse(localStorage.getItem('pdft-hl') || '{}')); } catch { return { mode: 'pen', color: '#ffe600', w: 11 }; } })();
function saveHl() { try { localStorage.setItem('pdft-hl', JSON.stringify(HL)); } catch {} }
function smoothPath(pts) {
  const f = v => Math.round(v * 100) / 100;
  if (pts.length < 3) return `M${f(pts[0][0])} ${f(pts[0][1])}` + (pts[1] ? ` L${f(pts[1][0])} ${f(pts[1][1])}` : ` L${f(pts[0][0] + .01)} ${f(pts[0][1])}`);
  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`;
  for (let i = 1; i < pts.length - 1; i++) { const m = [(pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2]; d += ` Q${f(pts[i][0])} ${f(pts[i][1])} ${f(m[0])} ${f(m[1])}`; }
  const l = pts[pts.length - 1]; return d + ` L${f(l[0])} ${f(l[1])}`;
}
function penSvg(pts, w, color) {
  return `<svg width="100%" height="100%" style="overflow:visible"><path d="${smoothPath(pts)}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}
function simplifyPts(pts, eps) { // 너무 촘촘한 점 줄이기 (Ramer–Douglas–Peucker)
  if (pts.length < 3) return pts;
  const [a, b] = [pts[0], pts[pts.length - 1]]; let mx = 0, at = 0;
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  for (let i = 1; i < pts.length - 1; i++) { const d = Math.abs((b[0] - a[0]) * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * (b[1] - a[1])) / L; if (d > mx) { mx = d; at = i; } }
  return mx > eps ? [...simplifyPts(pts.slice(0, at + 1), eps).slice(0, -1), ...simplifyPts(pts.slice(at), eps)] : [a, b];
}
function syncHlUi() {
  for (const [id, v] of [['hlMode', HL.mode], ['hlWidth', String(HL.w)]]) { $(id).querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); moveInd($(id)); }
  $('hlColor').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.c === HL.color));
  $('hlOpts').classList.toggle('box', HL.mode === 'box');
  $('hlOpts').style.setProperty('--hc', HL.color);
}
$('hlMode').onclick = e => { const b = e.target.closest('button'); if (!b) return; HL.mode = b.dataset.v; saveHl(); syncHlUi(); };
$('hlWidth').onclick = e => { const b = e.target.closest('button'); if (!b) return; HL.w = +b.dataset.v; saveHl(); syncHlUi(); };
$('hlColor').onclick = e => {
  const b = e.target.closest('button'); if (!b) return; HL.color = b.dataset.c; saveHl(); syncHlUi();
  const [p, a] = S.selAnnot != null ? findAnnot(S.selAnnot) : []; // 고른 형광펜 색도 바꾸기
  if (a && (a.type === 'pen' || a.type === 'hl')) { change(() => { a.color = HL.color; }); drawOverlay(p); }
};
function div(cls, l, t, w, h) {
  const d = document.createElement('div'); d.className = cls;
  Object.assign(d.style, { left: l + 'px', top: t + 'px', width: w + 'px', height: h + 'px' });
  return d;
}
function addX(d) { const x = document.createElement('div'); x.className = 'xb'; x.title = '지우기 (Delete)'; x.textContent = '×'; d.appendChild(x); }
function selectAnnot(aid) {
  const prev = S.selAnnot; S.selAnnot = aid;
  if (S.selImg) { const pid = +S.selImg.split(':')[0]; S.selImg = null; const pp = pageOf(pid); if (pp) drawOverlay(pp); }
  if (aid != null) { const [, a] = findAnnot(aid); syncOpts(a); if (a && a.type === 'text') $('textOpts').classList.add('act'); }
  for (const id of [prev, aid]) { if (id == null) continue; const [p] = findAnnot(id); if (p) drawOverlay(p); }
}
function pageOf(id) { return S.pages.find(p => p.id === id); }

function bindOverlay(ov, pid) {
  ov.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    const p = pageOf(pid); if (!p) return;
    if (ov.querySelector('[contenteditable]')) return; // 편집 중
    const rect = ov.getBoundingClientRect();
    const x = ev.clientX - rect.left, y = ev.clientY - rect.top;
    const sc = scale(), vp = vpOf(p, sc);
    if (S.tool === 'snip') { ev.preventDefault(); snipDrag(ev, p, ov); return; }
    if (S.tool === 'put') { ev.preventDefault(); putAt(pointAt(ev.clientX, ev.clientY)); return; }
    let hit = ev.target.closest('.an[data-aid]');
    if (hit && S.tool === 'white' && !hit.matches('.erase, .box') && !ev.target.classList.contains('xb')) hit = null; // 지우개는 위에 있는 것도 지움
    const ih = !hit && ev.target.closest('.imghit');
    if (ih) { // 원래 문서의 그림: 고르기 → 끌면 옮기기, 모서리는 크기, ×는 지우기
      ev.preventDefault();
      const im = (S.imgs.get(lineKey(p)) || [])[+ih.dataset.ii]; if (!im) return;
      if (ev.target.classList.contains('xb')) { const a = imgAnnot(p, im); a.del = true; change(() => p.annots.push(a)); S.selImg = null; drawOverlay(p); return; }
      selectImg(p, +ih.dataset.ii);
      const corner = ev.target.dataset.c || null, sx0 = ev.clientX, sy0 = ev.clientY;
      const mv = e2 => {
        if (Math.hypot(e2.clientX - sx0, e2.clientY - sy0) < 3) return;
        removeEventListener('pointermove', mv); removeEventListener('pointerup', upd);
        const a = imgAnnot(p, im); S.undo.push(snapshot()); S.redo = []; p.annots.push(a);
        S.selImg = null; S.selAnnot = a.id; drawOverlay(p);
        startDrag(ev, p, a.id, corner, null, true);
      };
      const upd = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', upd); };
      addEventListener('pointermove', mv); addEventListener('pointerup', upd);
      return;
    }
    if (ev.target.classList.contains('xb')) { ev.preventDefault(); ev.stopPropagation(); deleteAnnot(); return; }
    if (hit) { // 이미 있는 상자: 어떤 도구든 끌면 이동, 모서리는 크기 조절, 글자는 클릭하면 편집
      const aid = +hit.dataset.aid, isTx = hit.classList.contains('tx');
      selectAnnot(aid); ev.preventDefault();
      startDrag(ev, p, aid, ev.target.dataset.c || null, moved => {
        if (!moved && isTx && (S.tool === 'edit' || S.tool === 'text')) editText(aid);
      });
      return;
    }
    if (ev.target.classList.contains('hint')) return;
    if (S.tool === 'text') {
      ev.preventDefault();
      const [ax, ay] = vp.convertToPdfPoint(x, y - +$('fSize').value * sc * BASE * 0.7);
      const a = { id: uid++, type: 'text', ax, ay, size: +$('fSize').value || 11, color: $('fColor').value, text: '', font: FONTS[$('fFont').value] ? $('fFont').value : 'sans', base: (FONTS[$('fFont').value] || FONTS.sans).base, rot: absRot(p), white: false };
      change(() => p.annots.push(a));
      editText(a.id, true);
    } else if (S.tool === 'hl' && HL.mode === 'pen') {
      ev.preventDefault();
      const live = document.createElement('div'); live.className = 'an pen drawing'; live.style.cssText = 'left:0;top:0;width:100%;height:100%';
      ov.appendChild(live);
      const pts = [[x, y]], w = HL.w * sc;
      const draw = sh => { live.innerHTML = penSvg(sh ? [pts[0], pts[pts.length - 1]] : pts, w, HL.color); };
      let straight = ev.shiftKey; draw(straight);
      const move = e2 => {
        const q = [e2.clientX - rect.left, e2.clientY - rect.top], last = pts[pts.length - 1];
        straight = e2.shiftKey;
        if (Math.hypot(q[0] - last[0], q[1] - last[1]) >= 1.5) pts.push(q);
        else if (straight) pts[pts.length - 1] = q;
        draw(straight);
      };
      const up = () => {
        removeEventListener('pointermove', move); removeEventListener('pointerup', up); live.remove();
        let use = straight ? [pts[0], pts[pts.length - 1]] : simplifyPts(pts, 1.2);
        const len = use.reduce((s, q, i) => i ? s + Math.hypot(q[0] - use[i - 1][0], q[1] - use[i - 1][1]) : 0, 0);
        if (len < 3) return;
        const a = { id: uid++, type: 'pen', pts: use.map(q => vp.convertToPdfPoint(q[0], q[1]).map(v => Math.round(v * 100) / 100)), w: HL.w, color: HL.color };
        change(() => p.annots.push(a));
      };
      addEventListener('pointermove', move); addEventListener('pointerup', up);
    } else if (S.tool === 'white' || S.tool === 'hl') {
      ev.preventDefault();
      const er = S.tool === 'white' && ER.mode !== 'box';
      const tmp = div('an ' + (er ? 'erase drawing' : S.tool === 'white' ? 'box' : 'hl'), x, y, 0, 0); if (!er) tmp.style.outline = '1px dashed #2563eb'; if (S.tool === 'hl') tmp.style.setProperty('--hc', HL.color); ov.appendChild(tmp);
      const move = e2 => {
        const x2 = e2.clientX - rect.left, y2 = e2.clientY - rect.top;
        Object.assign(tmp.style, { left: Math.min(x, x2) + 'px', top: Math.min(y, y2) + 'px', width: Math.abs(x2 - x) + 'px', height: Math.abs(y2 - y) + 'px' });
      };
      const up = e2 => {
        removeEventListener('pointermove', move); removeEventListener('pointerup', up); tmp.remove();
        const x2 = e2.clientX - rect.left, y2 = e2.clientY - rect.top;
        if (Math.abs(x2 - x) < 3 || Math.abs(y2 - y) < 3) return;
        const r = normRect([...vp.convertToPdfPoint(x, y), ...vp.convertToPdfPoint(x2, y2)]);
        if (er) { eraseArea(p, r); return; }
        const a = { id: uid++, type: S.tool === 'white' ? 'box' : 'hl', rect: r }; if (a.type === 'hl') a.color = HL.color;
        change(() => p.annots.push(a)); selectAnnot(a.id);
      };
      addEventListener('pointermove', move); addEventListener('pointerup', up);
    } else if (S.tool === 'select') {
      if (S.selImg) { S.selImg = null; drawOverlay(p); }
      if (S.selAnnot != null) selectAnnot(null);
    }
  });
  ov.addEventListener('dblclick', ev => {
    const hit = ev.target.closest('.an.tx[data-aid]'); if (hit) { ev.preventDefault(); editText(+hit.dataset.aid); }
  });
}
function startDrag(ev, p, aid, corner, done, noUndo) {
  const sc = scale(), vp = vpOf(p, sc);
  const a = p.annots.find(x => x.id === aid); if (!a) return;
  const sx = ev.clientX, sy = ev.clientY; const orig = clone(a);
  let moved = false, pushed = !!noUndo;
  document.body.classList.add('dragging');
  const move = e2 => {
    let dx = e2.clientX - sx, dy = e2.clientY - sy;
    if (!moved && Math.hypot(dx, dy) < 3) return;
    moved = true;
    if (!corner && e2.shiftKey) Math.abs(dx) > Math.abs(dy) ? dy = 0 : dx = 0; // Shift: 가로·세로로만
    if (!pushed) { S.undo.push(snapshot()); S.redo = []; pushed = true; }
    const shift = (px, py) => { const [vx, vy] = vp.convertToViewportPoint(px, py); return vp.convertToPdfPoint(vx + dx, vy + dy); };
    if (a.type === 'pen') {
      a.pts = orig.pts.map(q => shift(q[0], q[1]));
    } else if (a.type === 'text') {
      [a.ax, a.ay] = shift(orig.ax, orig.ay); // 지울 자리(cover)는 그대로 두고 새 글자만 이동
    } else if (corner) {
      const v = normRect(vp.convertToViewportRectangle(orig.rect));
      let [l, t, r, b] = v;
      if (corner.includes('l')) l = Math.min(r - 4, l + dx); else r = Math.max(l + 4, r + dx);
      if (corner.includes('t')) t = Math.min(b - 4, t + dy); else b = Math.max(t + 4, b + dy);
      if ((a.type === 'img' || a.type === 'stamp') && !e2.shiftKey) { // 그림은 비율 유지 (Shift: 자유롭게)
        const ow = v[2] - v[0], oh = v[3] - v[1], k = Math.max((r - l) / ow, (b - t) / oh);
        if (corner.includes('l')) l = r - ow * k; else r = l + ow * k;
        if (corner.includes('t')) t = b - oh * k; else b = t + oh * k;
      }
      a.rect = normRect([...vp.convertToPdfPoint(l, t), ...vp.convertToPdfPoint(r, b)]);
    } else { const r = orig.rect; a.rect = normRect([...shift(r[0], r[1]), ...shift(r[2], r[3])]); }
    drawOverlay(p);
  };
  const up = () => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', up); document.body.classList.remove('dragging');
    if (moved && corner && a.type === 'stamp') rememberStampSize(p, a);
    if (moved || noUndo) { S.dirty = true; setTitle(); updateButtons(); drawOverlay(p); }
    if (done) done(moved);
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
}
function editText(aid, isNew, fromLine) {
  const [p, a] = findAnnot(aid); if (!a) return;
  S.selAnnot = aid; drawOverlay(p);
  const d = els.get(p.id).ov.querySelector(`.an.tx[data-aid="${aid}"]`); if (!d) return;
  d.classList.remove('sel', 'ghost'); d.querySelectorAll('.xb').forEach(x => x.remove());
  if (a.cover) { const vp0 = vpOf(p, scale()); const r = normRect(vp0.convertToViewportRectangle(a.cover)); d.before(div('an cover', r[0], r[1], r[2] - r[0], r[3] - r[1])); }
  try { d.contentEditable = 'plaintext-only'; } catch { d.contentEditable = 'true'; }
  if (d.contentEditable !== 'plaintext-only') d.contentEditable = 'true';
  d.focus();
  const r = document.createRange(); r.selectNodeContents(d); const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  const before = a.text; let done = false;
  const finish = cancel => {
    if (done) return; done = true;
    const txt = d.innerText.replace(/\r/g, '').replace(/\n$/, '');
    d.removeAttribute('contenteditable');
    if (cancel) {
      if (isNew && !before) { p.annots = p.annots.filter(x => x.id !== aid); S.undo.pop(); }
      drawOverlay(p); updateButtons(); return;
    }
    if (fromLine && txt === a.orig) { // 안 바꿨으면 원래대로
      p.annots = p.annots.filter(x => x.id !== aid); S.undo.pop(); S.selAnnot = null;
      if (!S.undo.length) { S.dirty = false; setTitle(); }
      drawOverlay(p); updateButtons(); return;
    }
    if (a.lineKey && txt === a.orig && !movedOf(a)) { // 원래 글자로 되돌림
      S.undo.push(snapshot()); p.annots = p.annots.filter(x => x.id !== aid); S.selAnnot = null;
      S.dirty = true; setTitle(); drawOverlay(p); updateButtons(); return;
    }
    if (txt === before && !isNew && !fromLine) { drawOverlay(p); return; }
    if (fromLine) { a.text = txt; S.dirty = true; setTitle(); drawOverlay(p); updateButtons(); return; }
    if (!isNew) S.undo.push(snapshot());
    if (!txt && !a.white) { p.annots = p.annots.filter(x => x.id !== aid); S.selAnnot = null; }
    else a.text = txt;
    S.dirty = true; setTitle(); drawOverlay(p); updateButtons();
  };
  d.addEventListener('blur', () => finish(false), { once: true });
  d.addEventListener('keydown', ev => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); finish(true); }
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); d.blur(); }
  });
}
function deleteAnnot() {
  if (S.selImg) {
    const [pid, i] = S.selImg.split(':').map(Number), p = pageOf(pid), im = p && (S.imgs.get(lineKey(p)) || [])[i];
    S.selImg = null; if (!im) return false;
    const a = imgAnnot(p, im); a.del = true; change(() => p.annots.push(a)); drawOverlay(p); return true;
  }
  const aid = S.selAnnot; if (aid == null) return false;
  const [p, a0] = findAnnot(aid); if (!p) return false;
  if (a0.type === 'img') { change(() => { a0.del = true; }); S.selAnnot = null; drawOverlay(p); return true; }
  if (a0.type === 'text' && a0.lineKey) { // 고친 글자를 지우면 원래 글자로 돌아가지 않고 그 자리를 비움
    change(() => { p.annots = p.annots.filter(x => x.id !== aid); p.annots.push(a0.kind === 'pdf' ? { id: uid++, type: 'erase', rect: normRect(a0.cover), mode: 'text' } : { id: uid++, type: 'box', rect: normRect(a0.cover) }); });
    S.selAnnot = null; drawOverlay(p); toast('지웠어요. 원래 글자로 되돌리려면 Ctrl+Z', 2500); return true;
  }
  change(() => { p.annots = p.annots.filter(x => x.id !== aid); }); S.selAnnot = null; return true;
}

/* ---------- 글자 고치기: 기존 글자 찾기 / OCR ---------- */
function lineKey(p) { return p.src + ':' + p.idx; }
async function textLines(p, light) {
  const pr = proxy(p); const tc = await textOf(p);
  const fontNames = new Map();
  if (!light) try { await pr.getOperatorList(); for (const k of Object.keys(tc.styles)) { try { const fo = pr.commonObjs.get(k); fontNames.set(k, (fo && (fo.name || fo.loadedName)) || ''); } catch {} } } catch {}
  const items = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const [a, b, c, d, e, f] = it.transform;
    if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01 || a <= 0 || d <= 0) continue;
    const st = tc.styles[it.fontName] || {};
    items.push({ x: e, y: f, w: it.width, h: Math.abs(d), s: it.str, fname: fontNames.get(it.fontName), serif: st.fontFamily === 'serif' || isSerifName(fontNames.get(it.fontName)), mono: st.fontFamily === 'monospace' || /courier|mono|consol/i.test(fontNames.get(it.fontName) || '') });
  }
  items.sort((u, v) => (v.y - u.y) || (u.x - v.x));
  const lines = [];
  for (const it of items) {
    const L = lines.find(l => Math.abs(l.y - it.y) < it.h * 0.35 && it.x >= l.x1 - it.h * 0.3 && it.x - l.x1 < it.h * 1.0);
    if (L) { if (it.x - L.x1 > it.h * 0.18 && !/\s$/.test(L.text) && !/^\s/.test(it.s)) L.text += ' '; L.text += it.s; L.x1 = Math.max(L.x1, it.x + it.w); L.h = Math.max(L.h, it.h); L.chars.push(...charPos(it)); }
    else lines.push({ x0: it.x, x1: it.x + it.w, y: it.y, h: it.h, text: it.s, serif: it.serif, mono: it.mono, fname: it.fname, chars: charPos(it) });
  }
  const v0 = pr.getViewport({ scale: 1, rotation: 0 });
  const mk = (l, x0, x1, text) => {
    const [bx, by] = v0.convertToViewportPoint(x0, l.y);
    const [ax, ay] = v0.convertToPdfPoint(bx, by - BASE * l.h);
    return { kind: 'pdf', mono: l.mono, pdfFont: l.fname || '', text, font: l.serif ? 'serif' : 'sans', size: +l.h.toFixed(2), rot: 0, ax, ay, cover: [x0 - 0.5, l.y - l.h * 0.28, x1 + 0.5, l.y + l.h * 0.92] };
  };
  return lines.map(l => {
    const line = mk(l, l.x0, l.x1, l.text.trim());
    const words = []; let cur = null;
    for (const c of l.chars) {
      if (/\s/.test(c.ch)) { cur = null; continue; }
      if (cur && c.x0 - cur.x1 > l.h * 0.18) cur = null; // 글자 사이가 벌어져 있으면 다른 단어
      if (!cur) { cur = { x0: c.x0, x1: c.x1, t: '' }; words.push(cur); }
      cur.t += c.ch; cur.x1 = c.x1;
    }
    if (words.length > 1) line.words = words.map(w => mk(l, w.x0, w.x1, w.t));
    line.chars = l.chars; line.y = l.y; line.h = l.h;
    return line;
  });
}
// 한 덩어리 글자에서 글자별 위치 추정 (고정폭은 정확, 나머지는 글꼴 폭 비율로)
const mctx = document.createElement('canvas').getContext('2d');
function charPos(it) {
  mctx.font = `100px ${it.mono ? '"Courier New", monospace' : it.serif ? 'serif' : 'sans-serif'}`;
  const chs = [...it.s]; const ws = chs.map(c => it.mono ? 1 : Math.max(1, mctx.measureText(c).width));
  const tot = ws.reduce((a, b) => a + b, 0) || 1; let x = it.x;
  return chs.map((ch, i) => { const w = it.w * ws[i] / tot; const r = { ch, x0: x, x1: x + w }; x += w; return r; });
}
let ocrWorker = null;
function loadScript(src) { return new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = no; document.head.appendChild(s); }); }
async function getOcr() {
  if (ocrWorker) return ocrWorker;
  if (!window.Tesseract) await loadScript('./lib/tesseract.min.js');
  ocrWorker = await Tesseract.createWorker(['kor', 'eng'], 1, {
    workerPath: abs('./lib/worker.min.js'), corePath: abs('./lib/core'), langPath: abs('./lib/lang'),
    gzip: true, workerBlobURL: false,
    logger: m => { if (m.status === 'recognizing text') busy(ocrBusyId, `글자 인식 중… ${Math.round(m.progress * 100)}%`); },
  });
  await ocrWorker.setParameters({ preserve_interword_spaces: '1' });
  return ocrWorker;
}
let ocrBusyId = null;
function busy(pid, msg) {
  const e = els.get(pid); if (!e) return;
  let b = e.pg.querySelector('.pgbusy');
  if (!msg) { b?.remove(); return; }
  if (!b) { b = document.createElement('div'); b.className = 'pgbusy'; e.pg.appendChild(b); }
  b.textContent = msg;
}
async function ocrLines(p) {
  ocrBusyId = p.id; busy(p.id, '글자 인식 준비 중… (처음 한 번은 조금 걸려요)');
  try {
    const w = await getOcr();
    const rot = absRot(p), v1 = vpOf(p, 1, rot);
    const sc = Math.min(3, 3000 / Math.max(v1.width, v1.height));
    const vp = vpOf(p, sc, rot);
    const cv = document.createElement('canvas'); cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
    const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
    await proxy(p).render({ canvasContext: ctx, viewport: vp }).promise;
    busy(p.id, '글자 인식 중…');
    const { data } = await w.recognize(cv);
    const out = [];
    for (const l of data.lines || []) {
      const text = l.text.replace(/\s+$/, '').replace(/^\s+/, '');
      if (!text || l.confidence < 20) continue;
      const { x0, y0, x1, y1 } = l.bbox;
      const baseY = l.baseline && l.baseline.y0 > y0 ? (l.baseline.y0 + l.baseline.y1) / 2 : y1 - (y1 - y0) * 0.2;
      const sizePx = Math.max(4, (baseY - y0) / 0.8);
      const [ax, ay] = vp.convertToPdfPoint(x0, baseY - BASE * sizePx);
      const cover = normRect([...vp.convertToPdfPoint(x0 - 2, y0 - 2), ...vp.convertToPdfPoint(x1 + 2, y1 + 2)]);
      const line = { text: koFix(text), font: $('fFont').value, size: +(sizePx / sc).toFixed(2), rot, ax, ay, cover };
      const ws = (l.words || []).filter(w => w.text && w.text.trim());
      if (ws.length > 1) line.words = ws.map(w => {
        const b = w.bbox; const [wx, wy] = vp.convertToPdfPoint(b.x0, baseY - BASE * sizePx);
        return { text: koFix(w.text.trim()), font: line.font, size: line.size, rot, ax: wx, ay: wy, cover: normRect([...vp.convertToPdfPoint(b.x0 - 2, y0 - 2), ...vp.convertToPdfPoint(b.x1 + 2, y1 + 2)]) };
      });
      out.push(line);
    }
    return out;
  } finally { busy(p.id, null); }
}
function koFix(s) { // 한글 글자 사이에 잘못 들어간 공백 줄이기
  return s.replace(/([가-힣]) (?=[가-힣] )/g, (m, c) => c).replace(/ {2,}/g, ' ');
}
const lineJobs = new Map();
async function getLines(p, forceOcr) {
  const k = lineKey(p) + (forceOcr ? '#ocr' : '');
  if (S.lines.has(k)) return S.lines.get(k);
  if (lineJobs.has(k)) return lineJobs.get(k);
  const job = (async () => {
    let ls = forceOcr ? [] : await textLines(p);
    const chars = ls.reduce((n, l) => n + l.text.length, 0);
    if (forceOcr || chars < 8) ls = await ocrLines(p);
    ls.forEach((l, i) => { l.key = k + '/' + i; (l.words || []).forEach((w, j) => { w.key = l.key + 'w' + j; w.parent = l.key; }); });
    S.lines.set(k, ls); if (!forceOcr) S.lines.set(lineKey(p), ls);
    return ls;
  })();
  lineJobs.set(k, job);
  try { return await job; } finally { lineJobs.delete(k); }
}
function drawHints(p) {
  const e = els.get(p.id); if (!e) return;
  const ls = S.lines.get(lineKey(p) + '#ocr') || S.lines.get(lineKey(p));
  if (!ls) { if (isVisible(e.pg)) loadHints(p); return; }
  const usedR = p.annots.filter(a => a.type === 'text' && a.lineKey && a.cover).map(a => normRect(a.cover));
  const erR = p.annots.filter(a => a.type === 'erase').map(a => normRect(a.rect));
  const ov2 = (u, r) => Math.max(0, Math.min(u[2], r[2]) - Math.max(u[0], r[0])) * Math.max(0, Math.min(u[3], r[3]) - Math.max(u[1], r[1]));
  const erased = r => erR.some(u => ov2(u, r) > (r[2] - r[0]) * (r[3] - r[1]) * 0.5);
  const hit = r => erased(r) || usedR.some(u => Math.min(u[2], r[2]) - Math.max(u[0], r[0]) > 1 && Math.min(u[3], r[3]) - Math.max(u[1], r[1]) > 1);
  const vp = vpOf(p, scale());
  const wordMode = $('fUnit').value === 'word';
  for (const l of ls) {
    const split = l.words && (wordMode ? !S.joinLines.has(l.key) : S.splitLines.has(l.key));
    for (const w of split ? l.words : [l]) {
      if (hit(normRect(w.cover))) continue;
      const r = normRect(vp.convertToViewportRectangle(w.cover));
      const h = div('hint' + (split ? ' word' : ''), r[0], r[1], r[2] - r[0], r[3] - r[1]);
      h.title = w.text + '\n누르면 고치기 · 끌면 옮기기' + ' · 오른쪽 클릭: 더 많은 기능';
      h.addEventListener('pointerdown', ev => { if (ev.button !== 0) return; ev.preventDefault(); ev.stopPropagation(); dragLine(ev, p, w); });
      h.toggleSplit = l.words ? () => {
        const toWords = !split;
        if (wordMode) toWords ? S.joinLines.delete(l.key) : S.joinLines.add(l.key);
        else toWords ? S.splitLines.add(l.key) : S.splitLines.delete(l.key);
        drawOverlay(p);
      } : null; h.isSplit = !!split;
      e.ov.appendChild(h);
    }
  }
}
async function loadHints(p, force) {
  try { await getLines(p, force); } catch (err) { console.error(err); toast('글자를 인식하지 못했어요'); return; }
  const cur = pageOf(p.id); if (cur && S.tool === 'edit') drawOverlay(cur);
  const ee = cur && els.get(cur.id); if (ee) { ee.tlKey = ''; buildTextLayer(cur, ee, scale()); }
  S.findLines?.delete(p.src + ':' + p.idx);
}
const movedOf = a => (a.ax0 != null && (Math.abs(a.ax - a.ax0) > 0.05 || Math.abs(a.ay - a.ay0) > 0.05)) ? [a.ax - a.ax0, a.ay - a.ay0] : null;
function lineAnnot(p, l) {
  if (p.annots.some(x => x.lineKey === l.key || (x.lineKey && x.cover && Math.min(x.cover[2], l.cover[2]) - Math.max(x.cover[0], l.cover[0]) > 1 && Math.min(x.cover[3], l.cover[3]) - Math.max(x.cover[1], l.cover[1]) > 1))) return null;
  const a = { id: uid++, type: 'text', ax: l.ax, ay: l.ay, ax0: l.ax, ay0: l.ay, size: l.size, color: '#000000', text: l.text, orig: l.text, font: 'sans', base: BASE, kind: l.kind || 'ocr', rot: l.rot, white: true, cover: l.cover, lineKey: l.key };
  setFontOf(p, a, l.font || 'sans');
  return a;
}
function matchLocalFont(p, a, l) { // PC 글꼴은 뒤에서 찾아서, 찾으면 바로 바꿔 끼움 (입력은 막지 않음)
  (async () => {
    let k = l.pdfFont ? await resolveLocalFont(l.pdfFont) : null;
    if (!k && l.mono) k = await resolveLocalFont('CourierNew');
    if (!k || !p.annots.includes(a) || a.ownFont) return;
    setFontOf(p, a, k);
    const d = els.get(p.id)?.ov.querySelector(`.an.tx[data-aid="${a.id}"]`);
    if (d) {
      const [x, y] = vpOf(p, scale()).convertToViewportPoint(a.ax, a.ay);
      d.style.left = x + 'px'; d.style.top = y + 'px'; d.style.fontFamily = `"${FONTS[k].css}", NotoKR, sans-serif`;
      if (!d.isContentEditable) drawOverlay(p);
    }
    if (S.selAnnot === a.id) syncOpts(a);
  })();
}
// 점선 상자를 끌면 그 줄(단어)을 통째로 옮김
function dragLine(ev, p, l) {
  const sx = ev.clientX, sy = ev.clientY; let a = null, done = false;
  const move = e2 => {
    if (done) return;
    if (!a) {
      if (Math.hypot(e2.clientX - sx, e2.clientY - sy) < 4) return;
      a = lineAnnot(p, l); if (!a) { done = true; return; }
      change(() => p.annots.push(a)); S.selAnnot = a.id; matchLocalFont(p, a, l);
      document.body.classList.add('dragging');
    }
    let dx = e2.clientX - sx, dy = e2.clientY - sy;
    if (e2.shiftKey) Math.abs(dx) > Math.abs(dy) ? dy = 0 : dx = 0;
    const vp = vpOf(p, scale()), [vx, vy] = vp.convertToViewportPoint(a.ax0, a.ay0);
    [a.ax, a.ay] = vp.convertToPdfPoint(vx + dx, vy + dy);
    drawOverlay(p);
  };
  const up = () => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', up); document.body.classList.remove('dragging');
    if (done) return;
    if (!a) { useLine(p.id, l); return; }
    S.dirty = true; setTitle(); updateButtons(); drawOverlay(p);
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
}
function useLine(pid, l) {
  const p = pageOf(pid); if (!p) return;
  const a = lineAnnot(p, l); if (!a) return;
  change(() => p.annots.push(a));
  editText(a.id, false, true);
  matchLocalFont(p, a, l); return;
  // PC 글꼴은 뒤에서 찾아서, 찾으면 바로 바꿔 끼움 (입력은 막지 않음)
  (async () => {
    let k = l.pdfFont ? await resolveLocalFont(l.pdfFont) : null;
    if (!k && l.mono) k = await resolveLocalFont('CourierNew');
    if (!k || !p.annots.includes(a) || a.ownFont) return;
    setFontOf(p, a, k);
    const d = els.get(p.id)?.ov.querySelector(`.an.tx[data-aid="${a.id}"]`);
    if (d) {
      const [x, y] = vpOf(p, scale()).convertToViewportPoint(a.ax, a.ay);
      d.style.left = x + 'px'; d.style.top = y + 'px'; d.style.fontFamily = `"${FONTS[k].css}", NotoKR, sans-serif`;
      if (!d.isContentEditable) drawOverlay(p);
    }
    if (S.selAnnot === a.id) syncOpts(a);
  })();
}
const hintObs = new IntersectionObserver(ents => {
  if (S.tool !== 'edit') return;
  for (const en of ents) if (en.isIntersecting) { const p = pageOf(+en.target.dataset.id); if (p) drawOverlay(p); }
}, { root: $('view'), rootMargin: '200px 0px' });

// 세그먼트 선택 표시를 고른 버튼 뒤로 미끄러지듯 옮김
function moveInd(bar) {
  const ind = bar.querySelector('.ind'), on = bar.querySelector('button.on'); if (!ind) return; if (!on) { ind.style.width = '0'; return; }
  ind.style.width = on.offsetWidth + 'px'; ind.style.transform = `translateX(${on.offsetLeft}px)`;
  if (!ind.classList.contains('ready')) requestAnimationFrame(() => ind.classList.add('ready'));
}
addEventListener('resize', () => { moveInd($('tools')); moveInd($('viewSeg')); });
function setTool(t) {
  S.tool = t;
  if (S.selImg) S.selImg = null;
  if (S.selAnnot != null) { const [, a] = findAnnot(S.selAnnot); if (!a || a.type === 'erase' || (a.type === 'img' && t !== 'edit') || t !== 'select' && t !== 'edit') S.selAnnot = null; }
  document.querySelectorAll('#tools button').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  moveInd($('tools'));
  $('view').className = 'tool-' + t; $('snipTip').classList.toggle('act', t === 'snip' || t === 'put');
  $('bSnip').classList.toggle('on', t === 'snip'); $('bPut').classList.toggle('on', t === 'put'); if (t !== 'put') endPut();
  if (t === 'snip' || t === 'put') { const [a, b] = t === 'snip' ? ['영역 캡처', '복사할 부분을 네모로 끌어 주세요 · Esc로 취소'] : [PUT.name, PUT.kind === 'check' ? '누를 때마다 찍혀요 · 끝내려면 Esc' : '넣을 곳을 눌러 주세요 · Esc로 취소']; $('snipTip').firstElementChild.textContent = a; $('snipTip').lastElementChild.textContent = b; }
  $('textOpts').classList.toggle('act', t === 'text' || t === 'edit');
  $('hlOpts').classList.toggle('act', t === 'hl'); if (t === 'hl') requestAnimationFrame(syncHlUi);
  $('erOpts').classList.toggle('act', t === 'white'); if (t === 'white') requestAnimationFrame(syncErUi);
  for (const p of S.pages) { drawOverlay(p); const e = els.get(p.id); if (e) t === 'edit' ? hintObs.observe(e.pg) : hintObs.unobserve(e.pg); }
  if (t === 'edit') localFontList();
  if (t === 'edit') toast('점선 상자를 누르면 고치고, 끌면 옮겨요. 그림도 끌어서 옮기거나 크기를 바꿀 수 있어요.', 4000);
}
document.querySelectorAll('#tools button').forEach(b => b.onclick = () => setTool(b.dataset.tool));
/* ---------- 도장·서명 ---------- */
const STAMPS = new Map(); let stampList = []; // sid -> {sid,name,url,w,h,pw}
async function loadStamps() { try { stampList = (await idb('readonly', q => q.get('stamps'))) || []; for (const t of stampList) STAMPS.set(t.sid, t); } catch (e) { console.warn('도장 불러오기 실패', e); } }
function storeStamps() { return idb('readwrite', q => q.put(stampList, 'stamps')).catch(e => console.warn('도장 저장 실패', e)); }
function rememberStampSize(p, a) {
  const t = stampList.find(x => x.sid === a.sid); if (!t) return;
  const r = normRect(vpOf(p, 1, a.rot).convertToViewportRectangle(a.rect)); t.pw = Math.round((r[2] - r[0]) * 10) / 10; storeStamps();
}
function cleanStamp(cv, clear) { // 흰 바탕을 투명하게 + 둘레 여백 잘라내기
  const x = cv.getContext('2d', { willReadFrequently: true }), W = cv.width, H = cv.height, im = x.getImageData(0, 0, W, H), d = im.data;
  let al = 0; for (let i = 3; i < d.length; i += 4) if (d[i] < 250) al++;
  if (clear && al < W * H * .01) {
    const edge = []; for (let i = 0; i < W; i += 2) for (const y of [0, H - 1]) { const k = (y * W + i) * 4; edge.push(Math.min(d[k], d[k + 1], d[k + 2])); }
    for (let i = 0; i < H; i += 2) for (const c of [0, W - 1]) { const k = (i * W + c) * 4; edge.push(Math.min(d[k], d[k + 1], d[k + 2])); }
    edge.sort((a, b) => a - b); const bg = edge[edge.length >> 1]; // 종이 색 (사진이라 조금 어두워도 맞춤)
    if (bg > 110) { const hi = bg - 14, lo = bg - Math.min(90, bg * .45); for (let i = 0; i < d.length; i += 4) { const m = Math.min(d[i], d[i + 1], d[i + 2]); d[i + 3] = m >= hi ? 0 : m <= lo ? 255 : Math.round((hi - m) / (hi - lo) * 255); } }
  }
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let c = 0; c < W; c++) if (d[(y * W + c) * 4 + 3] > 24) { if (c < x0) x0 = c; if (c > x1) x1 = c; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null; x.putImageData(im, 0, 0);
  const o = document.createElement('canvas'); o.width = x1 - x0 + 3; o.height = y1 - y0 + 3; o.getContext('2d').drawImage(cv, 1 - x0, 1 - y0); return o;
}
function addStamp(cv, name, clear) {
  const o = cleanStamp(cv, clear); if (!o) { toast('빈 그림이에요'); return null; }
  const t = { sid: crypto.randomUUID ? crypto.randomUUID() : 's' + Date.now(), name, url: o.toDataURL('image/png'), w: o.width, h: o.height };
  STAMPS.set(t.sid, t); stampList.unshift(t); storeStamps(); renderStamps(); return t;
}
const stampW = t => t.pw || Math.min(120, 70 * t.w / t.h);
function putStamp(pt, sid) {
  const t = STAMPS.get(sid), p = pageOf(pt.pid); if (!t || !p) return;
  const vp = vpOf(p, 1), w = Math.min(vp.width * .8, stampW(t)), h = w * t.h / t.w;
  const [cx, cy] = vp.convertToViewportPoint(pt.x, pt.y), l = Math.max(0, Math.min(vp.width - w, cx - w / 2)), y = Math.max(0, Math.min(vp.height - h, cy - h / 2));
  const a = { id: uid++, type: 'stamp', sid, rot: absRot(p), rect: normRect([...vp.convertToPdfPoint(l, y), ...vp.convertToPdfPoint(l + w, y + h)]) };
  change(() => p.annots.push(a)); selectAnnot(a.id); lastPut = q => putStamp(q, sid);
}
let stampAt = null;
function openStamps(pt) { stampAt = pt || null; renderStamps(); $('stDraw').hidden = true; $('stampDlg').showModal(); }
function renderStamps() {
  const box = $('stList'); box.replaceChildren(...stampList.map(t => {
    const c = document.createElement('div'); c.className = 'stcell'; const b = document.createElement('button'), i = document.createElement('img'), n = document.createElement('span'), x = document.createElement('button');
    i.src = t.url; n.textContent = t.name; b.className = 'stpick'; b.title = stampAt ? '누르면 문서에 넣기' : t.name; b.append(i, n);
    b.onclick = () => { if (!stampAt) return; $('stampDlg').close(); putStamp(stampAt, t.sid); };
    x.className = 'stx'; x.textContent = '×'; x.title = '목록에서 빼기'; x.onclick = () => { stampList = stampList.filter(q => q !== t); storeStamps(); renderStamps(); };
    c.append(b, x); return c;
  }));
  $('stEmpty').hidden = stampList.length > 0;
}
$('stClose').onclick = () => $('stampDlg').close();
$('stAdd').onclick = () => $('fileStamp').click();
$('fileStamp').onchange = async e => {
  const fs = [...e.target.files]; e.target.value = ''; let last = null;
  for (const f of fs) try {
    const bm = await createImageBitmap(f), k = Math.min(1, 1200 / Math.max(bm.width, bm.height)), cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(bm.width * k)); cv.height = Math.max(1, Math.round(bm.height * k)); cv.getContext('2d').drawImage(bm, 0, 0, cv.width, cv.height);
    last = addStamp(cv, f.name.replace(/\.[^.]+$/, ''), $('stClear').checked) || last;
  } catch { ask(`'${f.name}'은(는) 읽을 수 없는 그림이에요.`, [['확인', null]]); }
  if (last && stampAt && fs.length === 1) { $('stampDlg').close(); putStamp(stampAt, last.sid); }
};
(() => { // 마우스로 서명 그리기
  const cv = $('stCanvas'), x = cv.getContext('2d', { willReadFrequently: true }); let any = false;
  const wipe = () => { x.clearRect(0, 0, cv.width, cv.height); any = false; };
  $('stPen').onclick = () => { $('stDraw').hidden = !$('stDraw').hidden; wipe(); }; $('stWipe').onclick = wipe;
  cv.onpointerdown = e => {
    e.preventDefault(); cv.setPointerCapture(e.pointerId); const r = cv.getBoundingClientRect(), k = cv.width / r.width, at = q => [(q.clientX - r.left) * k, (q.clientY - r.top) * k];
    let a = at(e), m = a; any = true; Object.assign(x, { lineCap: 'round', lineJoin: 'round', lineWidth: 6, strokeStyle: '#111827' }); x.beginPath(); x.moveTo(...a); x.lineTo(a[0] + .1, a[1]); x.stroke();
    cv.onpointermove = q => { for (const c of q.getCoalescedEvents?.() || [q]) { const b = at(c), n = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; x.beginPath(); x.moveTo(...m); x.quadraticCurveTo(...a, ...n); x.stroke(); a = b; m = n; } };
    cv.onpointerup = cv.onpointercancel = () => { cv.onpointermove = null; };
  };
  $('stSaveDraw').onclick = () => {
    if (!any) { toast('먼저 서명을 그려 주세요'); return; }
    const t = addStamp(cv, '서명', false); $('stDraw').hidden = true; if (t && stampAt) { $('stampDlg').close(); putStamp(stampAt, t.sid); }
  };
})();

/* 위쪽 '도장' 버튼: 고른 것을 마우스에 달고 다니다가 누른 곳에 찍기 */
let PUT = null, putGhost = null;
function startPut(q) { endPut(); PUT = q; if (!S.pages.length) { toast('먼저 문서를 열어 주세요'); return; } setTool('put'); }
function endPut() { PUT = null; putGhost?.remove(); putGhost = null; }
function putAt(pt) {
  const q = PUT; if (!q || !pt) return;
  if (q.kind !== 'check') setTool('select');
  if (q.kind === 'stamp') putStamp(pt, q.sid); else putMark(pt, q.kind, q.size);
}
addEventListener('pointermove', e => { // 찍힐 모양을 미리 보여 줌
  if (!PUT) return; const on = e.target.closest?.('.pg'); if (!putGhost) { putGhost = document.createElement(PUT.kind === 'stamp' ? 'img' : 'div'); putGhost.className = 'putghost'; if (PUT.kind === 'stamp') { putGhost.src = STAMPS.get(PUT.sid).url; } else putGhost.textContent = PUT.kind === 'check' ? '✓' : today(); document.body.append(putGhost); }
  const sc = scale(), g = putGhost.style; g.display = on ? '' : 'none';
  if (PUT.kind === 'stamp') g.width = stampW(STAMPS.get(PUT.sid)) * sc + 'px'; else { g.fontSize = PUT.size * sc + 'px'; g.color = $('fColor').value; }
  g.transform = `translate(${e.clientX}px,${e.clientY}px) translate(${PUT.kind === 'date' ? '0' : '-50%'},-50%)`;
});
function fillPut() {
  const m = $('putMenu'), size = +$('fSize').value || 11, parts = [], b2 = (html, f, cls) => { const b = document.createElement('button'); b.innerHTML = html; if (cls) b.className = cls; b.onclick = f; return b; };
  parts.push(b2(`<span class="mi">${svgI(CI.check)}체크</span><kbd>연속으로 찍기</kbd>`, () => startPut({ kind: 'check', name: '체크', size: Math.max(12, size * 1.2) })),
    b2(`<span class="mi">${svgI(CI.date)}오늘 날짜</span><kbd>${today()}</kbd>`, () => startPut({ kind: 'date', name: '오늘 날짜', size })), document.createElement('hr'));
  const h = document.createElement('div'); h.className = 'mhd'; h.textContent = '도장·서명'; parts.push(h);
  if (stampList.length) { const g = document.createElement('div'); g.className = 'stgrid'; for (const t of stampList.slice(0, 12)) { const b = b2('', () => startPut({ kind: 'stamp', sid: t.sid, name: t.name })), i = document.createElement('img'); i.src = t.url; b.title = t.name; b.append(i); g.append(b); } parts.push(g); }
  parts.push(b2(`<span class="mi">${stampList.length ? '등록·관리…' : '도장·서명 등록하기…'}</span>`, () => openStamps()));
  m.replaceChildren(...parts);
}

/* ---------- 영역 캡처 ---------- */
let snipBack = 'select';
function startSnip() { if (S.tool === 'snip') return; snipBack = S.tool; setTool('snip'); }
function endSnip() { if (S.tool === 'snip') setTool(snipBack === 'edit' ? 'select' : snipBack); }
async function regionBlob(p, rect) { // 화면이 아니라 문서를 200dpi로 새로 그려서 선명하게
  let doc = null, pr = proxy(p);
  try {
    if (p.annots.length) { doc = await pdfjsLib.getDocument({ data: await buildPdf([p]), ...PDFOPT }).promise; pr = await doc.getPage(1); }
    const v1 = pr.getViewport({ scale: 1, rotation: absRot(p) }), r = normRect(v1.convertToViewportRectangle(rect)), w = r[2] - r[0], h = r[3] - r[1];
    const k = Math.min(200 / 72, 5000 / Math.max(w, h)) * (Math.max(w, h) < 150 ? 1.6 : 1);
    const cv = document.createElement('canvas'); cv.width = Math.max(1, Math.round(w * k)); cv.height = Math.max(1, Math.round(h * k));
    await pr.render({ canvasContext: cv.getContext('2d'), viewport: pr.getViewport({ scale: k, rotation: absRot(p), offsetX: -r[0] * k, offsetY: -r[1] * k }) }).promise;
    return await new Promise((ok, no) => cv.toBlob(b => b ? ok(b) : no(new Error('그림을 만들지 못했어요')), 'image/png'));
  } finally { doc?.destroy(); }
}
async function copyRegion(p, rect, what) {
  try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': regionBlob(p, rect) })]); toast(`${what} 복사했어요. Ctrl+V로 붙여 넣으세요`); }
  catch (e) { console.error(e); toast('복사하지 못했어요. 앱 창을 한 번 누르고 다시 해 보세요', 4000); }
}
function snipDrag(ev, p, ov) {
  const o = ov.getBoundingClientRect(), x = ev.clientX - o.left, y = ev.clientY - o.top, b = div('snipbox', x, y, 0, 0); ov.appendChild(b);
  const at = e => [Math.max(0, Math.min(o.width, e.clientX - o.left)), Math.max(0, Math.min(o.height, e.clientY - o.top))];
  const move = e => { const [u, v] = at(e); Object.assign(b.style, { left: Math.min(x, u) + 'px', top: Math.min(y, v) + 'px', width: Math.abs(u - x) + 'px', height: Math.abs(v - y) + 'px' }); };
  const up = e => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); b.remove();
    const [u, v] = at(e); if (Math.abs(u - x) < 5 || Math.abs(v - y) < 5) return;
    const vp = vpOf(p, scale()); copyRegion(p, normRect([...vp.convertToPdfPoint(x, y), ...vp.convertToPdfPoint(u, v)]), '영역을'); endSnip();
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
}

/* ---------- 오른쪽 클릭 도구 모음 ---------- */
let lastPut = null; // Ctrl+클릭으로 같은 것 또 찍기
function pointAt(cx, cy) {
  for (const p of S.pages) { const e = els.get(p.id); if (!e) continue; const r = e.pg.getBoundingClientRect(); if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) { const [x, y] = vpOf(p, scale()).convertToPdfPoint(cx - r.left, cy - r.top); return { pid: p.id, x, y }; } }
  return null;
}
function putText(pt, text, size, center) {
  const p = pageOf(pt.pid); if (!p) return null; const sc = scale(), vp = vpOf(p, sc), [vx, vy] = vp.convertToViewportPoint(pt.x, pt.y);
  const [ax, ay] = vp.convertToPdfPoint(vx - (center ? size * sc * .42 : 0), vy - size * sc * (center ? .62 : BASE * .7));
  const a = { id: uid++, type: 'text', ax, ay, size, color: $('fColor').value, text, font: 'sans', base: FONTS.sans.base, rot: absRot(p), white: false };
  change(() => p.annots.push(a)); return a;
}
const today = () => { const d = new Date(), z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; };
function putMark(pt, kind, size) { const a = putText(pt, kind === 'check' ? '✓' : today(), size, kind === 'check'); if (a) { selectAnnot(a.id); $('textOpts').classList.toggle('act', S.tool === 'text' || S.tool === 'edit'); } lastPut = q => putMark(q, kind, size); }
const copyText = (t, m) => navigator.clipboard.writeText(t).then(() => toast(m || '복사했어요'), () => toast('복사하지 못했어요'));
const svgI = d => `<svg class="ic" viewBox="0 0 16 16" aria-hidden="true">${d}</svg>`;
const CI = {
  check: '<path d="M3 8.6l3.2 3.2L13 4.6"/>', date: '<rect x="2.5" y="3.5" width="11" height="10" rx="1.5"/><path d="M2.5 6.8h11M5.5 2v3M10.5 2v3"/>',
  stamp: '<path d="M6.3 8.8c.2-1.6-.9-2.4-.9-4a2.6 2.6 0 0 1 5.2 0c0 1.6-1.1 2.4-.9 4"/><path d="M3.5 11.3c0-1.5 1-2.5 2.5-2.5h4c1.500 0 2.500 1 2.500 2.500zM3.500 13.700h9"/>',
  snip: '<path d="M2.500 5.500v-2a1 1 0 0 1 1-1h2M10.500 2.500h2a1 1 0 0 1 1 1v2M13.500 10.500v2a1 1 0 0 1-1 1h-2M5.500 13.500h-2a1 1 0 0 1-1-1v-2"/><path d="M8 5.800v4.400M5.800 8h4.400"/>',
  one: '<path d="M9 2.500H4.500a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6z"/><path d="M8 6.500v4.200M6.200 9L8 10.800 9.800 9"/>',
  copy: '<rect x="5.500" y="5.500" width="8" height="8" rx="1.500"/><path d="M10.500 5.500V3.800a1.300 1.300 0 0 0-1.300-1.300H3.800a1.300 1.300 0 0 0-1.300 1.300v5.400a1.300 1.300 0 0 0 1.300 1.300h1.700"/>',
};
const iconOf = q => document.querySelector(q)?.querySelector('svg')?.outerHTML || '';
function selectionAt(cx, cy) { // 드래그한 글자 위를 눌렀는지
  const q = getSelection(); if (!q.rangeCount || q.isCollapsed || !q.anchorNode?.parentElement?.closest('.textLayer')) return null;
  const text = q.toString().trim(); if (!text) return null;
  const rs = [...q.getRangeAt(0).getClientRects()].filter(r => r.width > 1 && r.height > 2);
  if (!rs.some(r => cx >= r.left - 3 && cx <= r.right + 3 && cy >= r.top - 3 && cy <= r.bottom + 3)) return null;
  const by = new Map(); // 페이지별·줄별로 합침
  for (const p of S.pages) {
    const e = els.get(p.id); if (!e) continue; const o = e.pg.getBoundingClientRect(), mine = rs.filter(r => (r.top + r.bottom) / 2 > o.top && (r.top + r.bottom) / 2 < o.bottom && r.left >= o.left - 2 && r.right <= o.right + 40); if (!mine.length) continue;
    const ln = [];
    for (const r of mine) { const g = ln.find(l => Math.min(l[3], r.bottom) - Math.max(l[1], r.top) > Math.min(l[3] - l[1], r.height) * .6 && r.left - l[2] < r.height * 2.5 && l[0] - r.right < r.height * 2.5); if (g) { g[0] = Math.min(g[0], r.left); g[1] = Math.min(g[1], r.top); g[2] = Math.max(g[2], r.right); g[3] = Math.max(g[3], r.bottom); } else ln.push([r.left, r.top, r.right, r.bottom]); }
    const vp = vpOf(p, scale()); by.set(p.id, ln.map(l => normRect([...vp.convertToPdfPoint(l[0] - o.left, l[1] - o.top), ...vp.convertToPdfPoint(l[2] - o.left, l[3] - o.top)])));
  }
  return { text, by };
}
function annotAt(p, cx, cy) {
  const list = [...els.get(p.id).ov.querySelectorAll('.an[data-aid]')].reverse();
  for (const d of list) {
    const b = d.getBoundingClientRect(); if (cx < b.left - 2 || cx > b.right + 2 || cy < b.top - 2 || cy > b.bottom + 2) continue;
    const a = p.annots.find(x => x.id === +d.dataset.aid); if (!a || (a.type === 'text' && !a.text)) continue;
    if (a.type === 'pen') { const pa = d.querySelector('path'), o = d.querySelector('svg').getBoundingClientRect(); if (!pa.isPointInStroke(new DOMPoint(cx - o.left, cy - o.top))) continue; }
    return a;
  }
  return null;
}
const inR = (r, x, y, m = 1) => x >= r[0] - m && x <= r[2] + m && y >= r[1] - m && y <= r[3] + m;
async function lineAt(p, pt) { // 글자가 있는 PDF거나 이미 OCR한 페이지만 (여기서 OCR을 돌리지는 않음)
  let ls = S.lines.get(lineKey(p) + '#ocr') || S.lines.get(lineKey(p));
  if (!ls) { const tc = await textOf(p); if (tc.items.reduce((n, i) => n + (i.str || '').trim().length, 0) < 8) return null; ls = await getLines(p); }
  const l = (ls || []).find(q => inR(normRect(q.cover), pt.x, pt.y)); if (!l) return null;
  const busyAt = p.annots.some(a => (a.type === 'erase' || a.lineKey) && inR(normRect(a.rect || a.cover), pt.x, pt.y, 0)); if (busyAt) return null;
  return { l, w: l.words && l.words.length > 1 ? l.words.find(q => inR(normRect(q.cover), pt.x, pt.y, .5)) : null };
}
const short = (t, n = 14) => t.length > n ? t.slice(0, n) + '…' : t;
let ctxSeq = 0;
$('view').addEventListener('contextmenu', async e => {
  if (e.target.closest('[contenteditable], input')) return; e.preventDefault(); if (!S.pages.length) return;
  closeMenus(); const my = ++ctxSeq, cx = e.clientX, cy = e.clientY, pt = pointAt(cx, cy), p = pt && pageOf(pt.pid), hintEl = e.target.closest('.hint'), rows = [];
  const sel = selectionAt(cx, cy), an = !sel && p && annotAt(p, cx, cy);
  let ln = null, im = null;
  if (p && !sel && !an) {
    try { const w = new Promise(r => setTimeout(r, 700, null)); [ln, im] = await Promise.all([Promise.race([lineAt(p, pt), w]), Promise.race([pageImages(p).then(() => (S.imgs.get(lineKey(p)) || []).find(q => inR(q.orig, pt.x, pt.y) && !p.annots.some(a => a.type === 'img' && a.orig.every((v, i) => Math.abs(v - q.orig[i]) < .01)))), w])]); } catch {}
    if (my !== ctxSeq) return;
  }
  const scan = async q => !(await textOf(q)).items.some(i => i.str && i.str.trim());
  if (sel) {
    const ps = [...sel.by].map(([id, r]) => [pageOf(id), r]);
    rows.push({ t: '복사', key: 'Ctrl+C', i: svgI(CI.copy), f: () => copyText(sel.text) },
      { t: '형광펜 칠하기', i: iconOf('[data-tool=hl]'), f: () => { change(() => { for (const [q, rs] of ps) for (const r of rs) q.annots.push({ id: uid++, type: 'hl', rect: r, color: HL.color }); }); for (const [q] of ps) drawOverlay(q); getSelection().removeAllRanges(); } },
      { t: '지우기', i: iconOf('[data-tool=white]'), f: async () => { getSelection().removeAllRanges(); for (const [q, rs] of ps) eraseMany(q, rs, await scan(q) ? 'box' : 'text'); } },
      { t: `'${short(sel.text.replace(/\s+/g, ' '))}' 찾기`, i: iconOf('#bFind'), f: () => openFind(null, sel.text.replace(/\s+/g, ' ')) });
  } else if (an) {
    if (an.type === 'text') rows.push({ t: '고치기', i: iconOf('[data-tool=edit]'), f: () => editText(an.id) }, { t: '글자 복사', i: svgI(CI.copy), f: () => copyText(an.text) });
    if (an.type === 'img' || an.type === 'stamp') rows.push({ t: '그림 복사', i: svgI(CI.copy), f: () => copyRegion(p, an.rect, '그림을') });
    rows.push({ t: '지우기', key: 'Delete', i: iconOf('[data-tool=white]'), danger: true, f: () => { selectAnnot(an.id); deleteAnnot(); drawOverlay(p); } });
  } else {
    if (ln) {
      const { l, w } = ln;
      if (w) rows.push({ t: `'${short(w.text)}'만 고치기`, i: iconOf('[data-tool=edit]'), f: () => useLine(p.id, w) });
      rows.push({ t: '이 줄 고치기', i: iconOf('[data-tool=edit]'), f: () => useLine(p.id, l) });
      if (hintEl?.toggleSplit) rows.push({ t: hintEl.isSplit ? '줄로 합치기' : '단어별로 나누기', i: '', f: hintEl.toggleSplit });
      rows.push({ t: '이 줄 복사', i: svgI(CI.copy), f: () => copyText(l.text) },
        { t: '이 줄 형광펜', i: iconOf('[data-tool=hl]'), f: () => { change(() => p.annots.push({ id: uid++, type: 'hl', rect: normRect(l.cover), color: HL.color })); drawOverlay(p); } },
        { t: '이 줄 지우기', i: iconOf('[data-tool=white]'), f: () => eraseMany(p, [normRect(l.cover)], l.kind === 'pdf' ? 'text' : 'box') });
    } else if (im) rows.push({ t: '그림 복사', i: svgI(CI.copy), f: () => copyRegion(p, im.orig, '그림을') }, { t: '그림 옮기기·크기 바꾸기', i: iconOf('[data-tool=edit]'), f: () => { setTool('edit'); selectImg(p, S.imgs.get(lineKey(p)).indexOf(im)); } },
      { t: '그림 지우기', i: iconOf('[data-tool=white]'), danger: true, f: () => { const a = imgAnnot(p, im); a.del = true; change(() => p.annots.push(a)); drawOverlay(p); } });
  }
  const m = $('ctxMenu'), sizeHere = ln ? Math.round(ln.l.size * 2) / 2 : +$('fSize').value || 11;
  const act = f => ev => { ev.stopPropagation(); closeMenus(); f(); };
  const tiles = (list, cls) => { const d = document.createElement('div'); d.className = 'tiles ' + (cls || ''); for (const q of list) { const b = document.createElement('button'); b.title = q.tip || q.t; b.innerHTML = q.i; if (!cls) { const n = document.createElement('span'); n.textContent = q.t; b.append(n); } if (q.on) b.classList.add('on'); b.onclick = q.stay ? ev => { ev.stopPropagation(); q.f(); } : act(q.f); d.append(b); } return d; };
  const head = t => { const h = document.createElement('div'); h.className = 'mhd'; h.textContent = t; return h; }, hr = () => document.createElement('hr');
  const names = { select: '선택 (V)', hand: '손 (G)', text: '글자 넣기 (T)', edit: '편집 (E)', white: '지우기 (W)', hl: '형광펜 (H)' };
  const parts = [tiles(Object.keys(names).map(k => ({ t: names[k], i: iconOf(`[data-tool=${k}]`), on: S.tool === k, f: () => setTool(k) })), 'tools')];
  if (rows.length) {
    parts.push(hr()); for (const r of rows) { const b = document.createElement('button'), n = document.createElement('span'); if (r.danger) b.className = 'danger'; n.className = 'mi'; n.innerHTML = r.i || '<svg class="ic"></svg>'; n.append(r.t); b.append(n); if (r.key) { const k = document.createElement('kbd'); k.textContent = r.key; b.append(k); } b.onclick = act(r.f); parts.push(b); }
  }
  if (p) {
    const n = S.pages.indexOf(p), first = n === 0;
    const stamps = () => { // 등록해 둔 도장이 있으면 메뉴 안에서 바로 고르기
      if (!stampList.length) { closeMenus(); openStamps(pt); return; }
      const g = document.createElement('div'); g.className = 'stgrid'; for (const t of stampList.slice(0, 8)) { const b = document.createElement('button'), i = document.createElement('img'); i.src = t.url; b.title = t.name; b.append(i); b.onclick = act(() => putStamp(pt, t.sid)); g.append(b); }
      const more = document.createElement('button'); more.textContent = '등록·관리…'; more.onclick = act(() => openStamps(pt)); m.replaceChildren(head('도장·서명 고르기'), g, hr(), more); menuAt(m, cx, cy);
    };
    parts.push(hr(), head('여기에 넣기'), tiles([
      { t: '글자', i: iconOf('[data-tool=text]'), f: () => { const a = putText(pt, '', sizeHere); if (a) editText(a.id, true); } },
      { t: '체크', i: svgI(CI.check), tip: '✓ 찍기 (이어서 Ctrl+클릭하면 계속 찍혀요)', f: () => { putMark(pt, 'check', Math.max(12, sizeHere * 1.2)); hintRepeat(); } },
      { t: '날짜', i: svgI(CI.date), tip: '오늘 날짜 ' + today(), f: () => putMark(pt, 'date', sizeHere) },
      { t: '도장', i: svgI(CI.stamp), tip: '도장·서명', stay: true, f: stamps },
    ]), hr(), head(`이 페이지 (${n + 1}쪽)`), tiles([
      { t: '캡처', i: svgI(CI.snip), tip: '네모로 끌어서 그림으로 복사 (S)', f: startSnip },
      { t: first ? '나누기' : '여기부터', i: iconOf('#bSplit'), tip: first ? '페이지 나누기' : `${n + 1}쪽부터 새 파일로 나누기`, f: () => openSplit(null, first ? null : S.pages[n - 1].id) },
      { t: '저장', i: svgI(CI.one), tip: '이 페이지만 새 파일로 저장', f: () => saveAs([p], `${S.name}_${n + 1}`, false) },
      { t: '회전', i: iconOf('#bRotR'), tip: '오른쪽으로 회전', f: () => change(() => { p.rot = (p.rot + 90) % 360; }) },
      { t: '인쇄', i: iconOf('#bPrint'), tip: '이 페이지만 인쇄', f: () => print([p]) },
    ]));
  }
  m.replaceChildren(...parts); menuAt(m, cx, cy);
});
function hintRepeat() { if (!lsGet('rep', false)) { lsSet('rep', true); toast('Ctrl을 누른 채 다른 곳을 누르면 ✓가 계속 찍혀요', 4500); } }
$('ctxMenu').addEventListener('pointerdown', e => e.preventDefault()); // 드래그해 둔 글자 선택이 풀리지 않게
$('ctxMenu').addEventListener('contextmenu', e => e.preventDefault());
$('view').addEventListener('scroll', () => { if (!$('ctxMenu').hidden) closeMenus(); });
$('view').addEventListener('pointerdown', e => { // Ctrl+클릭: 방금 넣은 것(✓·날짜·도장) 또 찍기
  if (e.button !== 0 || !e.ctrlKey || !lastPut || S.tool === 'snip' || e.target.closest('[contenteditable]')) return;
  const q = pointAt(e.clientX, e.clientY); if (!q) return; e.preventDefault(); e.stopPropagation(); lastPut(q);
}, true);

/* ---------- 손바닥: 잡고 끌어서 화면 옮기기 ----------
   손 도구 / 어느 도구에서나 스페이스 누른 채 끌기 / 마우스 휠 버튼으로 끌기 */
(() => {
  const v = $('view'); let space = false, used = false, glide = 0;
  const stop = () => { cancelAnimationFrame(glide); glide = 0; };
  const grab = e => {
    stop(); used = true; let x = e.clientX, y = e.clientY, pts = [[x, y, performance.now()]];
    let sl = v.scrollLeft, st = v.scrollTop; const x0 = x, y0 = y;
    document.body.classList.add('grabbing');
    const move = q => {
      x = q.clientX; y = q.clientY; v.scrollLeft = sl + x0 - x; v.scrollTop = st + y0 - y;
      const now = performance.now(); pts.push([x, y, now]); while (pts.length > 2 && now - pts[0][2] > 90) pts.shift();
    };
    const up = () => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); removeEventListener('blur', up);
      document.body.classList.remove('grabbing');
      const a = pts[0], b = pts[pts.length - 1], dt = b[2] - a[2]; if (performance.now() - b[2] > 60 || dt < 8 || calm.matches) return;
      let vx = (a[0] - b[0]) / dt, vy = (a[1] - b[1]) / dt, t = performance.now(), px = v.scrollLeft, py = v.scrollTop; // 놓으면 살짝 미끄러지다 멈춤
      if (Math.hypot(vx, vy) < .25) return;
      const step = n => {
        const d = Math.min(40, n - t); t = n; px += vx * d; py += vy * d; v.scrollLeft = px; v.scrollTop = py;
        const k = Math.exp(-d / 210); vx *= k; vy *= k; glide = Math.hypot(vx, vy) > .03 ? requestAnimationFrame(step) : 0;
      };
      glide = requestAnimationFrame(step);
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up); addEventListener('blur', up);
  };
  v.addEventListener('pointerdown', e => {
    stop(); if (!S.pages.length) return;
    if (!(e.button === 1 || (e.button === 0 && (S.tool === 'hand' || space)))) return;
    const r = v.getBoundingClientRect(); if (e.clientX > r.left + v.clientWidth || e.clientY > r.top + v.clientHeight) return; // 스크롤 막대
    e.preventDefault(); e.stopPropagation(); if (document.activeElement !== document.body) document.activeElement?.blur(); grab(e);
  }, true);
  v.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); }, true); // 윈도우 자동 스크롤 막기
  v.addEventListener('wheel', stop, { passive: true });
  const typing = e => e.target.closest?.('input, select, textarea, [contenteditable], dialog, .menu') || e.target.matches?.('button:focus-visible');
  addEventListener('keydown', e => {
    if (e.code !== 'Space' || e.ctrlKey || e.altKey || typing(e) || !S.pages.length || document.querySelector('dialog[open]')) return;
    e.preventDefault(); if (!space) { space = true; used = false; document.body.classList.add('space'); }
  });
  addEventListener('keyup', e => {
    if (e.code !== 'Space' || !space) return; space = false; document.body.classList.remove('space');
    if (!used) v.scrollBy({ top: v.clientHeight * .88 * (e.shiftKey ? -1 : 1), behavior: 'smooth' }); // 끌지 않고 누르기만 하면 원래처럼 한 화면 넘김
  });
  addEventListener('click', e => { if (e.detail) e.target.closest?.('#top button, #side button, #tabs button, .subopts button')?.blur(); }); // 마우스로 누른 버튼에 초점이 남아 스페이스를 가로채지 않게
  addEventListener('blur', () => { space = false; document.body.classList.remove('space'); });
})();
$('fSize').addEventListener('change', () => {
  const [p, a] = S.selAnnot != null ? findAnnot(S.selAnnot) : []; if (a && a.type === 'text') change(() => { a.size = +$('fSize').value || a.size; });
});
$('fColor').addEventListener('change', () => {
  const [p, a] = S.selAnnot != null ? findAnnot(S.selAnnot) : []; if (a && a.type === 'text') change(() => { a.color = $('fColor').value; });
});
$('fFont').addEventListener('change', () => {
  const [p, a] = S.selAnnot != null ? findAnnot(S.selAnnot) : []; if (a && a.type === 'text') change(() => { setFontOf(p, a, $('fFont').value); a.ownFont = true; });
});
function syncOpts(a) { if (!a || a.type !== 'text') return; $('fSize').value = a.size; $('fColor').value = a.color || '#000000'; $('fFont').value = fontOf(a); }
$('fUnit').value = lsGet('unit', 'line');
$('fUnit').addEventListener('change', () => { lsSet('unit', $('fUnit').value); S.splitLines.clear(); S.joinLines.clear(); for (const p of S.pages) drawOverlay(p); });
$('bOcr').onclick = async () => {
  const p = pageOf(S.cur); if (!p) return;
  if (S.tool !== 'edit') setTool('edit');
  S.lines.delete(lineKey(p) + '#ocr');
  await loadHints(p, true);
};

/* ---------- PC 글꼴 찾기 (Local Font Access) ---------- */
const enc1 = s => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
const dec1 = u => { let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return s; };
let lfList = null;
async function localFontList() {
  if (lfList) return lfList;
  if (!window.queryLocalFonts) return (lfList = []);
  try { lfList = await queryLocalFonts(); } catch (e) { console.warn('PC 글꼴 사용 불가', e); lfList = []; }
  return lfList;
}
const KO_FONTS = { '맑은고딕': 'malgungothic', '바탕': 'batang', '바탕체': 'batangche', '굴림': 'gulim', '굴림체': 'gulimche', '돋움': 'dotum', '돋움체': 'dotumche', '궁서': 'gungsuh', '궁서체': 'gungsuhche', '나눔고딕': 'nanumgothic', '나눔명조': 'nanummyeongjo', '함초롬바탕': 'hcrbatang', '함초롬돋움': 'hcrdotum' };
function normName(s) {
  s = (s || '').replace(/^[A-Z]{6}\+/, '').replace(/-\d+$/, '');
  if (/[\x80-\xff]/.test(s)) { try { s = new TextDecoder('euc-kr').decode(enc1(s)); } catch {} }
  let n = s.toLowerCase().replace(/[\s\-_,]/g, '');
  n = KO_FONTS[n] || n;
  n = n.replace(/^courier(?!new)/, 'couriernew').replace(/^helvetica/, 'arial').replace(/^times(roman)?(?!newroman)/, 'timesnewroman');
  for (let k = 0; k < 3; k++) n = n.replace(/(mt|ps|regular|ttf|otf|normal)$/, '');
  return n;
}
function measureBase(css) {
  const c = document.createElement('canvas').getContext('2d'); c.font = `100px "${css}"`;
  const m = c.measureText('가Hg'); const a = m.fontBoundingBoxAscent, d = m.fontBoundingBoxDescent;
  return a ? (LH * 100 - (a + d)) / 200 + a / 100 : BASE;
}
async function registerLocal(key, f) {
  const bytes = new Uint8Array(await (await f.blob()).arrayBuffer());
  let index = 0, fk = null;
  try { fk = window.fontkit.create(bytes); if (fk.fonts) { index = Math.max(0, fk.fonts.findIndex(x => x.postscriptName === f.postscriptName)); fk = fk.fonts[index]; } } catch {}
  if (fk && fk['OS/2'] && (fk['OS/2'].fsType & 0x0002)) return false; // 포함 금지 글꼴
  const css = 'lf' + Object.keys(FONTS).length;
  let ok = false;
  for (const src of [bytes.buffer.slice(0), `local("${f.fullName}"), local("${f.postscriptName}")`]) {
    try { const ff = new FontFace(css, src); await ff.load(); document.fonts.add(ff); ok = true; break; } catch {}
  }
  if (!ok) return false;
  FONTS[key] = { css, base: measureBase(css), index, label: f.fullName, load: async () => bytes };
  addFontOption(key, f.fullName + ' (PC)');
  return true;
}
const lfCache = new Map();
async function resolveLocalFont(pdfName) {
  const want = normName(pdfName); if (!want) return null;
  if (lfCache.has(want)) return lfCache.get(want);
  const list = await localFontList(); let key = null;
  if (list.length) {
    const bold = /bold|black|heavy/.test(want);
    let f = list.find(x => normName(x.postscriptName) === want) || list.find(x => normName(x.fullName) === want);
    if (!f) {
      const base = want.replace(/(bold|italic|oblique|light|medium|semibold)+$/, '');
      f = list.find(x => normName(x.family) === base && (bold ? /bold/i.test(x.style) : /^(regular|normal|보통|standard|book)$/i.test(x.style)));
    }
    if (f) { key = 'local:' + f.postscriptName; if (!FONTS[key] && !(await registerLocal(key, f))) key = null; }
  }
  lfCache.set(want, key); return key;
}
function addFontOption(key, label) {
  if ([...$('fFont').options].some(o => o.value === key)) return;
  const o = document.createElement('option'); o.value = key; o.textContent = label; $('fFont').appendChild(o);
}
function fontOf(a) { return FONTS[a.font] ? a.font : 'sans'; }
function setFontOf(p, a, key) {
  if (!FONTS[key]) key = 'sans';
  const nb = FONTS[key].base, ob = a.base ?? BASE;
  if (Math.abs(nb - ob) > 1e-4) {
    const v = vpOf(p, 1, a.rot); const [vx, vy] = v.convertToViewportPoint(a.ax, a.ay);
    [a.ax, a.ay] = v.convertToPdfPoint(vx, vy + (ob - nb) * a.size);
  }
  a.font = key; a.base = nb;
}

/* ---------- 원래 글자 지우기: 페이지 그리기 명령에서 해당 글자만 빼기 ---------- */
function tokenize(s) {
  const toks = []; let i = 0; const n = s.length;
  const ws = c => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\0';
  const delim = c => '()<>[]{}/%'.includes(c);
  while (i < n) {
    const c = s[i];
    if (ws(c)) { i++; continue; }
    if (c === '%') { while (i < n && s[i] !== '\n' && s[i] !== '\r') i++; continue; }
    const st = i;
    if (c === '(') {
      let depth = 1, out = ''; i++;
      while (i < n && depth > 0) {
        const ch = s[i];
        if (ch === '\\') {
          const nx = s[i + 1]; i += 2;
          if (nx === 'n') out += '\n'; else if (nx === 'r') out += '\r'; else if (nx === 't') out += '\t';
          else if (nx === 'b') out += '\b'; else if (nx === 'f') out += '\f';
          else if (nx === '\r') { if (s[i] === '\n') i++; } else if (nx === '\n') { }
          else if (nx >= '0' && nx <= '7') { let o = nx; while (o.length < 3 && s[i] >= '0' && s[i] <= '7') { o += s[i]; i++; } out += String.fromCharCode(parseInt(o, 8) & 255); }
          else out += nx;
          continue;
        }
        if (ch === '(') depth++; else if (ch === ')') { depth--; if (!depth) { i++; break; } }
        out += ch; i++;
      }
      toks.push({ t: 'str', v: out, s: st, e: i }); continue;
    }
    if (c === '<' && s[i + 1] === '<') { toks.push({ t: '<<', s: st, e: i + 2 }); i += 2; continue; }
    if (c === '>' && s[i + 1] === '>') { toks.push({ t: '>>', s: st, e: i + 2 }); i += 2; continue; }
    if (c === '<') {
      i++; let h = ''; while (i < n && s[i] !== '>') { if (!ws(s[i])) h += s[i]; i++; } i++;
      if (h.length % 2) h += '0'; let out = ''; for (let k = 0; k < h.length; k += 2) out += String.fromCharCode(parseInt(h.substr(k, 2), 16));
      toks.push({ t: 'str', v: out, s: st, e: i }); continue;
    }
    if (c === '[' || c === ']') { toks.push({ t: c, s: st, e: i + 1 }); i++; continue; }
    if (c === '{' || c === '}' || c === ')' || c === '>') { i++; continue; }
    if (c === '/') { i++; while (i < n && !ws(s[i]) && !delim(s[i])) i++; toks.push({ t: 'name', v: s.slice(st + 1, i), s: st, e: i }); continue; }
    while (i < n && !ws(s[i]) && !delim(s[i])) i++;
    const w = s.slice(st, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) toks.push({ t: 'num', v: parseFloat(w), s: st, e: i });
    else {
      toks.push({ t: 'op', v: w, s: st, e: i });
      if (w === 'ID') { const re = /\sEI(?=\s|$)/g; re.lastIndex = i; const r = re.exec(s); i = r ? r.index + 3 : n; }
    }
    if (i === st) i++;
  }
  return toks;
}
const mmul = (m, k) => [m[0] * k[0] + m[1] * k[2], m[0] * k[1] + m[1] * k[3], m[2] * k[0] + m[3] * k[2], m[2] * k[1] + m[3] * k[3], m[4] * k[0] + m[5] * k[2] + k[4], m[4] * k[1] + m[5] * k[3] + k[5]];
const mpt = (m, x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
// 글꼴 폭 정보가 없는 기본 14 글꼴(Helvetica 등): pdf-lib에 들어 있는 폭 표를 씀
const stdCache = new Map();
function stdFontInfo(base) {
  let n = base.replace(/^\//, '').replace(/^[A-Z]{6}\+/, '');
  const bold = /bold|black|heavy/i.test(n), it = /italic|oblique/i.test(n);
  let fam = /courier|mono/i.test(n) ? 'Courier' : /times|serif|roman|georgia|garamond/i.test(n) ? 'Times' : /helvetica|arial|sans|verdana|tahoma|calibri/i.test(n) ? 'Helvetica' : null;
  if (!fam) return null;
  const name = fam === 'Times' ? (bold && it ? 'Times-BoldItalic' : bold ? 'Times-Bold' : it ? 'Times-Italic' : 'Times-Roman')
    : fam + (bold && it ? '-BoldOblique' : bold ? '-Bold' : it ? '-Oblique' : '');
  if (!stdCache.has(name)) {
    let e = null; try { e = PDFLib.StandardFontEmbedder.for(name); } catch {}
    const memo = new Map();
    stdCache.set(name, e && { two: false, w: c => { if (!memo.has(c)) { let w = 0; try { w = e.widthOfTextAtSize(String.fromCharCode(c), 1000); } catch {} memo.set(c, w); } return memo.get(c); } });
  }
  return stdCache.get(name);
}
function fontInfo(fd, ctx) {
  const { PDFName } = PDFLib; const N = k => PDFName.of(k);
  const get = (d, k) => { try { return d && d.lookup(N(k)); } catch { return undefined; } };
  const num = o => { o = o && ctx.lookup(o); return o && o.asNumber ? o.asNumber() : undefined; };
  const sub = String(get(fd, 'Subtype') || '');
  if (sub === '/Type0') {
    if (String(get(fd, 'Encoding') || '') !== '/Identity-H') return null;
    const df = get(fd, 'DescendantFonts'); const d = df && ctx.lookup(df.get(0)); if (!d) return null;
    const dw = num(get(d, 'DW')) ?? 1000; const W = get(d, 'W'); const map = new Map();
    if (W) {
      const arr = W.asArray().map(x => ctx.lookup(x));
      for (let i = 0; i < arr.length;) {
        const c1 = num(arr[i]), nx = arr[i + 1];
        if (nx && nx.asArray) { nx.asArray().forEach((w, k) => map.set(c1 + k, num(w))); i += 2; }
        else { const c2 = num(nx), w = num(arr[i + 2]); for (let c = c1; c <= c2 && c - c1 < 70000; c++) map.set(c, w); i += 3; }
      }
    }
    return { two: true, w: c => map.get(c) ?? dw };
  }
  if (sub === '/Type3') return null;
  const fc = num(get(fd, 'FirstChar')), W = get(fd, 'Widths');
  if (fc === undefined || !W) return stdFontInfo(String(get(fd, 'BaseFont') || ''));
  const arr = W.asArray().map(x => num(x) || 0);
  const mw = num(get(get(fd, 'FontDescriptor'), 'MissingWidth')) || 0;
  return { two: false, w: c => (c >= fc && c < fc + arr.length) ? arr[c - fc] : mw };
}
// 원래 폰트로 다시 쓰기: 유니코드 글자 → 폰트 코드 (ToUnicode 표를 거꾸로)
const revCache = new WeakMap();
function cmapRev(fontsDict, fname, fi, ctx) {
  const { PDFName, PDFDict, PDFRawStream, decodePDFRawStream } = PDFLib;
  let fd; try { fd = fontsDict.lookup(PDFName.of(fname), PDFDict); } catch { return null; }
  if (!fd) return null; if (revCache.has(fd)) return revCache.get(fd);
  const rv = new Map();
  const u16 = h => { let s = ''; for (let i = 0; i + 3 < h.length; i += 4) s += String.fromCharCode(parseInt(h.substr(i, 4), 16)); return s; };
  let tu = null; try { tu = fd.lookup(PDFName.of('ToUnicode')); } catch {}
  if (tu instanceof PDFRawStream) {
    const t = dec1(decodePDFRawStream(tu).decode());
    for (const sec of t.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
      for (const m of sec[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) { const ch = u16(m[2]); if (ch && !rv.has(ch)) rv.set(ch, parseInt(m[1], 16)); }
    for (const sec of t.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
      for (const m of sec[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g)) {
        const a = parseInt(m[1], 16), b = parseInt(m[2], 16); if (b - a > 5000) continue;
        if (m[3][0] === '<') { const d = u16(m[3].slice(1, -1)); if (!d) continue; const base = d.charCodeAt(d.length - 1);
          for (let c = a; c <= b; c++) { const ch = d.slice(0, -1) + String.fromCharCode(base + c - a); if (!rv.has(ch)) rv.set(ch, c); } }
        else { const list = [...m[3].matchAll(/<([0-9a-fA-F]+)>/g)]; list.forEach((x, k) => { const ch = u16(x[1]); if (ch && !rv.has(ch)) rv.set(ch, a + k); }); }
      }
  } else if (!fi.two) {
    const encn = String(fd.lookup(PDFName.of('Encoding')) || '');
    if (!encn || /WinAnsi|Standard|MacRoman/.test(encn)) for (let c = 32; c < 127; c++) rv.set(String.fromCharCode(c), c);
  }
  // 이 폰트에 실제로 그 글자 모양이 있는지: 폭이 0이면 없는 것으로 봄
  for (const [ch, code] of [...rv]) if (!(fi.w(code) > 0) && ch !== ' ') rv.delete(ch);
  const res = rv.size ? rv : null; revCache.set(fd, res); return res;
}
// covers: [{id, rect}] (PDF 좌표). 지운 폭을 id별로 돌려줌
function stripText(pg, covers, doc, imgs = []) {
  const { PDFName, PDFArray, PDFDict, PDFRawStream, decodePDFRawStream } = PDFLib;
  const ctx = doc.context;
  const cont = pg.node.Contents(); if (!cont) return null;
  const streams = cont instanceof PDFArray ? cont.asArray().map(r => ctx.lookup(r)) : [cont];
  let src = '';
  for (const st of streams) {
    let b;
    if (st instanceof PDFRawStream) b = decodePDFRawStream(st).decode();
    else if (st && st.getContents) b = st.getContents();
    else return null;
    src += dec1(b) + '\n';
  }
  let fontsDict = null, xoDict = null;
  try { const res = pg.node.Resources(); fontsDict = res && res.lookup(PDFName.of('Font'), PDFDict); xoDict = res && res.lookup(PDFName.of('XObject'), PDFDict); } catch {}
  const isImg = name => { try { const x = xoDict && xoDict.lookup(PDFName.of(name)); const st = x && x.dict; return !!st && String(st.get(PDFName.of('Subtype'))) === '/Image'; } catch { return false; } };
  const imgLeft = imgs.slice();
  const fcache = new Map();
  const finfo = name => { if (!fcache.has(name)) { let fi = null; try { const fd = fontsDict && fontsDict.lookup(PDFName.of(name), PDFDict); fi = fd ? fontInfo(fd, ctx) : null; } catch {} fcache.set(name, fi); } return fcache.get(name); };
  const toks = tokenize(src);
  let gs = { ctm: [1, 0, 0, 1, 0, 0], tc: 0, tw: 0, th: 1, tl: 0, fi: null, fs: 0, fname: '', fill: '' }; const stack = [];
  const matches = [];
  let tm = [1, 0, 0, 1, 0, 0], tlm = tm, lost = false;
  const reps = [], got = new Map();
  let ops = []; const arrStack = [];
  const td = (x, y) => { tlm = mmul([1, 0, 0, 1, x, y], tlm); tm = tlm; lost = false; };
  // 글자 하나하나의 위치를 계산해서, 고칠 상자 안에 들어오는 글자만 골라냄
  const show = (items, span, prefix) => {
    if (lost || !gs.fi || !gs.fs) { lost = lost || !gs.fi; return; }
    const k = gs.fs * gs.th, step = gs.fi.two ? 2 : 1;
    const M = mmul(tm, gs.ctm);
    let tx = 0; const gl = [];
    items.forEach((it, ii) => {
      if (it.t === 'num') { tx -= it.v / 1000 * gs.fs * gs.th; return; }
      if (it.t !== 'str') return;
      const st = it.v;
      for (let q = 0; q + step - 1 < st.length; q += step) {
        const c = step === 2 ? (st.charCodeAt(q) << 8) | st.charCodeAt(q + 1) : st.charCodeAt(q);
        const adv = (gs.fi.w(c) / 1000 * gs.fs + gs.tc + (step === 1 && c === 32 ? gs.tw : 0)) * gs.th;
        gl.push({ ii, bytes: st.substr(q, step), x0: tx, x1: tx + adv, adv }); tx += adv;
      }
    });
    const [ux0, uy0] = mpt(M, 0, 0), [ux1, uy1] = mpt(M, tx, 0);
    tm = mmul([1, 0, 0, 1, tx, 0], tm);
    if (Math.abs(uy1 - uy0) > 0.5 || ux1 <= ux0 || !k) return;
    const sx = (ux1 - ux0) / tx;
    const owner = gl.map(g => {
      if (!(g.adv > 0)) return null;
      const mid = ux0 + (g.x0 + g.x1) / 2 * sx;
      const ym = uy0 + 0.35 * gs.fs * Math.hypot(M[2], M[3]);
      return covers.find(c => (c.erase ? ym : uy0) >= c.rect[1] && (c.erase ? ym : uy0) <= c.rect[3] && mid >= c.rect[0] && mid <= c.rect[2]) || null;
    });
    if (!owner.some(Boolean)) return;
    const m = { span, prefix, items, gl, owner, k, fi: gs.fi, fname: gs.fname, fs: gs.fs, th: gs.th, tc: gs.tc, tw: gs.tw, M, fill: gs.fill };
    gl.forEach((g, i) => {
      const c = owner[i]; if (!c) return;
      const a = ux0 + g.x0 * sx, b = ux0 + g.x1 * sx;
      const r = got.get(c.id) || [Infinity, -Infinity]; got.set(c.id, [Math.min(r[0], a), Math.max(r[1], b)]);
    });
    matches.push(m);
  };
  for (const t of toks) {
    if (t.t === '[') { arrStack.push(ops); ops = []; ops.s = t.s; continue; }
    if (t.t === ']') { const a = { t: 'arr', v: ops, s: ops.s, e: t.e }; ops = arrStack.pop() || []; ops.push(a); continue; }
    if (t.t !== 'op') { ops.push(t); continue; }
    if (arrStack.length) { ops.push(t); continue; }
    const a = ops; ops = [];
    const n = i => a[a.length - i] && a[a.length - i].v;
    const span = [a.length ? a[0].s : t.s, t.e];
    switch (t.v) {
      case 'q': stack.push({ ...gs }); break;
      case 'Q': if (stack.length) gs = stack.pop(); break;
      case 'cm': if (a.length >= 6) gs.ctm = mmul(a.slice(-6).map(x => x.v), gs.ctm); break;
      case 'BT': tm = tlm = [1, 0, 0, 1, 0, 0]; lost = false; break;
      case 'Tf': gs.fi = finfo(n(2)); gs.fname = n(2); gs.fs = n(1) || 0; break;
      case 'Tc': gs.tc = n(1) || 0; break;
      case 'rg': case 'RG': if (t.v === 'rg') gs.fill = a.slice(-3).map(x => x.v).join(' ') + ' rg'; break;
      case 'g': gs.fill = n(1) + ' g'; break;
      case 'k': gs.fill = a.slice(-4).map(x => x.v).join(' ') + ' k'; break;
      case 'cs': case 'sc': case 'scn': gs.fill = ''; break;
      case 'Do': { // 옮기거나 지운 이미지
        const name = n(1); if (!imgLeft.length || !name || !isImg(name)) break;
        const C = gs.ctm, pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => mpt(C, x, y));
        const bb = [Math.min(...pts.map(q => q[0])), Math.min(...pts.map(q => q[1])), Math.max(...pts.map(q => q[0])), Math.max(...pts.map(q => q[1]))];
        const i = imgLeft.findIndex(im => im.orig.every((v, j) => Math.abs(v - bb[j]) < 1.5)); if (i < 0) break;
        const im = imgLeft.splice(i, 1)[0];
        if (im.del) { reps.push([span[0], span[1], '']); break; }
        const [o, r] = [im.orig, im.rect], sx = (r[2] - r[0]) / (o[2] - o[0] || 1), sy = (r[3] - r[1]) / (o[3] - o[1] || 1);
        const A = [sx, 0, 0, sy, r[0] - sx * o[0], r[1] - sy * o[1]];
        const det = C[0] * C[3] - C[1] * C[2]; if (Math.abs(det) < 1e-9) break;
        const Ci = [C[3] / det, -C[1] / det, -C[2] / det, C[0] / det, (C[2] * C[5] - C[3] * C[4]) / det, (C[1] * C[4] - C[0] * C[5]) / det];
        const Mx = mmul(mmul(C, A), Ci).map(v => +v.toFixed(5)); // cm 행렬: Mx × C = C × A
        reps.push([span[0], span[1], `q ${Mx.join(' ')} cm /${name} Do Q`]);
        break;
      }
      case 'Tw': gs.tw = n(1) || 0; break;
      case 'Tz': gs.th = (n(1) ?? 100) / 100; break;
      case 'TL': gs.tl = n(1) || 0; break;
      case 'Td': td(n(2) || 0, n(1) || 0); break;
      case 'TD': gs.tl = -(n(1) || 0); td(n(2) || 0, n(1) || 0); break;
      case 'Tm': if (a.length >= 6) { tm = tlm = a.slice(-6).map(x => x.v); lost = false; } break;
      case 'T*': td(0, -gs.tl); break;
      case 'Tj': if (a.length) show([a[a.length - 1]], span, ''); break;
      case 'TJ': { const ar = a[a.length - 1]; if (ar && ar.t === 'arr') show(ar.v, span, ''); break; }
      case "'": td(0, -gs.tl); if (a.length) show([a[a.length - 1]], span, 'T* '); break;
      case '"': gs.tw = n(3) || 0; gs.tc = n(2) || 0; td(0, -gs.tl); if (a.length) show([a[a.length - 1]], span, `${n(3)} Tw ${n(2)} Tc T* `); break;
    }
  }
  // 새 글자를 원래 폰트 코드로 바꿀 수 있으면 원래 폰트로, 아니면 그 자리를 비움
  const hex2 = b => { let h = ''; for (let i = 0; i < b.length; i++) h += b.charCodeAt(i).toString(16).padStart(2, '0'); return h; };
  const orig = new Set(), ins = new Map(), extra = [];
  for (const c of covers) {
    const m = matches.find(x => x.owner.includes(c)); if (!m) continue;
    if (!c.text || c.text.includes('\n') || !c.keepFont) continue;
    const rv = cmapRev(fontsDict, m.fname, m.fi, ctx); if (!rv) continue;
    let hex = '', w = 0, ok = true; const parts = [];
    for (const ch of c.text) {
      const code = rv.get(ch);
      if (code === undefined) {
        if (ch === ' ') { if (hex) { parts.push(`<${hex}>`); hex = ''; } parts.push('-250'); w += (0.25 * m.fs + m.tc) * m.th; continue; }
        ok = false; break;
      }
      hex += code.toString(16).padStart(m.fi.two ? 4 : 2, '0');
      w += (m.fi.w(code) / 1000 * m.fs + m.tc + (!m.fi.two && code === 32 ? m.tw : 0)) * m.th;
    }
    if (!ok) continue;
    if (hex) parts.push(`<${hex}>`);
    if (c.move) { // 옮긴 글자: 원래 자리는 비우고, 같은 폰트로 새 자리에 다시 씀
      const g0 = m.gl[m.owner.indexOf(c)], T = mmul([1, 0, 0, 1, g0.x0, 0], m.M);
      T[4] += c.move[0]; T[5] += c.move[1];
      extra.push(`q BT ${m.fill || '0 g'} /${m.fname} ${m.fs} Tf ${m.tc} Tc ${m.tw} Tw ${+(m.th * 100).toFixed(3)} Tz ${T.map(v => +v.toFixed(4)).join(' ')} Tm [${parts.join(' ')}] TJ ET Q`);
      orig.add(c.id); continue;
    }
    ins.set(c, { m, tokens: parts.join(' '), w }); orig.add(c.id);
  }
  const emitted = new Set();
  for (const m of matches) {
    const out = []; let seg = null, segW = 0, gi = 0;
    const flush = () => {
      if (!seg) return;
      const it = ins.get(seg);
      if (it && it.m === m && !emitted.has(seg)) { out.push(it.tokens, ((segW - it.w) / m.k * 1000).toFixed(3)); emitted.add(seg); }
      else out.push((-segW / m.k * 1000).toFixed(3));
      seg = null; segW = 0;
    };
    m.items.forEach((it, ii) => {
      if (it.t === 'num') { flush(); out.push(String(it.v)); return; }
      if (it.t !== 'str') return;
      let hex = '';
      for (; gi < m.gl.length && m.gl[gi].ii === ii; gi++) {
        const g = m.gl[gi], c = m.owner[gi];
        if (c) { if (hex) { out.push(`<${hex}>`); hex = ''; } if (seg && seg !== c) flush(); seg = c; segW += g.adv; }
        else { flush(); hex += hex2(g.bytes); }
      }
      if (hex) out.push(`<${hex}>`);
    });
    flush();
    reps.push([m.span[0], m.span[1], `${m.prefix}[${out.join(' ')}] TJ`]);
  }
  for (const [id, r] of [...got]) got.set(id, r[1] - r[0]);
  got.orig = orig; got.extra = extra;
  if (!reps.length) return got;
  reps.sort((x, y) => y[0] - x[0]);
  let out = src;
  for (const [s, e, r] of reps) out = out.slice(0, s) + r + out.slice(e);
  const ref = ctx.register(ctx.flateStream(enc1(out)));
  pg.node.set(PDFName.of('Contents'), ref);
  return got;
}

/* ---------- PDF 만들기 (저장·나누기·인쇄 공용) ---------- */
async function fontBytes(key = 'sans') {
  if (!S.fontBytes[key]) S.fontBytes[key] = await FONTS[key].load();
  return S.fontBytes[key];
}
let hbMod = null;
// 쓴 글자만 담은 작은 폰트 만들기 (pdf-lib 자체 subset은 한글이 깨져서 harfbuzz 사용)
async function subsetFont(text, key = 'sans') {
  if (!hbMod) hbMod = await WebAssembly.compile(await (await fetch('./lib/hb-subset.wasm')).arrayBuffer());
  const E = (await WebAssembly.instantiate(hbMod, {})).exports;
  const fb = await fontBytes(key);
  const ptr = E.malloc(fb.length); new Uint8Array(E.memory.buffer).set(fb, ptr);
  const blob = E.hb_blob_create(ptr, fb.length, 2, 0, 0); const face = E.hb_face_create(blob, FONTS[key].index || 0); E.hb_blob_destroy(blob);
  const input = E.hb_subset_input_create_or_fail();
  const us = E.hb_subset_input_unicode_set(input);
  for (const ch of new Set(text + ' ')) E.hb_set_add(us, ch.codePointAt(0));
  const drop = E.hb_subset_input_set(input, 3);
  for (const t of ['GSUB', 'GPOS', 'GDEF', 'BASE', 'JSTF', 'vhea', 'vmtx', 'VORG', 'DSIG'])
    E.hb_set_add(drop, [...t].reduce((a, c) => a * 256 + c.charCodeAt(0), 0) >>> 0);
  const sub = E.hb_subset_or_fail(face, input); E.hb_subset_input_destroy(input);
  if (!sub) throw new Error('폰트를 준비하지 못했어요');
  const rb = E.hb_face_reference_blob(sub);
  const off = E.hb_blob_get_data(rb, 0), len = E.hb_blob_get_length(rb);
  const out = new Uint8Array(E.memory.buffer).slice(off, off + len);
  E.hb_blob_destroy(rb); E.hb_face_destroy(sub); E.hb_face_destroy(face); E.free(ptr);
  return out;
}
function hexRgb(h) { const n = parseInt((h || '#000000').slice(1), 16); return PDFLib.rgb((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255); }
async function buildPdf(list) {
  const { PDFDocument, degrees, rgb } = PDFLib;
  const out = await PDFDocument.create();
  const bySrc = new Map();
  list.forEach((p, i) => { if (!bySrc.has(p.src)) bySrc.set(p.src, []); bySrc.get(p.src).push(i); });
  const copied = new Array(list.length);
  for (const [src, idxs] of bySrc) {
    const doc = await PDFDocument.load(S.sources[src].bytes, { ignoreEncryption: true, updateMetadata: false });
    const cps = await out.copyPages(doc, idxs.map(i => list[i].idx));
    idxs.forEach((i, k) => copied[i] = cps[k]);
  }
  const stamps = {};
  for (const sid of new Set(list.flatMap(p => p.annots.filter(a => a.type === 'stamp').map(a => a.sid)))) { const im = STAMPS.get(sid); if (im) stamps[sid] = await out.embedPng(im.url); }
  const fonts = {};
  for (const key of Object.keys(FONTS)) {
    const t = list.flatMap(p => p.annots.filter(a => a.type === 'text' && a.text && fontOf(a) === key).map(a => a.text)).join('');
    if (!t) continue;
    out.registerFontkit(window.fontkit);
    fonts[key] = await out.embedFont(await subsetFont(t.replace(/\n/g, ''), key), { subset: false });
  }
  list.forEach((p, i) => {
    const pg = copied[i]; out.addPage(pg); pg.setRotation(degrees(absRot(p)));
    if (!p.annots.length) return;
    const edits = p.annots.filter(a => a.type === 'text' && a.kind === 'pdf' && a.cover && (a.text !== a.orig || movedOf(a)));
    const imgs = p.annots.filter(a => a.type === 'img'), ers = p.annots.filter(a => a.type === 'erase');
    let removed = new Map();
    if (edits.length || imgs.length || ers.length) {
      const covers = edits.map(a => ({ id: a.id, rect: normRect(a.cover), text: a.text, move: movedOf(a), keepFont: (a.color || '#000000').toLowerCase() === '#000000' && !a.ownFont }));
      for (const a of ers) covers.push({ id: a.id, rect: normRect(a.rect), text: '', erase: true, keepFont: false });
      try { removed = stripText(pg, covers, out, imgs) || new Map(); } catch (e) { console.warn('원래 글자 지우기 실패, 덮기로 처리', e); }
    }
    pg.translateContent(0, 0); // 원래 내용을 q/Q로 감싸서 좌표가 틀어지지 않게
    const allEr = ers.filter(a => a.mode === 'all');
    if (allEr.length) { // '전부' 지우개: 원래 내용을 그 자리만 빼고 보이게 잘라냄 (선·그림·배경색까지)
      const { PDFName, PDFArray } = PDFLib, ctx = out.context;
      const big = '-20000 -20000 40000 40000 re ';
      const pre = 'q ' + allEr.map(a => { const [x0, y0, x1, y1] = normRect(a.rect); return big + `${x0} ${y0} ${x1 - x0} ${y1 - y0} re W* n`; }).join(' ') + '\n';
      const cur = pg.node.get(PDFName.of('Contents')), arr = PDFArray.withContext(ctx);
      arr.push(ctx.register(ctx.flateStream(enc1(pre))));
      const old = cur && ctx.lookup(cur); if (old instanceof PDFArray) old.asArray().forEach(x => arr.push(x)); else if (cur) arr.push(cur);
      arr.push(ctx.register(ctx.flateStream(enc1('\nQ'))));
      pg.node.set(PDFName.of('Contents'), arr);
    }
    if (removed.extra && removed.extra.length) pg.node.addContentStream(out.context.register(out.context.flateStream(enc1(removed.extra.join('\n')))));
    for (const a of p.annots) {
      if (a.type === 'box' || a.type === 'hl') {
        const [x0, y0, x1, y1] = a.rect;
        pg.drawRectangle({ x: x0, y: y0, width: x1 - x0, height: y1 - y0, color: a.type === 'box' ? rgb(1, 1, 1) : hexRgb(a.color || '#ffe600'), opacity: a.type === 'hl' ? 0.45 : 1, blendMode: a.type === 'hl' ? 'Multiply' : undefined });
      } else if (a.type === 'stamp') {
        if (!stamps[a.sid]) continue;
        const v1 = vpOf(p, 1, a.rot), r = normRect(v1.convertToViewportRectangle(a.rect));
        const [x, y] = v1.convertToPdfPoint(r[0], r[3]), q = v1.convertToPdfPoint(r[0] + 1, r[3]);
        pg.drawImage(stamps[a.sid], { x, y, width: r[2] - r[0], height: r[3] - r[1], rotate: degrees(Math.atan2(q[1] - y, q[0] - x) * 180 / Math.PI) });
      } else if (a.type === 'pen') {
        pg.drawSvgPath(smoothPath(a.pts.map(q => [q[0], -q[1]])), { x: 0, y: 0, borderColor: hexRgb(a.color), borderWidth: a.w, borderOpacity: 0.45, borderLineCap: PDFLib.LineCapStyle.Round, blendMode: 'Multiply' });
      } else if (a.type === 'text') {
        const font = fonts[fontOf(a)], fb = FONTS[fontOf(a)].base;
        const v1 = vpOf(p, 1, a.rot);
        const [vx, vy] = v1.convertToViewportPoint(a.ax, a.ay);
        const lines = (a.text || '').split('\n');
        const cv = a.cover ? normRect(a.cover) : null;
        const realEdit = cv && (removed.get(a.id) || 0) >= (cv[2] - cv[0]) * 0.85;
        if (realEdit && removed.orig && removed.orig.has(a.id)) continue; // 원래 폰트로 다시 씀
        if (a.white && !realEdit) {
          const rects = [];
          if (a.cover) rects.push(normRect(a.cover));
          if (a.text && font) {
            const w = Math.max(...lines.map(l => font.widthOfTextAtSize(l, a.size)));
            const h = lines.length * LH * a.size;
            rects.push(normRect([...v1.convertToPdfPoint(vx - 0.5, vy), ...v1.convertToPdfPoint(vx + w + 1, vy + h)]));
          }
          for (const r of rects) pg.drawRectangle({ x: r[0], y: r[1], width: r[2] - r[0], height: r[3] - r[1], color: rgb(1, 1, 1) });
        }
        if (!a.text || !font) continue;
        const p0 = v1.convertToPdfPoint(vx, vy), p1 = v1.convertToPdfPoint(vx + 1, vy);
        const ang = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) * 180 / Math.PI;
        lines.forEach((ln, k) => {
          if (!ln) return;
          const [x, y] = v1.convertToPdfPoint(vx, vy + fb * a.size + k * LH * a.size);
          pg.drawText(ln, { x, y, size: a.size, font, color: hexRgb(a.color), rotate: degrees(ang) });
        });
      }
    }
  });
  return out.save();
}

/* ---------- 저장 ---------- */
async function writeHandle(h, bytes) {
  if (h.queryPermission && (await h.queryPermission({ mode: 'readwrite' })) !== 'granted') {
    if ((await h.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('저장 권한이 없어요');
  }
  const w = await h.createWritable(); await w.write(bytes); await w.close();
}
function download(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
async function save() {
  if (!S.pages.length) return;
  if (!S.handle) return saveAs();
  if (!S.overwriteOk) {
    const r = await ask(`원본 파일(${S.name}.pdf)에 덮어쓸까요?`, [['취소', null], ['다른 이름으로', 'as'], ['덮어쓰기', true]]);
    if (r === 'as') return saveAs(); if (!r) return; S.overwriteOk = true;
  }
  try {
    status('저장 중…'); const bytes = await buildPdf(S.pages);
    await writeHandle(S.handle, bytes); S.dirty = false; setTitle(); toast('저장했어요');
  } catch (e) { console.error(e); ask('저장하지 못했어요.\n' + (e.message || e), [['확인', null]]); } finally { status(''); }
}
async function saveAs(list = S.pages, name = S.name, isMain = true) {
  try {
    status('PDF 만드는 중…'); const bytes = await buildPdf(list); status('');
    if (window.showSaveFilePicker) {
      let h;
      try { h = await showSaveFilePicker({ suggestedName: name + '.pdf', types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] }); }
      catch (e) { if (e.name === 'AbortError') return; throw e; }
      await writeHandle(h, bytes);
      if (isMain) { S.handle = h; S.name = h.name.replace(/\.pdf$/i, ''); S.dirty = false; S.overwriteOk = true; setTitle(); }
      toast(h.name + ' 저장했어요');
    } else { download(bytes, name + '.pdf'); if (isMain) { S.dirty = false; setTitle(); } }
  } catch (e) { console.error(e); ask('저장하지 못했어요.\n' + (e.message || e), [['확인', null]]); } finally { status(''); }
}
async function saveBytes(bytes, name) {
  if (window.showSaveFilePicker) {
    let h;
    try { h = await showSaveFilePicker({ suggestedName: name + '.pdf', types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] }); }
    catch (e) { if (e.name === 'AbortError') return null; throw e; }
    await writeHandle(h, bytes); toast(h.name + ' 저장했어요'); return h;
  }
  download(bytes, name + '.pdf'); return null;
}
async function extract() {
  const ts = S.pages.filter(p => S.sel.has(p.id));
  if (!ts.length) { ask('왼쪽 목록에서 뽑을 페이지를 먼저 선택하세요. (Ctrl·Shift로 여러 장 선택)', [['확인', null]]); return; }
  const nums = ts.map(p => S.pages.indexOf(p) + 1);
  saveAs(ts, `${S.name}_${nums.length > 1 ? nums[0] + '-' + nums[nums.length - 1] : nums[0]}`, false);
}

/* ---------- 인쇄 ---------- */
async function print(list) {
  if (!Array.isArray(list)) list = S.pages; if (!list.length) return;
  status('인쇄 준비 중…');
  try {
    const bytes = await buildPdf(list);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const fr = document.createElement('iframe');
    fr.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0';
    fr.src = url; document.body.appendChild(fr);
    await new Promise((ok, no) => { fr.onload = ok; setTimeout(() => no(new Error('timeout')), 15000); });
    await new Promise(r => setTimeout(r, 400));
    fr.contentWindow.focus(); fr.contentWindow.print();
    setTimeout(() => { fr.remove(); URL.revokeObjectURL(url); }, 60000);
  } catch (e) {
    console.warn('PDF 인쇄 실패, 이미지 인쇄로 전환', e);
    await printImages(list);
  } finally { status(''); }
}
async function printImages(list = S.pages) {
  const area = $('printArea'); area.innerHTML = '';
  for (const p of list) {
    const cv = await renderToCanvas(p, vpOf(p, 1).width * 2.5);
    const e = els.get(p.id);
    if (p.annots.length && e) { /* 화면 주석 반영은 PDF 인쇄에서만 */ }
    const img = new Image(); img.src = cv.toDataURL('image/jpeg', 0.92); area.appendChild(img);
  }
  await new Promise(r => setTimeout(r, 300)); window.print(); area.innerHTML = '';
}

/* ---------- 도구 메뉴 ---------- */
// 빈 곳을 누르면 고른 것 풀기
addEventListener('pointerdown', e => {
  if (S.selAnnot == null && !S.selImg) return;
  if (e.target.closest('.an, .imghit, .hd, .xb, .subopts, #top, #side, #tabs, #findbar, .menu, dialog, #status, [contenteditable]')) return;
  if (S.selImg) { const pid = +S.selImg.split(':')[0]; S.selImg = null; const pp = pageOf(pid); if (pp) drawOverlay(pp); }
  if (S.selAnnot != null) selectAnnot(null);
}, true);
function closeMenus() { $('toolsMenu').hidden = true; $('thMenu').hidden = true; $('tabMenu').hidden = true; $('grpMenu').hidden = true; $('ctxMenu').hidden = true; $('viewMenu').hidden = true; $('putMenu').hidden = true; $('bZoom').classList.remove('open'); $('bPut').classList.remove('open'); $('bTools').classList.remove('open'); }
$('bTools').onclick = e => { e.stopPropagation(); const open = $('toolsMenu').hidden; closeMenus(); $('toolsMenu').hidden = !open; $('bTools').classList.toggle('open', open); };
$('viewSeg').onclick = e => { const b = e.target.closest('button'); if (b) setView(+b.dataset.v); };
const dropMenu = (btn, menu, fill) => { $(btn).onclick = e => { e.stopPropagation(); const open = $(menu).hidden; closeMenus(); if (open) { fill?.(); $(menu).hidden = false; $(btn).classList.add('open'); } }; };
dropMenu('bZoom', 'viewMenu'); dropMenu('bPut', 'putMenu', fillPut);
$('viewMenu').onclick = e => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.z) rezoom(b.dataset.z / 100); else fitTo(b.dataset.f === 'page'); };
$('bSnip').onclick = () => { if (S.tool === 'snip') endSnip(); else if (S.pages.length) startSnip(); };
addEventListener('click', closeMenus);
addEventListener('keydown', e => { if (e.key === 'Escape') closeMenus(); });
$('bAdd2').onclick = () => $('fileAdd').click();
// 썸네일 오른쪽 클릭 메뉴
$('thumbs').addEventListener('contextmenu', e => {
  const th = e.target.closest('.th'); if (!th) return;
  e.preventDefault(); closeMenus();
  const id = +th.dataset.id;
  if (!S.sel.has(id)) { S.sel = new Set([id]); for (const [i, t] of thumbs) t.el.classList.toggle('sel', S.sel.has(i)); }
  const m = $('thMenu'); m.hidden = false;
  m.style.left = Math.min(e.clientX, innerWidth - m.offsetWidth - 8) + 'px';
  m.style.top = Math.min(e.clientY, innerHeight - m.offsetHeight - 8) + 'px';
});
$('thMenu').addEventListener('click', e => {
  const a = e.target.closest('button')?.dataset.a; if (!a) return;
  if (a === 'rl') rotate(-90); else if (a === 'rr') rotate(90); else if (a === 'del') delPages();
  else if (a === 'ext') extract(); else if (a === 'img') { openImgDlg(); $('imgSel').checked = true; }
});
$('mImg').onclick = () => { if (S.pages.length) openImgDlg(); };
$('mSnip').onclick = () => { if (S.pages.length) startSnip(); };
$('mStamp').onclick = () => openStamps();
$('mCmp').onclick = () => { if (S.pages.length) openCmpDlg(); };
$('mImgPdf').onclick = () => $('fileImgs').click();
$('fileImgs').onchange = async e => {
  const fs = [...e.target.files]; e.target.value = ''; if (!fs.length) return;
  if (fs.length === 1) openFile(fs[0]); else mgOpen(fs.sort((x, y) => byName(x.name, y.name)));
};

/* 페이지를 이미지로 저장 */
function openImgDlg() {
  const n = S.pages.filter(p => S.sel.has(p.id)).length;
  $('imgSel').disabled = !n; $('imgSelLb').textContent = n ? `선택한 ${n}페이지` : '선택한 페이지 (왼쪽 목록에서 선택)';
  if (!n) $('imgAll').checked = true;
  $('imgdlg').showModal();
}
$('imgCancel').onclick = () => $('imgdlg').close();
$('imgGo').onclick = async () => {
  const fmt = $('imgFmt').value, dpi = +$('imgDpi').value;
  const list = $('imgSel').checked ? S.pages.filter(p => S.sel.has(p.id)) : S.pages;
  $('imgdlg').close(); if (!list.length) return;
  const nums = list.map(p => S.pages.indexOf(p) + 1);
  try {
    status('이미지 만드는 중…');
    const doc = await pdfjsLib.getDocument({ data: await buildPdf(list), ...PDFOPT }).promise;
    const out = [];
    for (let i = 0; i < doc.numPages; i++) {
      status(`이미지 만드는 중… ${i + 1}/${doc.numPages}`);
      const pg = await doc.getPage(i + 1); const vp = pg.getViewport({ scale: dpi / 72 });
      const cv = document.createElement('canvas'); cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
      const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
      await pg.render({ canvasContext: cx, viewport: vp }).promise;
      const b = await new Promise(r => cv.toBlob(r, fmt === 'png' ? 'image/png' : 'image/jpeg', 0.9));
      out.push({ name: `${S.name}${list.length > 1 || S.pages.length > 1 ? '_' + nums[i] : ''}.${fmt}`, bytes: new Uint8Array(await b.arrayBuffer()) });
    }
    doc.destroy(); status('');
    if (out.length === 1 && window.showSaveFilePicker) {
      let h; try { h = await showSaveFilePicker({ suggestedName: out[0].name, types: [{ description: fmt.toUpperCase(), accept: { [fmt === 'png' ? 'image/png' : 'image/jpeg']: ['.' + fmt] } }] }); } catch (e) { if (e.name === 'AbortError') return; throw e; }
      await writeHandle(h, out[0].bytes); toast(h.name + ' 저장했어요'); return;
    }
    if (window.showDirectoryPicker) {
      let dir; try { dir = await showDirectoryPicker({ id: 'pdft-img', mode: 'readwrite' }); } catch (e) { if (e.name === 'AbortError') return; throw e; }
      for (const o of out) { const h = await dir.getFileHandle(o.name, { create: true }); const w = await h.createWritable(); await w.write(o.bytes); await w.close(); }
      toast(`${out.length}개 이미지를 '${dir.name}' 폴더에 저장했어요`, 4000);
    } else for (const o of out) { const url = URL.createObjectURL(new Blob([o.bytes])); const a = document.createElement('a'); a.href = url; a.download = o.name; a.click(); await new Promise(r => setTimeout(r, 300)); }
  } catch (e) { console.error(e); status(''); ask('이미지로 저장하지 못했어요.\n' + (e.message || e), [['확인', null]]); }
};

/* 용량 줄이기 */
const fmtSize = n => n > 1048576 ? (n / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(n / 1024)) + 'KB';
let cmpOut = null;
function openCmpDlg() { cmpOut = null; $('cmpResult').textContent = ''; $('cmpSave').hidden = true; $('cmpGo').disabled = false; $('cmpdlg').showModal(); }
$('cmpCancel').onclick = () => $('cmpdlg').close();
$('cmpGo').onclick = async () => {
  const lv = +document.querySelector('input[name=cmpLv]:checked').value;
  $('cmpGo').disabled = true; $('cmpResult').textContent = '줄이는 중…';
  try {
    const before = await buildPdf(S.pages);
    const after = lv === 3 ? await rasterPdf(before, 150, 0.6) : await compressImages(before, lv);
    cmpOut = after;
    const pct = Math.round((1 - after.length / before.length) * 100);
    $('cmpResult').textContent = after.length < before.length * 0.97
      ? `${fmtSize(before.length)} → ${fmtSize(after.length)} (${pct}% 줄었어요)`
      : `${fmtSize(before.length)} → ${fmtSize(after.length)}: 더 줄일 이미지가 거의 없어요.` + (lv < 3 ? ' "최대"를 써보세요.' : '');
    $('cmpSave').hidden = !(after.length < before.length * 0.97);
  } catch (e) { console.error(e); $('cmpResult').textContent = '줄이지 못했어요: ' + (e.message || e); }
  $('cmpGo').disabled = false;
};
$('cmpSave').onclick = async () => { if (!cmpOut) return; $('cmpdlg').close(); try { await saveBytes(cmpOut, S.name + '_압축'); } catch (e) { ask('저장하지 못했어요.\n' + (e.message || e), [['확인', null]]); } };
// 들어 있는 사진(JPEG)만 해상도·화질을 낮춤 — 글자는 그대로
async function compressImages(bytes, lv) {
  const { PDFDocument, PDFName, PDFRawStream, PDFNumber, PDFArray, PDFBool } = PDFLib;
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const maxPx = lv === 2 ? 1300 : 2000, q = lv === 2 ? 0.5 : 0.7;
  const N = k => PDFName.of(k);
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const d = obj.dict;
    if (String(d.get(N('Subtype'))) !== '/Image' || String(d.get(N('ImageMask'))) === 'true') continue;
    let f = d.get(N('Filter')); if (f instanceof PDFArray) f = f.size() === 1 ? f.get(0) : null;
    if (String(f) !== '/DCTDecode') continue;
    try {
      const raw = obj.contents;
      const bmp = await createImageBitmap(new Blob([raw], { type: 'image/jpeg' }), { imageOrientation: 'none' });
      const sc = Math.min(1, maxPx / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * sc)), h = Math.max(1, Math.round(bmp.height * sc));
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h; cv.getContext('2d').drawImage(bmp, 0, 0, w, h);
      const nb = new Uint8Array(await (await new Promise(r => cv.toBlob(r, 'image/jpeg', q))).arrayBuffer());
      if (nb.length >= raw.length * 0.9) continue;
      const nd = d.clone(doc.context);
      nd.set(N('Width'), PDFNumber.of(w)); nd.set(N('Height'), PDFNumber.of(h)); nd.set(N('BitsPerComponent'), PDFNumber.of(8));
      nd.set(N('ColorSpace'), N('DeviceRGB')); nd.set(N('Filter'), N('DCTDecode')); nd.delete(N('Decode')); nd.delete(N('DecodeParms'));
      doc.context.assign(ref, PDFRawStream.of(nd, nb));
    } catch (e) { console.warn('이미지 하나 건너뜀', e); }
  }
  return doc.save({ useObjectStreams: true });
}
// 페이지 전체를 그림으로 다시 만들기 — 가장 작지만 글자 선택·검색이 안 됨
async function rasterPdf(bytes, dpi, q) {
  const { PDFDocument } = PDFLib;
  const src = await pdfjsLib.getDocument({ data: bytes.slice(), ...PDFOPT }).promise; const out = await PDFDocument.create();
  for (let i = 1; i <= src.numPages; i++) {
    $('cmpResult').textContent = `줄이는 중… ${i}/${src.numPages}`;
    const pg = await src.getPage(i); const v1 = pg.getViewport({ scale: 1 }); const vp = pg.getViewport({ scale: dpi / 72 });
    const cv = document.createElement('canvas'); cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
    const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height);
    await pg.render({ canvasContext: cx, viewport: vp }).promise;
    const img = await out.embedJpg(new Uint8Array(await (await new Promise(r => cv.toBlob(r, 'image/jpeg', q))).arrayBuffer()));
    out.addPage([v1.width, v1.height]).drawImage(img, { x: 0, y: 0, width: v1.width, height: v1.height });
  }
  src.destroy();
  return out.save({ useObjectStreams: true });
}

/* ---------- 최근 파일 ---------- */
async function addRecent(h) {
  try {
    let list = (await idb('readonly', s => s.get('recent'))) || [];
    const keep = [];
    for (const r of list) { try { if (!(await r.h.isSameEntry(h))) keep.push(r); } catch {} }
    keep.unshift({ h, name: h.name, t: Date.now() });
    await idb('readwrite', s => s.put(keep.slice(0, 12), 'recent'));
    renderRecent();
  } catch (e) { console.warn('최근 파일 저장 실패', e); }
}
async function renderRecent() {
  const box = $('recent'); let list = [];
  try { list = (await idb('readonly', s => s.get('recent'))) || []; } catch {}
  box.innerHTML = ''; box.hidden = !list.length; if (!list.length) return;
  const hd = document.createElement('div'); hd.className = 'rc-hd'; hd.innerHTML = '<span>최근 파일</span>';
  const clr = document.createElement('button'); clr.textContent = '목록 지우기';
  clr.onclick = async () => { try { await idb('readwrite', s => s.delete('recent')); } catch {} renderRecent(); };
  hd.appendChild(clr); box.appendChild(hd);
  for (const r of list) {
    const b = document.createElement('button'); b.className = 'rc';
    const n = document.createElement('span'); n.className = 'rc-n'; n.textContent = r.name;
    const t = document.createElement('span'); t.className = 'rc-t'; t.textContent = new Date(r.t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    b.append(n, t);
    b.onclick = async () => {
      try {
        if ((await r.h.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await r.h.requestPermission({ mode: 'readwrite' })) !== 'granted') return;
        openFile(await r.h.getFile(), r.h);
      } catch (e) {
        toast('파일을 찾을 수 없어요. 옮겨졌거나 지워졌을 수 있어요');
        try { const l = ((await idb('readonly', s => s.get('recent'))) || []).filter(x => x !== r && x.t !== r.t); await idb('readwrite', s => s.put(l, 'recent')); } catch {}
        renderRecent();
      }
    };
    box.appendChild(b);
  }
}
renderRecent(); loadStamps();
setTimeout(checkRecovery, 600);

/* ---------- 페이지 나누기 ---------- */
const SP = { cuts: new Set(), ex: new Set(), names: new Map(), dir: null, thumbs: new Map(), prevKey: null };
const COLORS = ['#0f8a6a', '#5b4fc7', '#c0532a', '#b3346a', '#2563eb', '#8a6a0f', '#2f7d32', '#7a3fb0'];
const TINTS = ['#e3f5ee', '#ecebfd', '#fbece6', '#fbe9f0', '#e6eefc', '#f7f0dc', '#e6f3e4', '#f1e8fb'];
function lsGet(k, d) { try { const v = localStorage.getItem('pdft.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } }
function lsSet(k, v) { try { localStorage.setItem('pdft.' + k, JSON.stringify(v)); } catch {} }
function idb(mode, fn) {
  return new Promise((ok, no) => {
    const r = indexedDB.open('pdft', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => no(r.error);
    r.onsuccess = () => { const tx = r.result.transaction('kv', mode); const q = fn(tx.objectStore('kv')); tx.oncomplete = () => ok(q && q.result); tx.onerror = () => no(tx.error); };
  });
}
async function loadDir() { try { SP.dir = await idb('readonly', s => s.get('splitDir')) || null; } catch { SP.dir = null; } showDir(); }
function showDir() { $('spDir').textContent = SP.dir ? SP.dir.name : (window.showDirectoryPicker ? '지정 안 됨 (저장할 때 고르기)' : '다운로드 폴더'); }
async function pickDir() {
  if (!window.showDirectoryPicker) { toast('이 브라우저에서는 다운로드 폴더에 저장돼요'); return false; }
  try { SP.dir = await showDirectoryPicker({ id: 'pdft-split', mode: 'readwrite', startIn: SP.dir || 'documents' }); }
  catch (e) { if (e.name === 'AbortError') return false; throw e; }
  try { await idb('readwrite', s => s.put(SP.dir, 'splitDir')); } catch {}
  showDir(); return true;
}
function spGroups() {
  const gs = []; let g = [];
  S.pages.forEach((p, i) => { g.push(p); if (SP.cuts.has(p.id) || i === S.pages.length - 1) { gs.push(g); g = []; } });
  return gs.map(pages => ({ pages, keep: pages.filter(p => !SP.ex.has(p.id)), key: pages[0].id }));
}
function spDefault(i, n) { const base = $('spBase').value.trim() || S.name; return n > 1 ? base + $('spSep').value + (i + 1) : base; }
function openSplit(ev, cutAfter) {
  if (!S.pages.length) return;
  SP.cuts = new Set(SP.cuts && SP.forDoc === S.name ? SP.cuts : []); if (cutAfter != null) SP.cuts.add(cutAfter); SP.ex = new Set(); SP.names = new Map(); SP.forDoc = S.name;
  const ids = new Set(S.pages.map(p => p.id)); for (const c of [...SP.cuts]) if (!ids.has(c)) SP.cuts.delete(c);
  $('spBase').value = S.name; $('spSep').value = lsGet('sep', '_');
  renderPresets(); loadDir(); spRender(); $('split').showModal();
  $('spPrev').innerHTML = '<div class="ph">페이지에 마우스를 올려보세요</div>'; SP.prevKey = null;
}
function spRender() {
  const strip = $('spStrip'); strip.innerHTML = '';
  const gs = spGroups(); const gi = new Map(); gs.forEach((g, i) => g.pages.forEach(p => gi.set(p.id, i)));
  S.pages.forEach((p, i) => {
    const g = gi.get(p.id), col = COLORS[g % COLORS.length];
    const el = document.createElement('div'); el.className = 'sp-pg' + (SP.ex.has(p.id) ? ' ex' : '');
    el.style.borderColor = col; el.style.background = TINTS[g % TINTS.length];
    const lb = document.createElement('div'); lb.className = 'lb'; lb.style.color = col; lb.textContent = `${i + 1}p · 파일 ${g + 1}`;
    el.append(spThumb(p), lb);
    el.title = SP.ex.has(p.id) ? '저장에서 빠짐 — 눌러서 다시 넣기' : '눌러서 저장에서 빼기';
    el.onclick = () => { SP.ex.has(p.id) ? SP.ex.delete(p.id) : SP.ex.add(p.id); spRender(); };
    el.onmouseenter = () => spPreview(p);
    strip.appendChild(el);
    if (i < S.pages.length - 1) {
      const c = document.createElement('div'); c.className = 'sp-cut' + (SP.cuts.has(p.id) ? ' on' : '');
      c.innerHTML = '<span>✂</span>'; c.title = SP.cuts.has(p.id) ? '자르기 취소' : `${i + 1}p와 ${i + 2}p 사이 자르기`;
      c.onclick = () => { SP.cuts.has(p.id) ? SP.cuts.delete(p.id) : SP.cuts.add(p.id); spRender(); };
      strip.appendChild(c);
    }
  });
  const rows = $('spRows'); rows.innerHTML = '';
  gs.forEach((g, i) => {
    const col = COLORS[i % COLORS.length];
    const r = document.createElement('div'); r.className = 'sp-row'; r.style.borderLeftColor = col;
    const first = S.pages.indexOf(g.pages[0]) + 1, last = first + g.pages.length - 1;
    const rg = document.createElement('span'); rg.className = 'rg'; rg.style.color = col;
    rg.textContent = `파일 ${i + 1} · ${first === last ? first : first + '-' + last}p`;
    const inp = document.createElement('input'); inp.value = SP.names.get(g.key) ?? spDefault(i, gs.length);
    inp.dataset.key = g.key; inp.spellcheck = false;
    inp.oninput = () => { SP.names.set(g.key, inp.value); spCheck(); };
    inp.onfocus = () => { SP.focus = g.key; spPreview(g.pages[0]); };
    const ext = document.createElement('span'); ext.className = 'ext'; ext.textContent = '.pdf';
    r.append(rg, inp, ext);
    const exN = g.pages.length - g.keep.length;
    if (exN) { const x = document.createElement('span'); x.className = 'ex'; x.textContent = g.keep.length ? `${exN}장 뺌` : '저장 안 함'; r.appendChild(x); }
    for (const pr of presets()) {
      const b = document.createElement('button'); b.className = 'chip'; b.textContent = pr; b.title = `"${pr}" 붙이기`;
      b.onclick = () => { const base = $('spBase').value.trim() || S.name; inp.value = base + $('spSep').value + pr; SP.names.set(g.key, inp.value); spCheck(); };
      r.appendChild(b);
    }
    rows.appendChild(r);
  });
  spCheck();
}
function spCheck() {
  const gs = spGroups(); const inputs = [...$('spRows').querySelectorAll('input')];
  const seen = new Map(); let msg = '';
  const bad = /[\\/:*?"<>|]/;
  inputs.forEach((inp, i) => {
    const g = gs[i]; inp.classList.remove('bad'); if (!g || !g.keep.length) return;
    const v = inp.value.trim().toLowerCase();
    if (!v) { inp.classList.add('bad'); msg ||= '파일명이 빈 칸이 있어요'; }
    else if (bad.test(v)) { inp.classList.add('bad'); msg ||= '파일명에 \\ / : * ? " < > | 는 쓸 수 없어요'; }
    else if (seen.has(v)) { inp.classList.add('bad'); inputs[seen.get(v)].classList.add('bad'); msg ||= '같은 파일명이 있어요'; }
    else seen.set(v, i);
  });
  const n = gs.filter(g => g.keep.length).length;
  $('spWarn').textContent = msg; $('spGo').textContent = `${n}개 파일 저장`; $('spGo').disabled = !!msg || !n;
  return !msg && n > 0;
}
function spThumb(p) {
  const key = p.id + '|' + absRot(p);
  let c = SP.thumbs.get(key);
  const holder = document.createElement('canvas'); holder.width = 1; holder.height = 1;
  const show = src => { const cv = document.createElement('canvas'); cv.width = src.width; cv.height = src.height; cv.getContext('2d').drawImage(src, 0, 0); cv.style.width = Math.round(src.width / 2) + 'px'; holder.replaceWith(cv); };
  if (c) { if (c instanceof Promise) c.then(cv => holder.isConnected && show(cv)); else setTimeout(() => holder.isConnected && show(c)); }
  else {
    const pr = renderToCanvas(p, 180).then(cv => { SP.thumbs.set(key, cv); return cv; });
    SP.thumbs.set(key, pr); pr.then(cv => holder.isConnected && show(cv));
  }
  return holder;
}
async function spPreview(p) {
  const key = p.id + '|' + absRot(p); if (SP.prevKey === key) return; SP.prevKey = key;
  const box = $('spPrev'); const w = Math.min(1100, (box.clientWidth - 24) * Math.min(2, devicePixelRatio || 1));
  const cv = await renderToCanvas(p, w); if (SP.prevKey !== key) return;
  cv.style.width = Math.round(w / Math.min(2, devicePixelRatio || 1)) + 'px';
  box.innerHTML = ''; box.appendChild(cv);
}
function presets() { return lsGet('presets', ['POD', 'CHKL']); }
function renderPresets() {
  const box = $('spPresets'); box.innerHTML = '';
  for (const pr of presets()) {
    const b = document.createElement('button'); b.className = 'chip'; b.innerHTML = '<span></span><span class="x">×</span>';
    b.firstChild.textContent = pr; b.title = '버튼 지우기';
    b.onclick = async () => { if (await ask(`"${pr}" 버튼을 지울까요?`, [['취소', null], ['지우기', true]])) { lsSet('presets', presets().filter(x => x !== pr)); renderPresets(); spRender(); } };
    box.appendChild(b);
  }
}
$('spAddPreset').onclick = async () => {
  const v = await ask('추가할 이름 버튼 (예: CI, PL, AWB)', [['취소', null], ['추가', true]], '');
  const t = (v || '').trim(); if (!t) return;
  const list = presets(); if (!list.includes(t)) { list.push(t); lsSet('presets', list); }
  renderPresets(); spRender();
};
$('spBase').oninput = () => { SP.names.clear(); spRender(); };
$('spSep').oninput = () => { lsSet('sep', $('spSep').value); SP.names.clear(); spRender(); };
$('spAll').onclick = () => { SP.cuts = new Set(S.pages.slice(0, -1).map(p => p.id)); spRender(); };
$('spReset').onclick = () => { SP.cuts.clear(); SP.ex.clear(); SP.names.clear(); spRender(); };
$('spClose').onclick = () => $('split').close();
$('spDirBtn').onclick = () => pickDir();
$('spGo').onclick = async () => {
  if (!spCheck()) return;
  const gs = spGroups().filter(g => g.keep.length);
  const inputs = new Map([...$('spRows').querySelectorAll('input')].map(i => [+i.dataset.key, i.value.trim()]));
  const jobs = gs.map(g => ({ pages: g.keep, name: inputs.get(g.key).replace(/\.pdf$/i, '') + '.pdf' }));
  try {
    if (window.showDirectoryPicker) {
      if (!SP.dir && !(await pickDir())) return;
      let perm = await SP.dir.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') perm = await SP.dir.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') { if (!(await pickDir())) return; }
      const exist = [];
      for (const j of jobs) { try { await SP.dir.getFileHandle(j.name); exist.push(j.name); } catch {} }
      if (exist.length) {
        const r = await ask(`'${SP.dir.name}' 폴더에 같은 이름의 파일이 있어요:\n${exist.join('\n')}\n\n덮어쓸까요?`, [['취소', null], ['덮어쓰기', true]]);
        if (!r) return;
      }
      $('spGo').disabled = true;
      for (let i = 0; i < jobs.length; i++) {
        $('spGo').textContent = `저장 중… ${i + 1}/${jobs.length}`;
        const bytes = await buildPdf(jobs[i].pages);
        const h = await SP.dir.getFileHandle(jobs[i].name, { create: true });
        const w = await h.createWritable(); await w.write(bytes); await w.close();
      }
      toast(`${jobs.length}개 파일을 '${SP.dir.name}' 폴더에 저장했어요`, 4000);
    } else {
      for (const j of jobs) { download(await buildPdf(j.pages), j.name); await new Promise(r => setTimeout(r, 400)); }
      toast(`${jobs.length}개 파일을 다운로드했어요`, 4000);
    }
    $('split').close();
  } catch (e) { console.error(e); ask('저장하지 못했어요.\n' + (e.message || e), [['확인', null]]); }
  finally { spCheck(); $('spGo').disabled = false; spCheck(); }
};

/* ---------- 버튼·단축키·끌어다 놓기 ---------- */
$('bOpen').onclick = $('bOpen2').onclick = pickOpen;
$('fileIn').onchange = e => { const f = e.target.files[0]; if (f) openFile(f); e.target.value = ''; };
$('bAdd').onclick = () => $('fileAdd').click();
$('fileAdd').onchange = e => { const fs = [...e.target.files]; if (fs.length) appendFiles(fs, afterSel()); e.target.value = ''; };
function afterSel() { const ts = S.pages.filter(p => S.sel.has(p.id)); return ts.length ? S.pages.indexOf(ts[ts.length - 1]) + 1 : undefined; }
$('bSave').onclick = save; $('bSaveAs').onclick = () => saveAs();
$('bPrint').onclick = print; $('bUndo').onclick = undo; $('bRedo').onclick = redo;
$('bRotL').onclick = () => rotate(-90); $('bRotR').onclick = () => rotate(90);
$('bDel').onclick = delPages; $('bExtract').onclick = extract; $('bSplit').onclick = openSplit;
$('bZi').onclick = () => rezoom(S.zoom * 1.2); $('bZo').onclick = () => rezoom(S.zoom / 1.2); 
$('view').addEventListener('wheel', e => { if (e.ctrlKey) { e.preventDefault(); rezoom(S.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)); } }, { passive: false });

// 진단: Ctrl+Shift+D → 창 크기 정보
function diag() {
  const r = x => { const b = document.querySelector(x).getBoundingClientRect(); return Math.round(b.top) + '~' + Math.round(b.bottom); };
  return `창 ${outerWidth}x${outerHeight} / 화면 ${innerWidth}x${innerHeight} / html ${document.documentElement.clientHeight} / body ${r('body')} / 본문 ${r('#wrap')} / 배율 ${devicePixelRatio} / ${matchMedia('(display-mode: standalone)').matches ? '앱' : '브라우저'}`;
}
addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'd') { e.preventDefault(); const t = diag(); navigator.clipboard?.writeText(t).catch(() => {}); toast(t + '  (복사됨)', 12000); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !e.target.closest('dialog, [contenteditable]')) { e.preventDefault(); if (S.pages.length) openFind(); return; }
  if (e.key === 'F3' && S.find) { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); return; }
  if (e.target.closest('input, [contenteditable], dialog') || $('merge').open) return;
  // 한글 입력 상태에서도 단축키가 되게 글쇠 위치로 판단
  const k = /^Key[A-Z]$/.test(e.code || '') && !/^[a-z]$/i.test(e.key) ? e.code.slice(3).toLowerCase() : e.key.toLowerCase(), c = e.ctrlKey || e.metaKey;
  if (c && k === 'o') { e.preventDefault(); pickOpen(); }
  else if (c && k === 's') { e.preventDefault(); e.shiftKey ? saveAs() : save(); }
  else if (c && k === 'p') { e.preventDefault(); print(); }
  else if (c && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (c && k === 'y') { e.preventDefault(); redo(); }
  else if (c && k === 'd') { e.preventDefault(); openSplit(); }
  else if (c && (k === 'tab' || k === 'pagedown' || k === 'pageup') && DOCS.length > 1) {
    e.preventDefault(); const back = e.shiftKey || k === 'pageup'; const i = DOCS.indexOf(S);
    switchDoc(DOCS[(i + (back ? -1 : 1) + DOCS.length) % DOCS.length]);
  }
  else if (k === 'f2' && S.pages.length) { e.preventDefault(); startRename(S); }
  else if (c && !e.shiftKey && !e.altKey && ['1', '2', '3'].includes(k)) { e.preventDefault(); setView(+k); }
  else if (c && (k === '0' || k === '9')) { e.preventDefault(); fitTo(k === '9'); }
  else if (c && k === 'f4') { e.preventDefault(); closeDoc(S); }
  else if (c && k === 'a' && document.activeElement === document.body) { e.preventDefault(); S.sel = new Set(S.pages.map(p => p.id)); refresh(); }
  else if (k === 'delete' || k === 'backspace') { if (!deleteAnnot() && k === 'delete' && S.sel.size) delPages(); }
  else if (k.startsWith('arrow') && (S.selAnnot != null || S.selImg)) {
    e.preventDefault(); const st = e.shiftKey ? 10 : 1;
    nudge(k === 'arrowleft' ? -st : k === 'arrowright' ? st : 0, k === 'arrowup' ? -st : k === 'arrowdown' ? st : 0);
  }
  else if (k === 'escape' && S.selImg) { const pid = +S.selImg.split(':')[0]; S.selImg = null; const pp = pageOf(pid); if (pp) drawOverlay(pp); }
  else if (k === 'escape' && S.tool === 'put') setTool('select');
  else if (k === 'escape') { if (S.selAnnot != null) selectAnnot(null); else if (S.tool === 'snip') endSnip(); else if (S.tool !== 'select') setTool('select'); }
  else if (!c && !e.altKey) {
    const m = { v: 'select', t: 'text', e: 'edit', w: 'white', h: 'hl', g: 'hand' }[k]; if (m) setTool(m); if (k === 's' && S.pages.length) startSnip();
    if (k === 'pagedown' || k === 'pageup') return;
  }
});
addEventListener('beforeunload', e => { if (DOCS.some(d => d.dirty)) { e.preventDefault(); e.returnValue = ''; } });

let dragDepth = 0;
addEventListener('dragenter', e => { if (e.dataTransfer.types.includes('Files')) { dragDepth++; document.body.classList.add('dragover'); } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragover'); } });
addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
addEventListener('drop', async e => {
  if (!e.dataTransfer.types.includes('Files')) return;
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragover');
  // 끌어다 놓은 목록은 이 순간에만 읽을 수 있어서, 기다리기(await) 전에 먼저 다 꺼내 둠
  let all = [...e.dataTransfer.files];
  if (!all.length) all = [...e.dataTransfer.items].filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
  let files = all.filter(f => isPdf(f) || isImg(f));
  const hp = [...e.dataTransfer.items].filter(i => i.kind === 'file').map(i => i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null));
  if (!files.length) { toast(all.length ? 'PDF나 이미지 파일만 열 수 있어요' : '파일을 읽지 못했어요. 열기 버튼을 써 주세요'); console.warn('drop', e.dataTransfer.types, all.map(f => f.name)); return; }
  const hs = await Promise.all(hp);
  const handles = files.map(f => (isPdf(f) && hs.find(h => h && h.kind === 'file' && h.name === f.name)) || null);
  if (files.some(isImg)) { status('이미지를 PDF로 바꾸는 중…'); files = await Promise.all(files.map(asPdf)); status(''); }
  if (files.length > 1) { // 여러 개를 끌어다 놓으면 합치기 설정 화면
    if (S.pages.length) {
      const r = await ask(`${files.length}개 파일을 어떻게 할까요?`, [['취소', null], ['지금 문서 뒤에 붙이기', 'add'], ['새로 합치기', 'merge']]);
      if (r === 'add') appendFiles(files, afterSel()); else if (r === 'merge') mgOpen(files.sort((x, y) => byName(x.name, y.name)));
      return;
    }
    mgOpen(files.sort((x, y) => byName(x.name, y.name))); return;
  }
  if (!S.pages.length) { await openFile(files[0], handles[0]); return; }
  const r = await ask(`${files.length}개 파일을 어떻게 할까요?`, [['취소', null], ['새 탭으로 열기', 'open'], ['지금 문서 뒤에 붙이기', 'add']]);
  if (r === 'open') openFile(files[0], handles[0]);
  else if (r === 'add') appendFiles(files, afterSel());
});

/* ---------- 기본 앱으로 열렸을 때 ---------- */
/* ---------- 합치기 설정 화면 ---------- */
const MG = { items: [], late: null, mode: 'file', pages: [], seq: 0 };
const byName = (x, y) => x.localeCompare(y, 'ko', { numeric: true });
async function mgAdd(files, mark) {
  files = await Promise.all([...files].map(asPdf));
  for (const f of files) {
    if (MG.items.some(x => x.name === f.name && x.size === f.size && x.mtime === f.lastModified)) continue;
    let bytes = new Uint8Array(await f.arrayBuffer());
    try { bytes = await decryptIfNeeded(bytes, f.name); } catch (e) { continue; }
    const it = { id: ++MG.seq, name: f.name, size: f.size, mtime: f.lastModified, mark, bytes, pages: '…', thumb: null, doc: null };
    MG.items.push(it);
    pdfjsLib.getDocument({ data: it.bytes.slice(), ...PDFOPT }).promise.then(async doc => {
      it.pages = doc.numPages; const pg = await doc.getPage(1); const v1 = pg.getViewport({ scale: 1 });
      const vp = pg.getViewport({ scale: 96 / Math.max(v1.width, v1.height) });
      const cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height;
      await pg.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise; it.thumb = cv; it.doc = doc;
      if (!MG.items.includes(it)) { doc.destroy(); return; }
      if (MG.mode === 'page') mgSyncPages(); mgRender();
    }).catch(() => { it.pages = '열 수 없음'; it.bad = true; mgRender(); });
  }
  mgRender();
}
function mgOpen(files, opts = {}) {
  const d = $('merge'); MG.late = opts.late || null;
  if (!d.open) { mgFree(); MG.items = []; MG.pages = []; mgMode('file'); $('mgName').value = ''; d.showModal(); }
  $('mgOnlyNew').hidden = !MG.late;
  return mgAdd(files, opts.mark);
}
let mgDrag = null;
function mgFree() { for (const it of MG.items) if (it.doc) { it.doc.destroy(); it.doc = null; } }
const MG_COLORS = ['#2563eb', '#0f8a6a', '#c0532a', '#7c3aed', '#b3346a', '#8a6a0f', '#0e7490', '#4d7c0f'];
function mgMode(m) {
  MG.mode = m; $('mgModeFile').classList.toggle('on', m === 'file'); $('mgModePage').classList.toggle('on', m === 'page');
  $('mgList').hidden = m !== 'file'; $('mgPages').hidden = m !== 'page';
  $('mgHelp').textContent = m === 'file' ? '끌어서 파일 순서를 바꿀 수 있어요. 위에서부터 차례로 합쳐져요.' : '페이지를 끌어서 순서를 바꾸고, 누르면 빼거나 다시 넣어요. 테두리 색은 원래 파일이에요.';
  if (m === 'page') mgSyncPages();
  mgRender();
}
// 파일 목록과 페이지 목록 맞추기: 새로 생긴 파일의 페이지는 뒤에 붙이고, 빠진 파일의 페이지는 지움
function mgSyncPages() {
  const ids = new Set(MG.items.map(x => x.id));
  MG.pages = MG.pages.filter(p => ids.has(p.it.id));
  for (const it of MG.items) {
    if (typeof it.pages !== 'number' || MG.pages.some(p => p.it === it)) continue;
    for (let i = 0; i < it.pages; i++) MG.pages.push({ it, i, ex: false, thumb: null });
  }
}
let mgPDrag = null;
async function mgThumb(p, holder) {
  if (p.thumb) { holder.appendChild(p.thumb); return; }
  if (!p.it.doc) return;
  const pg = await p.it.doc.getPage(p.i + 1); const v1 = pg.getViewport({ scale: 1 });
  const vp = pg.getViewport({ scale: 160 / Math.max(v1.width, v1.height) });
  const cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height;
  await pg.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise; p.thumb = cv;
  if (holder.isConnected) holder.appendChild(cv);
}
function mgRenderPages() {
  const box = $('mgPages'); box.innerHTML = '';
  MG.pages.forEach((p, k) => {
    const fi = MG.items.indexOf(p.it), col = MG_COLORS[fi % MG_COLORS.length];
    const el = document.createElement('div'); el.className = 'mgp' + (p.ex ? ' ex' : ''); el.style.borderColor = col; el.draggable = true;
    el.title = `${p.it.name} ${p.i + 1}페이지` + (p.ex ? ' (빠짐 - 눌러서 다시 넣기)' : ' (눌러서 빼기)');
    const th = document.createElement('div'); th.className = 'mgp-th'; mgThumb(p, th);
    const lb = document.createElement('div'); lb.className = 'mgp-lb'; lb.style.color = col; lb.textContent = `${k + 1} · 파일${fi + 1}-${p.i + 1}p`;
    el.append(th, lb);
    el.onclick = () => { p.ex = !p.ex; mgRender(); };
    el.addEventListener('dragstart', e => { mgPDrag = k; e.dataTransfer.effectAllowed = 'move'; el.classList.add('dragging'); });
    el.addEventListener('dragend', () => el.classList.remove('dragging'));
    el.addEventListener('dragover', e => { if (mgPDrag == null) return; e.preventDefault(); el.classList.add('over'); });
    el.addEventListener('dragleave', () => el.classList.remove('over'));
    el.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); if (mgPDrag == null) return; const [m] = MG.pages.splice(mgPDrag, 1); MG.pages.splice(k, 0, m); mgPDrag = null; mgRender(); });
    box.appendChild(el);
  });
}
function mgRender() {
  const box = $('mgList'); box.innerHTML = '';
  const total = MG.items.reduce((n, x) => n + (typeof x.pages === 'number' ? x.pages : 0), 0);
  $('mgCount').textContent = `${MG.items.length}개 파일 · ${total}페이지`;
  if (!$('mgName').dataset.touched && MG.items[0]) $('mgName').value = MG.items[0].name.replace(/\.pdf$/i, '') + '_합침';
  MG.items.forEach((it, i) => {
    const r = document.createElement('div'); r.className = 'mg-row' + (it.bad ? ' bad' : ''); r.draggable = true;
    const n = document.createElement('span'); n.className = 'mg-n'; n.textContent = i + 1;
    const th = document.createElement('div'); th.className = 'mg-th'; if (it.thumb) th.appendChild(it.thumb);
    const info = document.createElement('div'); info.className = 'mg-info';
    const nm = document.createElement('div'); nm.className = 'mg-name'; nm.textContent = it.name;
    const sub = document.createElement('div'); sub.className = 'mg-sub';
    sub.textContent = `${it.pages}${typeof it.pages === 'number' ? '페이지' : ''} · ${new Date(it.mtime).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' })}`;
    if (it.mark) { const m = document.createElement('span'); m.className = 'mg-mark'; m.textContent = it.mark; sub.appendChild(m); }
    info.append(nm, sub);
    const up = document.createElement('button'); up.textContent = '↑'; up.title = '위로'; up.disabled = i === 0;
    up.onclick = () => { [MG.items[i - 1], MG.items[i]] = [MG.items[i], MG.items[i - 1]]; mgRender(); };
    const dn = document.createElement('button'); dn.textContent = '↓'; dn.title = '아래로'; dn.disabled = i === MG.items.length - 1;
    dn.onclick = () => { [MG.items[i + 1], MG.items[i]] = [MG.items[i], MG.items[i + 1]]; mgRender(); };
    const x = document.createElement('button'); x.textContent = '×'; x.title = '목록에서 빼기';
    x.onclick = () => { MG.items.splice(i, 1); mgRender(); };
    r.append(n, th, info, up, dn, x);
    r.addEventListener('dragstart', e => { mgDrag = i; e.dataTransfer.effectAllowed = 'move'; r.classList.add('dragging'); });
    r.addEventListener('dragend', () => r.classList.remove('dragging'));
    r.addEventListener('dragover', e => { if (mgDrag == null) return; e.preventDefault(); r.classList.add('over'); });
    r.addEventListener('dragleave', () => r.classList.remove('over'));
    r.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); if (mgDrag == null) return; const [m] = MG.items.splice(mgDrag, 1); MG.items.splice(i, 0, m); mgDrag = null; mgRender(); });
    box.appendChild(r);
  });
  if (MG.mode === 'page') {
    mgRenderPages();
    const n = MG.pages.filter(p => !p.ex).length;
    $('mgCount').textContent = `${MG.items.length}개 파일 · ${n}/${MG.pages.length}페이지 사용`;
    $('mgGo').disabled = n < 1; $('mgGo').textContent = `${n}페이지로 합치기`;
    return;
  }
  const ok = MG.items.filter(x => !x.bad).length;
  $('mgGo').disabled = ok < 1; $('mgGo').textContent = ok > 1 ? `${ok}개 합치기` : '열기';
}
$('mgName').addEventListener('input', () => { $('mgName').dataset.touched = '1'; });
const mgReorderPages = () => { MG.pages.sort((a, b) => MG.items.indexOf(a.it) - MG.items.indexOf(b.it) || a.i - b.i); };
$('mgModeFile').onclick = () => mgMode('file');
$('mgModePage').onclick = () => mgMode('page');
$('mgSortName').onclick = () => { MG.items.sort((a, b) => byName(a.name, b.name)); if (MG.mode === 'page') mgReorderPages(); mgRender(); };
$('mgSortDate').onclick = () => { MG.items.sort((a, b) => a.mtime - b.mtime); if (MG.mode === 'page') mgReorderPages(); mgRender(); };
$('mgRev').onclick = () => { if (MG.mode === 'page') MG.pages.reverse(); else MG.items.reverse(); mgRender(); };
$('mgAddBtn').onclick = () => $('mgFile').click();
$('mgFile').onchange = async e => { await mgAdd([...e.target.files]); e.target.value = ''; };
$('mgCancel').onclick = () => { $('merge').close(); };
$('merge').addEventListener('close', () => { $('mgName').dataset.touched = ''; setTimeout(() => { if (!$('merge').open) mgFree(); }, 0); });
$('mgOnlyNew').onclick = async () => {
  const fresh = MG.items.filter(x => x.mark && !x.bad); $('merge').close();
  if (fresh.length) await openDocs(fresh.map(x => ({ bytes: x.bytes, name: x.name })), fresh[0].name.replace(/\.pdf$/i, '') + (fresh.length > 1 ? '_합침' : ''), null, fresh.length > 1);
};
$('mgGo').onclick = async () => {
  const list = MG.items.filter(x => !x.bad); if (!list.length) return;
  const name = ($('mgName').value.trim() || list[0].name.replace(/\.pdf$/i, '')).replace(/\.pdf$/i, '');
  let order = null;
  if (MG.mode === 'page') { order = MG.pages.filter(p => !p.ex && list.includes(p.it)).map(p => [list.indexOf(p.it), p.i]); if (!order.length) return; }
  $('merge').close();
  await openDocs(list.map(x => ({ bytes: x.bytes, name: x.name })), list.length > 1 || order ? name : list[0].name.replace(/\.pdf$/i, ''), null, list.length > 1 || !!order, order);
  if (list.length > 1) toast(`${list.length}개 파일을 합쳤어요. 저장하면 새 파일로 만들어져요`, 4000);
};

if ('launchQueue' in window) {
  // 탐색기에서 여러 개를 선택해 열면 파일마다 앱 실행이 따로(1~2초 간격) 들어옴
  // 1개면 바로 열고, 여러 개면 합치기 설정 화면. 방금 연 파일 뒤에 늦게 온 파일은 설정 화면에서 고르게 함
  let burst = [], timer = null, last = null; // last: { t, undoLen, file }
  const flush = async () => {
    const hs = burst; burst = []; timer = null;
    const files = (await Promise.all(hs.map(h => h.getFile()))).sort((x, y) => byName(x.name, y.name));
    if ($('merge').open) { await mgAdd(files, '추가됨'); return; }
    if (files.length === 1) { // 하나씩 열면 새 탭으로
      await openFile(files[0], hs.find(h => h.name === files[0].name) || null);
      last = { t: Date.now(), undoLen: S.undo.length, file: files[0] };
    } else { await mgOpen(files); last = null; }
  };
  launchQueue.setConsumer(params => {
    if (!params.files || !params.files.length) return;
    burst.push(...params.files);
    clearTimeout(timer); timer = setTimeout(flush, 500);
  });
}
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

applyView(); setTool('select'); updateButtons(); setTitle();
const APP_VER = 'v38'; $('stMsg').title = APP_VER; $('status').insertAdjacentHTML('beforeend', `<span style="opacity:.6">${APP_VER}</span>`);
window.__pdft = { mgOpen, get S() { return S; }, buildPdf, openFile, getLines, useLine, spGroups, SP, setTool, refresh }; // 점검용
requestAnimationFrame(() => moveInd($('tools'))); document.fonts?.ready.then(() => moveInd($('tools')));
