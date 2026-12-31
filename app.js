/* =========================================================================
   1. Service Worker 登録（PWA・オフライン対応）
   ========================================================================= */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

/* =========================================================================
   2. データベース保存（IndexedDB）
   ========================================================================= */
const DB_NAME = 'AsanoRotationWebDB', STORE = 'appState';

function openDB() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function idbGet(k) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(k);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function idbSet(k, v) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(v, k);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

async function persist() {
  await idbSet('main', state);
}

/* =========================================================================
   3. アプリ全体の状態変数（State）
   ========================================================================= */
let state = {
  version: 2,
  includeMemos: true,
  exportedAt: 0,
  jobs: [],
  people: [],
  stoppedDates: [],
  tempAssignments: [],
  settings: {
    globalOffset: 0,
    baseDate: '2024-04-07',
    tableScale: 1.0,
    videoChecked: false,
    videoResetPeriod: ''
  },
  generalMemo: '',
  generalMemoImagesBase64: [],
  spotFolders: [],
  spots: []
};
let expandedWeeks = new Set(); // 日表示に展開している週（日曜日の日付文字列）
let activeMode = null;         // 現在の操作モード（null / initial_pos / swap / stop / fix / rename / count）
let swapSubMode = 'temp';      // 交代モードの種類（temp / sub / split）
let swapSource = null;         // タップ交代で選択中の元セル
let activeCell = null;         // 交代モーダルで編集中のセル
let activeJobId = null;        // コースメモモーダルで表示中のコースID
let viewingTarget = null;      // 拡大表示中の画像情報

/* =========================================================================
   4. 日付計算・ローテーション計算ロジック
   ========================================================================= */
function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function prevSunday(d) {
  const r = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  r.setDate(r.getDate() - r.getDay());
  return r;
}
function addDays(d, n) {
  const r = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  r.setDate(r.getDate() + n);
  return r;
}
function weeksBetween(a, b) { return Math.round((b - a) / (7 * 86400000)); }
function mod(n, m) { return ((n % m) + m) % m; }

function calculateOffset(targetDate, baseDateStr, stoppedSet, manualOffset) {
  const baseSun = prevSunday(parseDate(baseDateStr || '2024-04-07'));
  const targetSun = prevSunday(targetDate);
  const rawWeeks = weeksBetween(baseSun, targetSun);
  let stopCount = 0;
  if (targetSun >= baseSun) {
    let d = addDays(baseSun, 7);
    while (d <= targetSun) { if (stoppedSet.has(fmtDate(d))) stopCount++; d = addDays(d, 7); }
  } else {
    let d = addDays(targetSun, 7);
    while (d <= baseSun) { if (stoppedSet.has(fmtDate(d))) stopCount--; d = addDays(d, 7); }
  }
  return rawWeeks - stopCount + (manualOffset || 0);
}

function generateRotatedList(jobs, people, offset) {
  if (!jobs.length || !people.length) return [];
  const res = new Array(jobs.length).fill(null);
  const fixedIds = new Set(jobs.map(j => j.fixedPersonId).filter(x => x != null));
  jobs.forEach((j, i) => { if (j.fixedPersonId != null) res[i] = people.find(p => p.id === j.fixedPersonId) || null; });
  const rotP = people.filter(p => !fixedIds.has(p.id));
  const rotIdxs = jobs.map((j, i) => j.fixedPersonId == null ? i : -1).filter(i => i >= 0);
  if (rotP.length && rotIdxs.length) {
    rotIdxs.forEach((idx, i) => { res[idx] = rotP[mod(i - offset, rotP.length)]; });
  }
  return res;
}

/* =========================================================================
   5. メイン表の描画（renderTable）
   ========================================================================= */
function renderTable() {
  const scale = state.settings.tableScale || 1.0;
  document.documentElement.style.setProperty('--scale', scale);
  document.getElementById('scaleBtn').textContent = `×${scale.toFixed(1)}`;

  const table = document.getElementById('rotTable');
  const today = new Date();
  const thisSun = prevSunday(today);
  const stoppedSet = new Set(state.stoppedDates);
  const tempMap = {};
  for (const t of state.tempAssignments) {
    if (!tempMap[t.date]) tempMap[t.date] = {};
    tempMap[t.date][t.jobId] = t;
  }
  // 表示する列（-52週〜+52週）を作成
  const cols = [];
  for (let w = -52; w <= 52; w++) {
    const sun = addDays(thisSun, w * 7);
    const sunStr = fmtDate(sun);
    if (expandedWeeks.has(sunStr)) {
      for (let d = 0; d < 7; d++) cols.push({ date: addDays(sun, d), weekIdx: w, isSummary: false });
    } else {
      cols.push({ date: sun, weekIdx: w, isSummary: true });
    }
  }
  const dayNames = ['日','月','火','水','木','金','土'];
  const todayStr = fmtDate(today);

  // ヘッダー行（日付）
  let html = '<thead><tr><th class="sticky-col" onclick="openSettingsScreen()">コース</th>';
  cols.forEach((c) => {
    const sun = prevSunday(c.date);
    const sunStr = fmtDate(sun);
    const isStopped = stoppedSet.has(sunStr);
    const isToday = !c.isSummary && fmtDate(c.date) === todayStr;
    const isBoundary = c.isSummary || c.date.getDay() === 6;
    const cls = [
      c.weekIdx === 0 ? 'this-week' : '',
      isStopped ? 'stopped' : '',
      isToday ? 'today' : '',
      isBoundary ? 'boundary' : ''
    ].join(' ');
    const label = c.isSummary
      ? (isStopped ? `${c.date.getMonth()+1}/${c.date.getDate()}<br>停止` : `${c.date.getMonth()+1}/${c.date.getDate()}<br>(日)~`)
      : `${c.date.getDate()}<br>(${dayNames[c.date.getDay()]})`;
    html += `<th class="${cls}" onclick="onHeaderClick('${sunStr}')" oncontextmenu="toggleStop('${sunStr}');return false;">${label}</th>`;
  });
  html += '</tr></thead><tbody>';

  // データ行（コース × 各週/日）
  const jobs = [...state.jobs].sort((a,b) => (a.sortOrder||0)-(b.sortOrder||0));
  const people = [...state.people].sort((a,b) => (a.sortOrder||0)-(b.sortOrder||0));

  jobs.forEach((job, rIdx) => {
    const isFixed = job.fixedPersonId != null;
    const jobTargetCls = (activeMode === 'fix' || activeMode === 'rename') ? 'target-mode' : '';
    html += `<tr><td class="sticky-col ${isFixed ? 'fixed-cell' : ''} ${jobTargetCls}" onclick="onJobClick(${job.id}, ${rIdx})">${job.name}</td>`;
    cols.forEach((c) => {
      const sun = prevSunday(c.date);
      const sunStr = fmtDate(sun);
      const dStr = fmtDate(c.date);
      const off = calculateOffset(sun, state.settings.baseDate, stoppedSet, state.settings.globalOffset);
      const baseList = generateRotatedList(jobs, people, off);
      const baseP = baseList[rIdx];
      const weekEnt = tempMap[`W_${sunStr}`]?.[job.id];
      const dailyEnt = c.isSummary ? null : tempMap[dStr]?.[job.id];
      const ent = c.isSummary ? weekEnt : (dailyEnt || weekEnt);

      let text = baseP ? baseP.name : '';
      let extraCls = '';
      if (ent) {
        if (ent.isUnassigned) text = '※';
        else if (ent.customName && ent.customName.startsWith('SPLIT:')) {
          const [f, s] = ent.customName.slice(6).split('|');
          text = `${f||''}<hr style="margin:2px 6px;border:0;border-top:1px solid currentColor">${s||''}`;
          extraCls += ' split-cell';
        } else if (ent.customName) text = ent.customName;
        else {
          const p = people.find(x => x.id === ent.personId);
          text = p ? p.name : '';
        }
        if (dailyEnt) extraCls += ' temp-daily';
        else if (weekEnt) extraCls += ' temp-weekly';
      }
      if (swapSource && swapSource.dStr === dStr && swapSource.rIdx === rIdx) {
        extraCls += ' swap-selected';
      }
      const isBoundary = c.isSummary || c.date.getDay() === 6;
      const cls = [
        c.weekIdx === 0 ? 'this-week' : '',
        stoppedSet.has(sunStr) ? 'stopped' : '',
        isFixed ? 'fixed-cell' : '',
        isBoundary ? 'boundary' : '',
        extraCls
      ].join(' ');
      html += `<td class="${cls}" data-date="${dStr}" data-ridx="${rIdx}" data-weekly="${c.isSummary ? 1 : 0}" onclick="onCellClick('${dStr}', ${job.id}, ${rIdx}, ${c.isSummary})">${text}</td>`;
    });
    html += '</tr>';
  });
  html += '</tbody>';
  table.innerHTML = html;
}

/* =========================================================================
   6. フッター描画・モード切替・基本操作
   ========================================================================= */
function renderFooter() {
  const f = document.getElementById('footerBar');
  const doneBtn = `<button class="primary" style="flex:0;flex-shrink:0;white-space:nowrap;" onclick="setMode(null)">完了</button>`;

if (activeMode === 'initial_pos') {
    f.innerHTML = `<div class="control-bar">
      <div class="row">
        <strong style="color:var(--primary)">初期の位置調整</strong>
        ${doneBtn}
      </div>
      <div class="row">
        <button onclick="shiftOffset(-1)">▲ 上へずらす</button>
        <button onclick="shiftOffset(1)">▼ 下へずらす</button>
      </div>
      <div style="font-size:16px;color:var(--text-sub);text-align:center;line-height:1.45;padding-top:4px;">
        人名の基準位置を上下にずらして、<br>現在の担当に合わせてください
      </div>
    </div>`;
  } else if (activeMode === 'swap') {
    const isDayView = expandedWeeks.size > 0;
    const scopeLabel = isDayView
      ? '【日表示】選んだ1日だけの交代'
      : '【週表示】一週間まとめての交代';
     const swapGuide = {
      temp: '人名をドラッグ＆ドロップ、<br>または2人を順にタップして入れ替えます',
      sub: '変更したい人名をタップして、<br>代打の名前を入力します',
      split: '変更したい人名をタップして、<br>前半・後半の2人を入力します'
    }[swapSubMode] || '';
    f.innerHTML = `<div class="control-bar">
      <div class="row">
        <strong style="color:var(--primary)">交代モード</strong>
        ${doneBtn}
      </div>
      <div class="row">
        <button class="${swapSubMode==='temp'?'primary':''}" onclick="swapSubMode='temp';swapSource=null;renderFooter();renderTable();">臨時交代<br><small>(2人入替)</small></button>
        <button class="${swapSubMode==='sub'?'primary':''}" onclick="swapSubMode='sub';swapSource=null;renderFooter();renderTable();">代打交代<br><small>(1人変更)</small></button>
        <button class="${swapSubMode==='split'?'primary':''}" onclick="swapSubMode='split';swapSource=null;renderFooter();renderTable();">途中交代<br><small>(前半後半)</small></button>
      </div>
      <div style="font-size:16px;color:var(--text-sub);text-align:center;line-height:1.45;padding-top:4px;">
        <div style="color:var(--primary);font-weight:bold;">${scopeLabel}</div>
        <div>${swapGuide}</div>
      </div>
    </div>`;
  } else if (activeMode === 'count') {
    f.innerHTML = `<div class="control-bar">
      <div class="row">
        <strong style="color:var(--primary)">コース数の増減（${state.jobs.length}件）</strong>
        ${doneBtn}
      </div>
      <div class="row">
        <button class="danger" onclick="removeLastRow()">－ 最終行を削除</button>
        <button onclick="addRow()">＋ 最下部に追加</button>
      </div>
      <div style="font-size:16px;color:var(--text-sub);text-align:center;line-height:1.45;padding-top:4px;">
        表の最下部にコースと担当者を<br>1行追加、または削除します
      </div>
    </div>`;
 } else if (activeMode) {
    const modeInfo = {
      week_day: {
        title: '週 / 日 表示の切替',
        msg: '上の日付枠をタップして<br>週/日表示を切り替えます'
      },
      stop: {
        title: 'ローテーション停止',
        msg: '上の日付枠をタップして<br>停止／解除を切り替えます'
      },
      fix: {
        title: 'ローテーション固定',
        msg: '左端のコース名をタップして<br>固定／解除します'
      },
      rename: {
        title: '名前の変更',
        msg: '左端のコース名、または人名をタップして<br>名前を変更します'
      }
    }[activeMode] || { title: '', msg: '' };

    f.innerHTML = `<div class="control-bar">
      <div class="row">
        <strong style="color:var(--primary)">${modeInfo.title}</strong>
        ${doneBtn}
      </div>
      <div style="font-size:16px;color:var(--text-sub);text-align:center;line-height:1.45;padding-top:4px;">
        ${modeInfo.msg}
      </div>
    </div>`;
  } else {
    const vc = !!state.settings.videoChecked;
    f.innerHTML = `
      <div class="footer-top">
        <a class="video-btn" href="https://jiko0.de-learning.jp/user/home" target="_blank" rel="noopener">▶ 動画</a>
        <label class="check-wrap ${vc ? '' : 'unchecked'}">
          <input type="checkbox" ${vc ? 'checked' : ''} onchange="toggleVideoCheck()">
          <span class="${vc ? '' : 'blink'}">${vc ? '視聴済' : '未視聴'}</span>
        </label>
      </div>
      <button class="menu-main-btn" onclick="openMenuModal()">≡ 操作一覧</button>`;
  }
}

function setMode(m) {
  const prevMode = activeMode;
  activeMode = m;
  swapSource = null;

  // メニューモーダルを「履歴はいじらずに」見た目だけ閉じる
  document.getElementById('menuModal').classList.remove('active');

  if (m && !prevMode) {
    // メニューから来た場合はその履歴を 'mode' に置き換える（history.back() との衝突を防ぐ）
    if (history.state && history.state.overlay === 'menu') {
      history.replaceState({ overlay: 'mode' }, '');
    } else {
      pushOverlayState('mode');
    }
  } else if (!m && prevMode && !isClosingByPopstate && history.state && history.state.overlay === 'mode') {
    // 「完了」ボタンで閉じたときだけ履歴を1つ戻す
    history.back();
  }

  renderFooter();
  renderTable();
}
function openMenuModal() { document.getElementById('menuModal').classList.add('active'); }
function closeMenuModal() { document.getElementById('menuModal').classList.remove('active'); }

function scrollToThisWeek() {
  const th = document.querySelector('thead th.this-week');
  const stickyTh = document.querySelector('thead th.sticky-col');
  if (th && stickyTh) {
    // 固定の 72 ではなく、現在の倍率での「コース」列の実際の幅を引く
    document.getElementById('tableWrap').scrollLeft = Math.max(0, th.offsetLeft - stickyTh.offsetWidth);
  }
}
async function reloadToThisWeek() {
  await checkVideoReset(); // ★ここを追加（関数に async を付ける）
  expandedWeeks.clear();
  renderFooter();          // ★ここを追加（フッターのチェック表示も更新）
  renderTable();
  scrollToThisWeek();
}

function onHeaderClick(sunStr) {
  if (activeMode === 'stop') toggleStop(sunStr);
  else {
    if (expandedWeeks.has(sunStr)) expandedWeeks.delete(sunStr);
    else expandedWeeks.add(sunStr);
    renderTable();
    renderFooter(); 
  }
}
async function toggleStop(sunStr) {
  const i = state.stoppedDates.indexOf(sunStr);
  if (i >= 0) state.stoppedDates.splice(i, 1);
  else state.stoppedDates.push(sunStr);
  await persist();
  renderTable();
}
async function shiftOffset(d) {
  state.settings.globalOffset = (state.settings.globalOffset || 0) + d;
  await persist();
  renderTable();
}
async function toggleVideoCheck() {
  state.settings.videoChecked = !state.settings.videoChecked;
  await persist();
  renderFooter();
}
// 毎月1日〜15日を「前半(1)」、16日〜月末を「後半(2)」として期間を判定し、
// 期間が切り替わっていたら視聴チェックを自動で外す
async function checkVideoReset() {
  const now = new Date();
  const half = now.getDate() >= 16 ? 2 : 1;
  const currentPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${half}`;

  if (state.settings.videoResetPeriod !== currentPeriod) {
    state.settings.videoResetPeriod = currentPeriod;
    state.settings.videoChecked = false;
    await persist();
  }
}
async function changeScale(d) {
  state.settings.tableScale = Math.min(1.3, Math.max(0.5, Number(((state.settings.tableScale || 1) + d).toFixed(1))));
  await persist();
  renderTable();
  updateSettingsScaleLabel();
}
/* 画面の「縦の高さ」に全コースがピッタリ収まる倍率を自動計算する */
function getAutoFitVerticalScale() {
  const mainEl = document.getElementById('mainArea') || document.querySelector('main');
  const availableH = mainEl ? mainEl.clientHeight : (window.innerHeight - 200);
  const jobCount = Math.max(1, state.jobs.length);

  // style.css の基準高さ（日付ヘッダー 54px + コース行 58px × コース数）
  const baseTotalH = 54 + (58 * jobCount);
  // 下が切れないよう、少し余裕（12px）を引いて計算
  const autoScale = (availableH - 12) / baseTotalH;

  return Math.min(1.1, Math.max(0.5, Number(autoScale.toFixed(2))));
}

async function resetScale() {
  state.settings.tableScale = getAutoFitVerticalScale();
  await persist();
  renderTable();
  updateSettingsScaleLabel();
  scrollToThisWeek();
}
function updateSettingsScaleLabel() {
  const el = document.getElementById('settingsScaleLabel');
  if (el) {
    el.textContent = `×${(state.settings.tableScale || 1).toFixed(1)}`;
  }
}
/* =========================================================================
   7. コースメモ・コース名変更・固定の切り替え（Job Modal）
   ========================================================================= */
function onJobClick(jobId, rIdx) {
　if (suppressNextClick) return;
  if (activeMode === 'fix') { toggleJobFix(jobId); return; }
  if (activeMode === 'rename') { renameJobPrompt(jobId); return; }
  activeJobId = jobId;
  const job = state.jobs.find(j => j.id === jobId);
  if (!job) return;
  document.getElementById('jobModalTitle').textContent = job.name;
  document.getElementById('jobRoutesView').textContent = job.highwayRoutes || '';
  document.getElementById('jobRoutesView').style.display = job.highwayRoutes ? 'block' : 'none';
  document.getElementById('jobMemoView').textContent = job.memo || '（メモはありません）';
  document.getElementById('jobFixLabel').textContent = job.fixedPersonId != null ? '固定を解除する' : 'この仕事を固定する';
  document.getElementById('jobMemoEdit').value = job.memo || '';
  document.getElementById('jobRoutesEdit').value = job.highwayRoutes || '';
  renderJobThumbs();
  switchJobMode(false);
  document.getElementById('jobModal').classList.add('active');
}
function switchJobMode(isEdit) {
  document.getElementById('jobViewMode').style.display = isEdit ? 'none' : 'flex';
  document.getElementById('jobEditMode').style.display = isEdit ? 'flex' : 'none';
}
function closeJobModal() {
  document.getElementById('jobModal').classList.remove('active');
  activeJobId = null;
}
function renderJobThumbs() {
  const job = state.jobs.find(j => j.id === activeJobId);
  const imgs = job?.imagesBase64 || [];
  const el = document.getElementById('jobThumbs');
  if (!el) return;
  el.style.display = imgs.length ? 'flex' : 'none';
  el.innerHTML = imgs.map((b64, i) => `
    <div style="position:relative; display:inline-block; flex-shrink:0;">
      <img src="data:image/jpeg;base64,${b64}" onclick="openImgViewer('job', ${activeJobId}, ${i})" style="display:block;">
      <button onclick="event.stopPropagation(); deleteJobImage(${i})" style="position:absolute; top:2px; right:2px; width:24px; height:24px; padding:0; border-radius:50%; background:rgba(0,0,0,0.75); color:#fff; border:1px solid #fff; font-size:14px; line-height:1;">×</button>
    </div>
  `).join('');
}

async function deleteJobImage(idx) {
  const job = state.jobs.find(j => j.id === activeJobId);
  if (!job || !job.imagesBase64) return;
  job.imagesBase64.splice(idx, 1);
  await persist();
  renderJobThumbs();
}

async function saveJobMemo() {
  const job = state.jobs.find(j => j.id === activeJobId);
  if (!job) return;
  job.memo = document.getElementById('jobMemoEdit').value;
  job.highwayRoutes = document.getElementById('jobRoutesEdit').value
    .split('\n')
    .map(s => s.trim())
    .filter(s => s.length > 0)
    .join('\n');
  await persist();
  document.getElementById('jobRoutesView').textContent = job.highwayRoutes || '';
  document.getElementById('jobRoutesView').style.display = job.highwayRoutes ? 'block' : 'none';
  document.getElementById('jobMemoView').textContent = job.memo || '（メモはありません）';
  renderJobThumbs();
  switchJobMode(false);
}

function handleJobImages(e) {
  const targetJobId = activeJobId;
  const job = state.jobs.find(j => j.id === targetJobId);
  if (!job) return;
  const files = Array.from(e.target.files || []);
  if (!files.length) return;

  files.forEach(file => {
    const r = new FileReader();
    r.onload = async () => {
      if (!job.imagesBase64) job.imagesBase64 = [];
      job.imagesBase64.push(String(r.result).split(',')[1]);
      await persist();
      if (activeJobId === targetJobId) {
        renderJobThumbs();
      }
    };
    r.readAsDataURL(file);
  });
  e.target.value = '';
}
function renameJobPrompt(jobId = activeJobId) {
  const job = state.jobs.find(j => j.id === jobId);
  if (!job) return;

  openConfirmDialog({
    type: 'add',
    icon: '',
    title: 'コース名の編集',
    bodyHtml: `
      <div class="outlined-field">
        <span class="outlined-label">コース名</span>
        <input id="renameJobInput" type="text" value="${job.name.replace(/"/g, '&quot;')}" autocomplete="off">
      </div>
    `,
    okLabel: '保存',
    onConfirm: async () => {
      const input = document.getElementById('renameJobInput');
      const n = input ? input.value.trim() : '';
      if (n) {
        job.name = n;
        await persist();
        renderTable();
        if (activeJobId) document.getElementById('jobModalTitle').textContent = job.name;
      }
    }
  });

  // 開いた直後に少しだけ待って入力欄にフォーカスを当てる
  setTimeout(() => {
    const input = document.getElementById('renameJobInput');
    if (input) {
      input.focus();
      input.select();
    }
  }, 50);
}
function renamePersonPrompt(dStr, rIdx, isWeekly) {
  const jobs = [...state.jobs].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const people = [...state.people].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const sunStr = fmtDate(prevSunday(parseDate(dStr)));
  const off = calculateOffset(parseDate(sunStr), state.settings.baseDate, new Set(state.stoppedDates), state.settings.globalOffset);
  const baseList = generateRotatedList(jobs, people, off);

  const key = isWeekly ? `W_${sunStr}` : dStr;
  const job = jobs[rIdx];
  const t = state.tempAssignments.find(x => x.date === key && x.jobId === job.id);
  const person = (t && !t.isUnassigned && !t.customName)
    ? people.find(p => p.id === t.personId)
    : baseList[rIdx];

  if (!person) return;

  openConfirmDialog({
    type: 'add',
    icon: '',
    title: '担当者名の編集',
    bodyHtml: `
      <div class="outlined-field">
        <span class="outlined-label">担当者名</span>
        <input id="renamePersonInput" type="text" value="${person.name.replace(/"/g, '&quot;')}" autocomplete="off">
      </div>
    `,
    okLabel: '保存',
    onConfirm: async () => {
      const input = document.getElementById('renamePersonInput');
      const n = input ? input.value.trim() : '';
      if (n) {
        person.name = n;
        await persist();
        renderTable();
      }
    }
  });

  setTimeout(() => {
    const input = document.getElementById('renamePersonInput');
    if (input) {
      input.focus();
      input.select();
    }
  }, 50);
}

async function toggleJobFixFromModal() { if (activeJobId) { await toggleJobFix(activeJobId); closeJobModal(); } }
async function toggleJobFix(jobId) {
  const job = state.jobs.find(j => j.id === jobId);
  if (!job) return;
  if (job.fixedPersonId != null) job.fixedPersonId = null;
  else {
    const jobs = [...state.jobs].sort((a,b)=>(a.sortOrder||0)-(b.sortOrder||0));
    const people = [...state.people].sort((a,b)=>(a.sortOrder||0)-(b.sortOrder||0));
    const off = calculateOffset(prevSunday(new Date()), state.settings.baseDate, new Set(state.stoppedDates), state.settings.globalOffset);
    const rot = generateRotatedList(jobs, people, off);
    const idx = jobs.findIndex(j => j.id === jobId);
    const p = rot[idx];
    if (p) { jobs.forEach(j => { if (j.fixedPersonId === p.id) j.fixedPersonId = null; }); job.fixedPersonId = p.id; }
  }
  await persist();
  renderTable();
}

/* =========================================================================
   8. 人名セルの長押しドラッグ＆ドロップ臨時交代（ゴースト方式）
   ========================================================================= */
let longPressTimer = null;
let dragState = null;
let suppressNextClick = false;

document.addEventListener('touchstart', (e) => {
  const td = e.target.closest('#rotTable tbody td:not(.sticky-col)');
  if (!td) return;
  if (activeMode === 'swap' && (swapSubMode === 'sub' || swapSubMode === 'split')) return;

  const dStr = td.dataset.date;
  const rIdx = Number(td.dataset.ridx);
  const isWeekly = td.dataset.weekly === '1';
  if (!dStr || isNaN(rIdx)) return;

  const tbody = td.closest('tbody');
  if (!tbody) return;

  const touch = e.touches[0];
  const startX = touch.clientX;
  const startY = touch.clientY;
  const colIndex = td.cellIndex;

  longPressTimer = setTimeout(() => {
    const rect = td.getBoundingClientRect();
    const rows = tbody.querySelectorAll('tr');
    const colCells = Array.from(rows).map(tr => tr.children[colIndex]);

    // 浮き上がらせるコピー（ゴースト）を作成
    const ghost = document.createElement('div');
    ghost.className = 'job-drag-ghost';
    ghost.innerHTML = td.innerHTML;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    document.body.appendChild(ghost);

    // 元のセルは「移動元」として表示
    const origHtml = td.innerHTML;
    td.classList.add('dragging-source');

    dragState = {
      dStr,
      rIdx,
      isWeekly,
      colIndex,
      sourceCell: td,
      origHtml,
      targetIdx: rIdx,
      startY,
      baseTop: rect.top,
      cellHeight: rect.height,
      colCells,
      ghost
    };
    if (navigator.vibrate) navigator.vibrate(40);
  }, 380);

  const onMove = (ev) => {
    const t = ev.touches[0];
    if (!dragState) {
      if (Math.hypot(t.clientX - startX, t.clientY - startY) > 6) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
        document.removeEventListener('touchmove', onMove);
      }
      return;
    }
    ev.preventDefault();

    // 1. ゴーストだけを指に合わせて上下に動かす
    const deltaY = t.clientY - dragState.startY;
    dragState.ghost.style.top = `${dragState.baseTop + deltaY}px`;

    // 2. ゴーストの中心Y座標から「一番近い行」を判定する
    const ghostCenterY = dragState.baseTop + deltaY + dragState.cellHeight / 2;
    let closestIdx = dragState.rIdx;
    let minDist = Infinity;

    dragState.colCells.forEach((c, idx) => {
      if (!c) return;
      const r = c.getBoundingClientRect();
      const centerY = r.top + r.height / 2;
      const dist = Math.abs(ghostCenterY - centerY);
      if (dist < minDist) {
        minDist = dist;
        closestIdx = idx;
      }
    });

    // 3. 移動先の枠を黄色く光らせ、移動元の枠に「移動先の名前」を表示する
    if (closestIdx !== dragState.targetIdx) {
      dragState.colCells.forEach(c => {
        if (c) c.classList.remove('drop-target');
      });
      dragState.targetIdx = closestIdx;

      if (closestIdx !== dragState.rIdx) {
        const targetCell = dragState.colCells[closestIdx];
        if (targetCell) {
          targetCell.classList.add('drop-target');
          dragState.sourceCell.innerHTML = targetCell.innerHTML;
        }
      } else {
        dragState.sourceCell.innerHTML = dragState.origHtml;
      }
    }
  };

  const onEnd = async () => {
    clearTimeout(longPressTimer);
    longPressTimer = null;
    document.removeEventListener('touchmove', onMove);
    document.removeEventListener('touchend', onEnd);
    document.removeEventListener('touchcancel', onEnd);

    if (dragState) {
      suppressNextClick = true;
      const { dStr, rIdx, targetIdx, isWeekly, sourceCell, origHtml, colCells, ghost } = dragState;

      if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
      sourceCell.classList.remove('dragging-source');
      sourceCell.innerHTML = origHtml;
      colCells.forEach(c => {
        if (c) c.classList.remove('drop-target');
      });
      dragState = null;

      if (targetIdx !== rIdx) {
        await swapTwo(dStr, rIdx, targetIdx, isWeekly);
        renderTable();
      }
      setTimeout(() => { suppressNextClick = false; }, 120);
    }
  };

  document.addEventListener('touchmove', onMove, { passive: false });
  document.addEventListener('touchend', onEnd);
  document.addEventListener('touchcancel', onEnd);
}, { passive: true });

/* =========================================================================
   9. セルのタップ処理・交代（臨時交代 / 代打交代 / 途中交代）
   ========================================================================= */
async function onCellClick(dStr, jobId, rIdx, isWeekly) {
  if (suppressNextClick) return;
  if (activeMode === 'rename') {
    renamePersonPrompt(dStr, rIdx, isWeekly);
    return;
  }
  if (activeMode === 'swap' && swapSubMode === 'temp') {
    if (!swapSource || swapSource.dStr !== dStr) { swapSource = { dStr, jobId, rIdx, isWeekly }; renderTable(); return; }
    if (swapSource.rIdx === rIdx) { swapSource = null; renderTable(); return; }
    await swapTwo(dStr, swapSource.rIdx, rIdx, isWeekly);
    swapSource = null;
    renderTable();
    return;
  }
  activeCell = { dateStr: dStr, jobId, isWeekly };
  const job = state.jobs.find(j => j.id === jobId);
  document.getElementById('cellModalTitle').textContent = `${isWeekly ? '一週間すべて' : dStr} - ${job ? job.name : ''}`;
  document.getElementById('subName').value = '';
  document.getElementById('splitFirst').value = '';
  document.getElementById('splitSecond').value = '';
  setSwapTab(activeMode === 'swap' && swapSubMode === 'split' ? 'split' : 'sub');
  document.getElementById('cellModal').classList.add('active');
}

// 2人の担当者を入れ替える（元の担当者に戻った場合は臨時交代データを自動削除して色も戻す）
async function swapTwo(dStr, fromIdx, toIdx, isWeekly) {
  const jobs = [...state.jobs].sort((a,b)=>(a.sortOrder||0)-(b.sortOrder||0));
  const people = [...state.people].sort((a,b)=>(a.sortOrder||0)-(b.sortOrder||0));
  const sunStr = fmtDate(prevSunday(parseDate(dStr)));
  const off = calculateOffset(parseDate(sunStr), state.settings.baseDate, new Set(state.stoppedDates), state.settings.globalOffset);
  const baseList = generateRotatedList(jobs, people, off);
  const key = isWeekly ? `W_${sunStr}` : dStr;
  const getOcc = idx => {
    const j = jobs[idx];
    const t = state.tempAssignments.find(x => x.date === key && x.jobId === j.id);
    if (t && !t.isUnassigned && !t.customName) return people.find(p => p.id === t.personId);
    return baseList[idx];
  };
  const pFrom = getOcc(fromIdx), pTo = getOcc(toIdx);
  if (!pFrom || !pTo) return;
  const setOne = (idx, j, p) => {
    state.tempAssignments = state.tempAssignments.filter(x => !(x.date === key && x.jobId === j.id));
    const fallbackP = isWeekly
      ? baseList[idx]
      : (() => {
          const wEnt = state.tempAssignments.find(x => x.date === `W_${sunStr}` && x.jobId === j.id);
          if (wEnt && !wEnt.isUnassigned && !wEnt.customName) return people.find(x => x.id === wEnt.personId);
          return baseList[idx];
        })();
    if (fallbackP && fallbackP.id === p.id) return;
    state.tempAssignments.push({ date: key, jobId: j.id, personId: p.id, customName: null, isUnassigned: false });
  };
  setOne(fromIdx, jobs[fromIdx], pTo);
  setOne(toIdx, jobs[toIdx], pFrom);
  await persist();
}

function closeCellModal() { document.getElementById('cellModal').classList.remove('active'); activeCell = null; }
function setSwapTab(tab) {
  document.getElementById('subArea').style.display = tab === 'sub' ? 'block' : 'none';
  document.getElementById('splitArea').style.display = tab === 'split' ? 'block' : 'none';
  document.getElementById('tabSub').className = tab === 'sub' ? 'primary' : '';
  document.getElementById('tabSplit').className = tab === 'split' ? 'primary' : '';
}
function targetKey() { return activeCell.isWeekly ? `W_${fmtDate(prevSunday(parseDate(activeCell.dateStr)))}` : activeCell.dateStr; }
async function upsertTemp(entry) {
  state.tempAssignments = state.tempAssignments.filter(t => !(t.date === entry.date && t.jobId === entry.jobId));
  state.tempAssignments.push(entry);
  await persist(); renderTable(); closeCellModal();
}
function applySub() { const n = document.getElementById('subName').value.trim(); if (n) upsertTemp({ date: targetKey(), jobId: activeCell.jobId, personId: 0, customName: n, isUnassigned: false }); }
function applySplit() {
  const f = document.getElementById('splitFirst').value.trim(), s = document.getElementById('splitSecond').value.trim();
  if (f && s) upsertTemp({ date: targetKey(), jobId: activeCell.jobId, personId: 0, customName: `SPLIT:${f}|${s}`, isUnassigned: false });
}
function applyUnassigned() { upsertTemp({ date: targetKey(), jobId: activeCell.jobId, personId: 0, customName: null, isUnassigned: true }); }
async function clearTemp() {
  const k = targetKey();
  state.tempAssignments = state.tempAssignments.filter(t => !(t.date === k && t.jobId === activeCell.jobId));
  await persist(); renderTable(); closeCellModal();
}

/* =========================================================================
   10. コース数の増減（行の追加・削除）
   ========================================================================= */
/* カスタム確認ダイアログ制御 */
let pendingConfirmAction = null;

function openConfirmDialog({ type, icon, title, bodyHtml, okLabel, onConfirm }) {
  const bg = document.getElementById('confirmDialogBg');
  const iconEl = document.getElementById('confirmIcon');
  const titleEl = document.getElementById('confirmTitle');
  const bodyEl = document.getElementById('confirmBody');
  const okBtn = document.getElementById('confirmOkBtn');
   const cancelBtn = document.getElementById('confirmCancelBtn'); // ★追加

  if (cancelBtn) cancelBtn.style.display = ''; // ★追加（通常は表示する）

  iconEl.textContent = icon;
  iconEl.className = `dialog-icon ${type}`;
  titleEl.textContent = title;
  titleEl.className = `dialog-title ${type}`;
  bodyEl.innerHTML = bodyHtml;
  okBtn.textContent = okLabel;
  okBtn.className = `dialog-btn-ok ${type}`;

  pendingConfirmAction = onConfirm;
  bg.classList.add('active');
  pushOverlayState('confirm');
}

/* OKボタンだけのカスタム通知ダイアログ（alertの代わり） */
function showNoticeDialog(message, title = 'お知らせ', type = 'add', icon = '') {
  openConfirmDialog({
    type,
    icon,
    title,
    bodyHtml: String(message).replace(/\n/g, '<br>'),
    okLabel: 'OK',
    onConfirm: null
  });
  const cancelBtn = document.getElementById('confirmCancelBtn');
  if (cancelBtn) cancelBtn.style.display = 'none';
}

function closeConfirmDialog() {
  const bg = document.getElementById('confirmDialogBg');
  if (!bg.classList.contains('active')) return;
  bg.classList.remove('active');
  pendingConfirmAction = null;
  if (!isClosingByPopstate && history.state && history.state.overlay === 'confirm') {
    history.back();
  }
}

async function executeConfirmDialog() {
  const action = pendingConfirmAction;
  closeConfirmDialog();
  if (action) await action();
}

function addRow() {
  openConfirmDialog({
    type: 'add',
    icon: '＋',
    title: 'コースと人の追加',
    bodyHtml: '最下部に新しいコースと人を1行<br>追加しますか？',
    okLabel: '追加する',
    onConfirm: async () => {
      const jobs = [...state.jobs].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
      const people = [...state.people].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
      const maxJ = jobs.reduce((m, j) => Math.max(m, j.id || 0), 0) + 1;
      const maxP = people.reduce((m, p) => Math.max(m, p.id || 0), 0) + 1;

      const newJob = {
        id: maxJ,
        name: `コース${jobs.length + 1}`,
        memo: '',
        sortOrder: jobs.length,
        fixedPersonId: null,
        highwayRoutes: '',
        imagesBase64: []
      };
      jobs.push(newJob);

      const newPerson = {
        id: maxP,
        name: `担当${people.length + 1}`,
        memo: '',
        sortOrder: people.length,
        imagesBase64: []
      };

      const fixedIds = new Set(jobs.map(j => j.fixedPersonId).filter(x => x != null));
      const rotPeople = people.filter(p => !fixedIds.has(p.id));
      const newRotLen = rotPeople.length + 1;
      const newRotJobCount = jobs.filter(j => j.fixedPersonId == null).length;

      const off = calculateOffset(
        prevSunday(new Date()),
        state.settings.baseDate,
        new Set(state.stoppedDates),
        state.settings.globalOffset
      );
      const insertRotIdx = mod((newRotJobCount - 1) - off, newRotLen);

      let insertIdx = people.length;
      let rotCount = 0;
      for (let i = 0; i < people.length; i++) {
        if (!fixedIds.has(people[i].id)) {
          if (rotCount === insertRotIdx) {
            insertIdx = i;
            break;
          }
          rotCount++;
        }
      }
      people.splice(insertIdx, 0, newPerson);

      jobs.forEach((j, i) => j.sortOrder = i);
      people.forEach((p, i) => p.sortOrder = i);

      state.jobs = jobs;
      state.people = people;
      await persist();
      renderFooter();
      renderTable();
    }
  });
}

function removeLastRow() {
  if (state.jobs.length <= 1) return;

  const jobs = [...state.jobs].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const people = [...state.people].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const off = calculateOffset(
    prevSunday(new Date()),
    state.settings.baseDate,
    new Set(state.stoppedDates),
    state.settings.globalOffset
  );
  const currentList = generateRotatedList(jobs, people, off);
  const lastJob = jobs[jobs.length - 1];
  const lastPerson = currentList[currentList.length - 1];

  openConfirmDialog({
    type: 'warn',
    icon: '▲',
    title: '削除の確認',
    bodyHtml: `
      <div>以下の最終行を削除しますか？</div>
      <div class="dialog-target-info">
        コース：${lastJob ? lastJob.name : ''}<br>
        なまえ：${lastPerson ? lastPerson.name : ''}
      </div>
      <div class="dialog-warn-text">※このコースと人のメモも消去されます</div>
      <div class="dialog-warn-strong">元には戻せません!!</div>
    `,
    okLabel: '削除する',
    onConfirm: async () => {
      jobs.pop();
      const filteredPeople = lastPerson
        ? people.filter(p => p.id !== lastPerson.id)
        : people.slice(0, -1);

      jobs.forEach((j, i) => j.sortOrder = i);
      filteredPeople.forEach((p, i) => p.sortOrder = i);

      state.jobs = jobs;
      state.people = filteredPeople;
      await persist();
      renderFooter();
      renderTable();
    }
  });
}

/* =========================================================================
   11. 汎用メモ画面・画像ビューア
   ========================================================================= */
function openMemoScreen() {
  document.getElementById('memoTextarea').value = state.generalMemo || '';
  renderMemoThumbs();
  document.getElementById('memoScreen').classList.add('active');
}
function closeMemoScreen() { document.getElementById('memoScreen').classList.remove('active'); }
function renderMemoThumbs() {
  const imgs = state.generalMemoImagesBase64 || [];
  document.getElementById('memoThumbs').innerHTML = imgs.map((b64, i) =>
    `<img src="data:image/jpeg;base64,${b64}" onclick="openImgViewer('general', 0, ${i})">`
  ).join('');
}
async function saveGeneralMemo() {
  state.generalMemo = document.getElementById('memoTextarea').value;
  await persist(); closeMemoScreen();
}
function handleMemoImages(e) {
  Array.from(e.target.files || []).forEach(file => {
    const r = new FileReader();
    r.onload = async () => {
      if (!state.generalMemoImagesBase64) state.generalMemoImagesBase64 = [];
      state.generalMemoImagesBase64.push(String(r.result).split(',')[1]);
      await persist(); renderMemoThumbs();
    };
    r.readAsDataURL(file);
  });
  e.target.value = '';
}

function openImgViewer(type, id, idx) {
  viewingTarget = { type, id, idx };
  let b64 = null;
  if (type === 'general') {
    b64 = state.generalMemoImagesBase64[idx];
  } else if (type === 'person') {
    b64 = state.people.find(p => p.id === id)?.imagesBase64?.[idx];
  } else {
    b64 = state.jobs.find(j => j.id === id)?.imagesBase64?.[idx];
  }
  if (!b64) return;
  document.getElementById('imgViewerImg').src = `data:image/jpeg;base64,${b64}`;
  document.getElementById('imgViewer').classList.add('active');
}
function closeImgViewer() { document.getElementById('imgViewer').classList.remove('active'); viewingTarget = null; }
async function deleteViewingImage() {
  if (!viewingTarget) return;
  if (viewingTarget.type === 'general') {
    state.generalMemoImagesBase64.splice(viewingTarget.idx, 1);
    renderMemoThumbs();
  } else if (viewingTarget.type === 'person') {
    const p = state.people.find(x => x.id === viewingTarget.id);
    if (p && p.imagesBase64) p.imagesBase64.splice(viewingTarget.idx, 1);
    renderPersonThumbs();
  } else {
    const job = state.jobs.find(j => j.id === viewingTarget.id);
    if (job) job.imagesBase64.splice(viewingTarget.idx, 1);
    renderJobThumbs();
  }
  await persist(); closeImgViewer();
}
/* はじめに・使い方画面の開閉 */
function openHelpScreen() {
  document.getElementById('helpScreen').classList.add('active');
  pushOverlayState('help');
}
function closeHelpScreen() {
  closeWithHistory(() => document.getElementById('helpScreen').classList.remove('active'));
}

/* =========================================================================
   12. 設定画面・バックアップ保存/読込・初期データ復元
   ========================================================================= */
function openSettingsScreen() { document.getElementById('settingsScreen').classList.add('active'); updateSettingsScaleLabel(); }
function closeSettingsScreen() { document.getElementById('settingsScreen').classList.remove('active'); }
function buildBackupPayload() {
  return {
    version: 2,
    includeMemos: true,
    exportedAt: Date.now(),
    jobs: state.jobs || [],
    people: state.people || [],
    stoppedDates: state.stoppedDates || [],
    tempAssignments: state.tempAssignments || [],
    settings: {
      globalOffset: state.settings?.globalOffset ?? 0,
      baseDate: state.settings?.baseDate || '2024-04-07',
      tableScale: state.settings?.tableScale ?? 1.0,
      videoChecked: !!state.settings?.videoChecked,
      videoResetPeriod: state.settings?.videoResetPeriod || ''
    },
    spotFolders: state.spotFolders || [],
    spots: state.spots || [],
    generalMemo: state.generalMemo || '',
    generalMemoImagesBase64: state.generalMemoImagesBase64 || []
  };
}

// 専用ダイアログを開いて、入力されたファイル名（またはキャンセル時は null）を返す
function openSaveFileDialog(defaultName) {
  return new Promise((resolve) => {
    const overlay = document.getElementById('saveFileDialogOverlay');
    const input = document.getElementById('saveFileNameInput');
    const cancelBtn = document.getElementById('saveFileCancelBtn');
    const confirmBtn = document.getElementById('saveFileConfirmBtn');

    if (!overlay || !input || !cancelBtn || !confirmBtn) {
      // 万が一HTMLが見つからない場合は従来の prompt にフォールバック
      resolve(prompt('保存するファイル名を入力してください：', defaultName));
      return;
    }

    // 初期値をセットして表示
    input.value = defaultName;
    overlay.style.display = 'flex';

    // 少し遅らせてフォーカス＆全選択（スマホでも書き換えやすくする）
    setTimeout(() => {
      input.focus();
      input.select();
    }, 50);

    const close = (result) => {
      overlay.style.display = 'none';
      cancelBtn.removeEventListener('click', onCancel);
      confirmBtn.removeEventListener('click', onConfirm);
      input.removeEventListener('keydown', onKeyDown);
      resolve(result);
    };

    const onCancel = () => close(null);
    const onConfirm = () => close(input.value);
    const onKeyDown = (e) => {
      if (e.key === 'Enter') close(input.value);
      if (e.key === 'Escape') close(null);
    };

    cancelBtn.addEventListener('click', onCancel);
    confirmBtn.addEventListener('click', onConfirm);
    input.addEventListener('keydown', onKeyDown);
  });
}

// バックアップを保存（非同期に変更）
async function exportBackup() {
  const defaultName = `浅野便_web_${fmtDate(new Date())}.json`;

  // 専用ダイアログを表示してユーザー入力を待つ
  const inputName = await openSaveFileDialog(defaultName);

  // キャンセルされた場合は中止
  if (inputName === null) {
    return false;
  }

  let fileName = inputName.trim();
  if (!fileName) {
    fileName = defaultName;
  }

  // 拡張子 .json が消されていたら自動で付け直す
  if (!fileName.toLowerCase().endsWith('.json')) {
    fileName += '.json';
  }

  // 使えない記号を安全に置換
  fileName = fileName.replace(/[\\/:*?"<>|]/g, '_');

  const jsonStr = JSON.stringify(buildBackupPayload(), null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  return true;
}

// 共有ボタン
async function shareBackup() {
  const fileName = `浅野便_web_${fmtDate(new Date())}.json`;
  const jsonStr = JSON.stringify(buildBackupPayload(), null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json' });
  const file = new File([blob], fileName, { type: 'application/json' });

  // 1. 直接共有に対応している端末
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        title: '浅野便 バックアップ',
        files: [file]
      });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  // 2. 非対応の環境：専用ダイアログで名前を入れて保存してから案内を表示
  const saved = await exportBackup();
  if (!saved) return; // キャンセル時は案内を出さない

  showNoticeDialog(
    'ブラウザの制限でLINEへ直接送れないため、端末にファイルを保存しました。\n\n' +
    '【LINEで送る手順】\n' +
    '■ iPhone：「ファイル」アプリを開く\n' +
    '■ Android：「Files」や「ダウンロード」を開く\n' +
    '↓\n' +
    '保存された .json ファイルを長押し →「共有」→「LINE」で送信してください。',
    '保存しました（送り方）'
  );
}
async function importBackupFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    const text = await file.text();
    const data = JSON.parse(text);

    // 簡易バリデーション
    if (!data || (!Array.isArray(data.jobs) && !Array.isArray(data.people))) {
       showNoticeDialog('有効なバックアップJSONファイルではありません。', 'エラー', 'warn', '▲');
      return;
    }

    // 既存のカスタム確認ダイアログを使って読み込み項目を選ばせる
    openConfirmDialog({
      type: 'add',
      icon: '☁',
      title: '復元の確認',
      bodyHtml: `
        <div>読み込む項目を選択してください：</div>
        <div class="restore-check-list">
          <label class="restore-check-item">
            <input type="checkbox" id="chkRestoreTable" checked>
            <span>表 ＋ メモ ＋ 高速</span>
          </label>
          <label class="restore-check-item">
            <input type="checkbox" id="chkRestoreMemo">
            <span>メモ（コース、人名）</span>
          </label>
          <label class="restore-check-item">
            <input type="checkbox" id="chkRestoreRoute">
            <span>行き先・ルート</span>
          </label>
        </div>
        <div class="dialog-warn-text">※チェックを入れた項目が上書きされます</div>
      `,
      okLabel: '読み込む',
      onConfirm: async () => {
        const useTable = document.getElementById('chkRestoreTable')?.checked;
        const useMemo  = document.getElementById('chkRestoreMemo')?.checked;
        const useRoute = document.getElementById('chkRestoreRoute')?.checked;

        if (!useTable && !useMemo && !useRoute) {
           showNoticeDialog('読み込む項目が1つも選択されていません。', '確認', 'warn', '▲');
          return;
        }

        const oldJobMap = new Map(state.jobs.map(j => [j.id, j]));
        const oldPersonMap = new Map(state.people.map(p => [p.id, p]));
        const newJobMap = new Map((data.jobs || []).map(j => [j.id, j]));
        const newPersonMap = new Map((data.people || []).map(p => [p.id, p]));

        if (useTable) {
          const mergedJobs = (data.jobs || []).map(nj => {
            const oj = oldJobMap.get(nj.id);
            return {
              ...nj,
              memo: useMemo ? (nj.memo ?? '') : (oj?.memo ?? ''),
              imagesBase64: useMemo ? (nj.imagesBase64 ?? []) : (oj?.imagesBase64 ?? []),
              highwayRoutes: useTable ? (nj.highwayRoutes ?? '') : (oj?.highwayRoutes ?? '')
            };
          });
          const mergedPeople = (data.people || []).map(np => {
            const op = oldPersonMap.get(np.id);
            return {
              ...np,
              memo: useMemo ? (np.memo ?? '') : (op?.memo ?? ''),
              imagesBase64: useMemo ? (np.imagesBase64 ?? []) : (op?.imagesBase64 ?? [])
            };
          });

          state.jobs = mergedJobs;
          state.people = mergedPeople;
          if (data.stoppedDates) state.stoppedDates = data.stoppedDates;
         　if (Array.isArray(data.tempAssignments)) state.tempAssignments = data.tempAssignments;
          if (data.settings) state.settings = { ...state.settings, ...data.settings };
         　if (data.generalMemo !== undefined) state.generalMemo = data.generalMemo || '';
          if (Array.isArray(data.generalMemoImagesBase64)) {
            state.generalMemoImagesBase64 = data.generalMemoImagesBase64;
          }
        } else {
          state.jobs = state.jobs.map(oj => {
            const nj = newJobMap.get(oj.id);
            if (!nj) return oj;
            return {
              ...oj,
              memo: useMemo ? (nj.memo ?? '') : (oj.memo ?? ''),
              imagesBase64: useMemo ? (nj.imagesBase64 ?? []) : (oj.imagesBase64 ?? []),
              highwayRoutes: useTable ? (nj.highwayRoutes ?? '') : (oj.highwayRoutes ?? '')
            };
          });
          state.people = state.people.map(op => {
            const np = newPersonMap.get(op.id);
            if (!np) return op;
            return {
              ...op,
              memo: useMemo ? (np.memo ?? '') : (op.memo ?? ''),
              imagesBase64: useMemo ? (np.imagesBase64 ?? []) : (op.imagesBase64 ?? [])
            };
          });
        }
        if (useRoute) {
           state.spotFolders = Array.isArray(data.spotFolders) ? data.spotFolders : [];
           state.spots = Array.isArray(data.spots) ? data.spots : [];
        } 
         
         await checkVideoReset(); // （古いバックアップなら自動でレ点を外す）
         await persist();
        renderFooter();
        renderTable();
        scrollToThisWeek();
        closeSettingsScreen();
         showNoticeDialog('読み込みました', '完了');
      }
    });
  } catch {
     showNoticeDialog('JSONの読み込みに失敗しました', 'エラー', 'warn', '▲');
  } finally {
    e.target.value = '';
  }
}
function applyImportedJson(json) {
  state = {
    version: 2,
    includeMemos: true,
    exportedAt: json.exportedAt || Date.now(),
    jobs: json.jobs || [],
    people: json.people || [],
    stoppedDates: json.stoppedDates || [],
    tempAssignments: json.tempAssignments || [],
    settings: Object.assign(
      { globalOffset: 0, baseDate: '2024-04-07', tableScale: 1.0, videoChecked: false, videoResetPeriod: '' },
      json.settings || {}
    ),
    generalMemo: json.generalMemo || '',
    generalMemoImagesBase64: json.generalMemoImagesBase64 || [],
    spotFolders: json.spotFolders || [],
    spots: json.spots || []
  };
}
async function resetToDefault() {
  openConfirmDialog({
    type: 'warn',
    icon: '▲',
    title: '初期データに戻す',
    bodyHtml: '現在のデータを破棄して、<br>初期データ（default_data.json）に戻しますか？<div class="dialog-warn-strong">元には戻せません</div>',
    okLabel: '戻す',
    onConfirm: async () => {
      // 1. すぐに「読み込み中...」を表示して他の操作をブロックする
      setTimeout(() => {
        showNoticeDialog('初期データを読み込んでいます...\nそのまま少しお待ちください。', '読み込み中');
        const okBtn = document.getElementById('confirmOkBtn');
        if (okBtn) okBtn.style.display = 'none';
      }, 30);

      try {
        // 2. 最新の default_data.json を取得して反映
        const res = await fetch('./default_data.json?t=' + Date.now(), { cache: 'no-store' });
        if (!res.ok) throw new Error();
        const data = await res.json(); // ★変更：いったん data に入れる
        applyImportedJson(data);       // ★変更：data を渡す
        await checkVideoReset();
        await persist();
        renderFooter();
        renderTable();
        scrollToThisWeek();

        // 3. 設定画面を閉じて、「完了（OK）」ダイアログに切り替える
        document.getElementById('settingsScreen').classList.remove('active');
        const okBtn = document.getElementById('confirmOkBtn');
        if (okBtn) okBtn.style.display = '';
        const jobCount = Array.isArray(data.jobs) ? data.jobs.length : 0;         // ★追加
        const peopleCount = Array.isArray(data.people) ? data.people.length : 0;  // ★追加
        showNoticeDialog(`初期データに戻しました\n（コース:${jobCount} / 人:${peopleCount}）`, '完了'); // ★変更
      } catch {
        const okBtn = document.getElementById('confirmOkBtn');
        if (okBtn) okBtn.style.display = '';
        showNoticeDialog('default_data.json が見つかりません', 'エラー', 'warn', '▲');
      }
    }
  });
}

// LINEアプリを開く（トーク一覧を直接開く公式URL）
function openLineApp() {
  window.location.href = 'https://line.me/R/nv/chat';
}

// WebアプリのURLを一般的な共有シートで送る
async function shareAppUrl() {
  const shareData = {
    title: '浅野便 Web版',
    text: '浅野便のWebアプリです。',
    url: window.location.href
  };

  if (navigator.share) {
    try {
      await navigator.share(shareData);
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        showNoticeDialog('共有画面を開けませんでした。ブラウザのメニューからURLをコピーして送ってください。', 'お知らせ');
      }
    }
  } else {
    showNoticeDialog('このブラウザでは共有機能に対応していません。URLをコピーして送ってください。', 'お知らせ');
  }
}
/* =========================================================================
   13. スマホの「戻るボタン」対応（History API）
   ========================================================================= */
let isClosingByPopstate = false;

function pushOverlayState(name) {
  history.pushState({ overlay: name }, '');
}

function closeActiveOverlay() {
   if (document.getElementById('personMemoModal').classList.contains('active')) {
    document.getElementById('personMemoModal').classList.remove('active');
    activePersonId = null;
    return true;
  }
  if (document.getElementById('personListScreen').classList.contains('active')) {
    document.getElementById('personListScreen').classList.remove('active');
    return true;
  }
  if (document.getElementById('sortOrderScreen').classList.contains('active')) {
    document.getElementById('sortOrderScreen').classList.remove('active');
    return true;
  }
   if (document.getElementById('confirmDialogBg').classList.contains('active')) {
    document.getElementById('confirmDialogBg').classList.remove('active');
    pendingConfirmAction = null;
    return true;
  }
   if (document.getElementById('imgViewer').classList.contains('active')) {
    document.getElementById('imgViewer').classList.remove('active');
    viewingTarget = null;
    return true;
  }
  if (document.getElementById('memoScreen').classList.contains('active')) {
    document.getElementById('memoScreen').classList.remove('active');
    return true;
  }
  if (document.getElementById('settingsScreen').classList.contains('active')) {
    document.getElementById('settingsScreen').classList.remove('active');
    return true;
  }
  if (document.getElementById('jobModal').classList.contains('active')) {
    document.getElementById('jobModal').classList.remove('active');
    activeJobId = null;
    return true;
  }
  if (document.getElementById('cellModal').classList.contains('active')) {
    document.getElementById('cellModal').classList.remove('active');
    activeCell = null;
    return true;
  }
  if (document.getElementById('menuModal').classList.contains('active')) {
    document.getElementById('menuModal').classList.remove('active');
    return true;
  }
   if (document.getElementById('helpScreen').classList.contains('active')) {
    document.getElementById('helpScreen').classList.remove('active');
    return true;
  }
   if (activeMode) {
    activeMode = null;
    swapSource = null;
    renderFooter();
    renderTable();
    return true;
  }
  return false;
}

window.addEventListener('popstate', () => {
  isClosingByPopstate = true;
  closeActiveOverlay();
  isClosingByPopstate = false;
});

function closeWithHistory(fn) {
  fn();
  if (!isClosingByPopstate && history.state && history.state.overlay) {
    history.back();
  }
}

const _origOpenMemo = openMemoScreen;
openMemoScreen = function() { _origOpenMemo(); pushOverlayState('memo'); };
closeMemoScreen = function() { closeWithHistory(() => document.getElementById('memoScreen').classList.remove('active')); };

const _origOpenSettings = openSettingsScreen;
openSettingsScreen = function() { _origOpenSettings(); pushOverlayState('settings'); };
closeSettingsScreen = function() { closeWithHistory(() => document.getElementById('settingsScreen').classList.remove('active')); };

const _origOpenMenu = openMenuModal;
openMenuModal = function() { _origOpenMenu(); pushOverlayState('menu'); };
closeMenuModal = function() { closeWithHistory(() => document.getElementById('menuModal').classList.remove('active')); };

const _origOnJobClick = onJobClick;
onJobClick = function(jobId, rIdx) {
  const wasActive = document.getElementById('jobModal').classList.contains('active');
  _origOnJobClick(jobId, rIdx);
  if (!wasActive && document.getElementById('jobModal').classList.contains('active')) pushOverlayState('job');
};
closeJobModal = function() { closeWithHistory(() => { document.getElementById('jobModal').classList.remove('active'); activeJobId = null; }); };

const _origOnCellClick = onCellClick;
onCellClick = async function(dStr, jobId, rIdx, isWeekly) {
  const wasActive = document.getElementById('cellModal').classList.contains('active');
  await _origOnCellClick(dStr, jobId, rIdx, isWeekly);
  if (!wasActive && document.getElementById('cellModal').classList.contains('active')) pushOverlayState('cell');
};
closeCellModal = function() { closeWithHistory(() => { document.getElementById('cellModal').classList.remove('active'); activeCell = null; }); };

const _origOpenImg = openImgViewer;
openImgViewer = function(type, id, idx) { _origOpenImg(type, id, idx); pushOverlayState('img'); };
closeImgViewer = function() { closeWithHistory(() => { document.getElementById('imgViewer').classList.remove('active'); viewingTarget = null; }); };

/* =========================================================================
   14. アプリ起動時の初期読み込み（Boot）
   ========================================================================= */
(async () => {
  const saved = await idbGet('main');
  if (saved) {
    state = saved;
  } else {
    try {
      const res = await fetch('./default_data.json');
      if (res.ok) { applyImportedJson(await res.json()); }
    } catch {}
  }
  await checkVideoReset(); // ★ここを追加
  renderFooter();
  if (!saved) {
    state.settings.tableScale = getAutoFitVerticalScale();
    await persist();
  }
  renderTable();
  scrollToThisWeek();
})();

/* =========================================================================
   15. 画面の引き下げ更新（プル・トゥ・リフレッシュ）
   ========================================================================= */
(() => {
  const mainEl = document.getElementById('mainArea') || document.querySelector('main');
  const indicator = document.getElementById('pullIndicator');
  if (!mainEl || !indicator) return;

  let startY = 0;
  let pulling = false;
  let pullDist = 0;
  const THRESHOLD = 65; // この距離(px)以上引いて離すと更新

  mainEl.addEventListener('touchstart', (e) => {
    // ドラッグ＆ドロップ中や、モーダル表示中、一番上までスクロールしていない時は反応させない
    if (dragState || document.querySelector('.modal-bg.active, .screen.active')) return;
    if (mainEl.scrollTop > 0) return;
    startY = e.touches[0].clientY;
    pulling = true;
    pullDist = 0;
  }, { passive: true });

  mainEl.addEventListener('touchmove', (e) => {
    if (!pulling || dragState) return;
    const deltaY = e.touches[0].clientY - startY;
    // 上にスワイプ（通常スクロール）や下に少し触れただけの時は何もしない
    if (deltaY <= 8) {
      pullDist = 0;
      indicator.style.opacity = '0';
      return;
    }
    if (mainEl.scrollTop > 0) {
      pulling = false;
      indicator.style.opacity = '0';
      return;
    }

    // 引っ張った量に応じてアイコンを下に出して回転させる（抵抗感あり）
    pullDist = Math.min(deltaY * 0.5, 95);
    indicator.classList.add('pulling');
    indicator.style.opacity = String(Math.min(pullDist / 50, 1));
    indicator.style.transform = `translate(-50%, ${pullDist - 40}px) rotate(${pullDist * 4}deg)`;
    if (pullDist >= THRESHOLD) {
      indicator.classList.add('ready');
    } else {
      indicator.classList.remove('ready');
    }
  }, { passive: true });

  mainEl.addEventListener('touchend', () => {
    if (!pulling) return;
    pulling = false;
    indicator.classList.remove('pulling', 'ready');
    indicator.style.opacity = '0';
    indicator.style.transform = 'translate(-50%, -60px)';

    if (pullDist >= THRESHOLD) {
      if (navigator.vibrate) navigator.vibrate(25);
      // 引き下げ更新時の動作：日表示を閉じて今週の位置へ戻し、表を再描画
      reloadToThisWeek();
    }
    pullDist = 0;
  }, { passive: true });
})();

/* =========================================================================
16. ボトムシート共通：ハンドル付近の「タップ / 下スワイプ」で閉じる
   ========================================================================= */
function attachBottomSheetSwipe(modalId, closeFn) {
  const modalBg = document.getElementById(modalId);
  const sheet = modalBg?.querySelector('.modal');
  const handle = modalBg?.querySelector('.sheet-handle');
  if (!modalBg || !sheet) return;

  let startY = 0;
  let currentY = 0;
  let dragging = false;
  let moved = false;
  const CLOSE_THRESHOLD = 90; // 下に90px以上引いて離すと閉じる

  // 1. ハンドルをタップしたら閉じる
  if (handle) {
    handle.addEventListener('click', () => {
      if (!moved) closeFn();
    });
  }

  // 2. ハンドル付近〜タイトル付近、または中身の最上部で下にスワイプ
  const onStart = (e) => {
    const touch = e.touches[0];
    const sheetTop = sheet.getBoundingClientRect().top;
    const isNearTop = (touch.clientY - sheetTop) <= 80; // 上端から80px以内（バー＆タイトル付近）
    const isScrolledTop = sheet.scrollTop <= 0;

    if (!isNearTop && !isScrolledTop) return;
    startY = touch.clientY;
    currentY = 0;
    dragging = true;
    moved = false;
    sheet.style.transition = 'none';
  };

  const onMove = (e) => {
    if (!dragging) return;
    const deltaY = e.touches[0].clientY - startY;

    // 上方向にスワイプ（通常のリストスクロール）ならドラッグ解除
    if (deltaY < 0) {
      dragging = false;
      sheet.style.transform = '';
      return;
    }

    if (deltaY > 6) moved = true;
    if (deltaY > 0) {
      e.preventDefault();
      currentY = deltaY;
      sheet.style.transform = `translateY(${currentY}px)`;
    }
  };

  const onEnd = () => {
    if (!dragging) return;
    dragging = false;
    sheet.style.transition = 'transform 0.2s ease';

    if (currentY >= CLOSE_THRESHOLD) {
      sheet.style.transform = 'translateY(100%)';
      setTimeout(() => {
        closeFn();
        sheet.style.transform = '';
      }, 180);
    } else {
      sheet.style.transform = '';
    }
    currentY = 0;
  };

  sheet.addEventListener('touchstart', onStart, { passive: true });
  sheet.addEventListener('touchmove', onMove, { passive: false });
  sheet.addEventListener('touchend', onEnd, { passive: true });
  sheet.addEventListener('touchcancel', onEnd, { passive: true });
}

// 各ボトムシートに適用
attachBottomSheetSwipe('jobModal', closeJobModal);
attachBottomSheetSwipe('menuModal', closeMenuModal);
attachBottomSheetSwipe('cellModal', closeCellModal);
attachBottomSheetSwipe('personMemoModal', closePersonMemoModal);


/* =========================================================================
   17. 行き先・ルート画面（Android版とキー名・型を完全統一）
   ========================================================================= */
let currentRouteFolderId = null;
let editingRouteFolderId = null;
let editingRouteItemId = null;
let routeSortMode = null; // null | 'folder' | 'item'

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ensureRouteState() {
  if (!Array.isArray(state.spotFolders)) state.spotFolders = [];
  if (!Array.isArray(state.spots)) state.spots = [];
}

function nextNumericId(list) {
  return list.reduce((m, item) => Math.max(m, Number(item.id) || 0), 0) + 1;
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('active');
}

window.addEventListener('popstate', () => {
  const folderModal = document.getElementById('routeFolderModal');
  const itemModal = document.getElementById('routeItemModal');
  const routeScreen = document.getElementById('routeScreen');

  if (folderModal && folderModal.classList.contains('active')) {
    closeModal('routeFolderModal');
    return;
  }
  if (itemModal && itemModal.classList.contains('active')) {
    closeModal('routeItemModal');
    return;
  }
  if (routeScreen && routeScreen.classList.contains('active')) {
    if (routeSortMode) {
      routeSortMode = null;
      if (currentRouteFolderId != null) renderRouteItems(currentRouteFolderId);
      else renderRouteFolders();
      return;
    }
    if (currentRouteFolderId != null) {
      showRouteFolderView(false);
    } else {
      closeRouteScreen(false);
    }
  }
});

function openRouteScreen() {
  ensureRouteState();
  routeSortMode = null;
  document.getElementById('routeScreen').classList.add('active');
  history.pushState({ routeView: 'folders' }, '');
  showRouteFolderView(false);
}

function closeRouteScreen(fromButton = true) {
  routeSortMode = null;
  document.getElementById('routeScreen').classList.remove('active');
  currentRouteFolderId = null;
  if (fromButton && history.state && history.state.routeView) {
    history.back();
  }
}

function showRouteFolderView(fromButton = true) {
  currentRouteFolderId = null;
  routeSortMode = null;
  document.getElementById('routeFolderView').style.display = 'flex';
  document.getElementById('routeItemsView').style.display = 'none';
  renderRouteFolders();
  if (fromButton && history.state && history.state.routeView === 'items') {
    history.back();
  }
}

function openRouteFolder(folderId) {
  if (routeSortMode === 'folder') return;
  currentRouteFolderId = Number(folderId);
  routeSortMode = null;
  const folder = state.spotFolders.find(f => Number(f.id) === currentRouteFolderId);
  if (!folder) return;
  document.getElementById('routeCurrentFolderName').textContent = folder.name;
  document.getElementById('routeFolderView').style.display = 'none';
  document.getElementById('routeItemsView').style.display = 'flex';
  renderRouteItems(currentRouteFolderId);
  history.pushState({ routeView: 'items', folderId: currentRouteFolderId }, '');
}

function toggleRouteSortMode(target) {
  routeSortMode = (routeSortMode === target) ? null : target;
  if (target === 'folder') renderRouteFolders();
  else renderRouteItems(currentRouteFolderId);
}

function moveRouteFolder(idx, dir) {
  const sorted = [...state.spotFolders].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const to = idx + dir;
  if (to < 0 || to >= sorted.length) return;
  const tmp = sorted[idx];
  sorted[idx] = sorted[to];
  sorted[to] = tmp;
  sorted.forEach((f, i) => { f.sortOrder = i; });
  state.spotFolders = sorted;
  persist();
  renderRouteFolders();
}

function moveRouteItem(folderId, itemId, dir) {
  const fId = folderId == null ? null : Number(folderId);
  const group = state.spots
    .filter(it => (it.folderId == null ? null : Number(it.folderId)) === fId)
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const pos = group.findIndex(i => Number(i.id) === Number(itemId));
  const targetPos = pos + dir;
  if (pos < 0 || targetPos < 0 || targetPos >= group.length) return;
  const tmp = group[pos];
  group[pos] = group[targetPos];
  group[targetPos] = tmp;
  group.forEach((it, i) => { it.sortOrder = i; });
  persist();
  renderRouteItems(fId);
}

function renderRouteFolders() {
  ensureRouteState();
  const isSorting = routeSortMode === 'folder';
  const listEl = document.getElementById('routeFolderList');
  const unassignedEl = document.getElementById('routeUnassignedList');
  listEl.innerHTML = '';
  unassignedEl.innerHTML = '';

  const sortBtn = document.querySelector('#routeFolderView .route-header-actions button');
  if (sortBtn) {
    sortBtn.textContent = isSorting ? '並び替え完了' : '並び替え';
    sortBtn.className = isSorting ? 'route-btn-primary' : 'route-btn-outline';
  }
  const footerBtn = document.querySelector('#routeFolderView .route-bottom-btn');
  if (footerBtn) {
    footerBtn.textContent = isSorting ? '並び替えを完了' : 'シフト表に戻る';
    footerBtn.onclick = isSorting ? () => toggleRouteSortMode('folder') : () => closeRouteScreen();
  }

  const folders = [...state.spotFolders].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  folders.forEach((folder, idx) => {
    const count = state.spots.filter(i => Number(i.folderId) === Number(folder.id)).length;
    const card = document.createElement('div');
    card.className = 'route-folder-card';
    if (isSorting) {
      card.innerHTML = `
        <div class="route-folder-left">
          <span class="route-folder-icon">📁</span>
          <div>
            <div class="route-folder-name">${escapeHtml(folder.name)}</div>
            <div class="route-folder-count">${count}件の行き先</div>
          </div>
        </div>
        <div style="display:flex;gap:6px;">
          <button class="route-card-menu-btn" ${idx === 0 ? 'disabled style="opacity:0.3;"' : ''} data-dir="-1">↑</button>
          <button class="route-card-menu-btn" ${idx === folders.length - 1 ? 'disabled style="opacity:0.3;"' : ''} data-dir="1">↓</button>
        </div>
      `;
      card.querySelectorAll('button[data-dir]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          moveRouteFolder(idx, Number(btn.dataset.dir));
        });
      });
    } else {
      card.innerHTML = `
        <div class="route-folder-left">
          <span class="route-folder-icon">📁</span>
          <div>
            <div class="route-folder-name">${escapeHtml(folder.name)}</div>
            <div class="route-folder-count">${count}件の行き先</div>
          </div>
        </div>
        <button class="route-card-menu-btn" title="編集・削除">⋮</button>
      `;
      card.addEventListener('click', (e) => {
        if (e.target.closest('.route-card-menu-btn')) {
          e.stopPropagation();
          openRouteFolderModal(folder.id);
          return;
        }
        openRouteFolder(folder.id);
      });
    }
    listEl.appendChild(card);
  });

  if (!isSorting) {
    const unassigned = state.spots
      .filter(i => i.folderId == null)
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
    unassigned.forEach(item => {
      unassignedEl.appendChild(createRouteItemCard(item, false, 0, 0));
    });
  }
}

function renderRouteItems(folderId) {
  const fId = folderId == null ? null : Number(folderId);
  const isSorting = routeSortMode === 'item';
  const listEl = document.getElementById('routeFolderItemsList');
  listEl.innerHTML = '';

  const sortBtn = document.querySelector('#routeItemsView .route-header-actions button');
  if (sortBtn) {
    sortBtn.textContent = isSorting ? '並び替え完了' : '並び替え';
    sortBtn.className = isSorting ? 'route-btn-primary' : 'route-btn-outline';
  }
  const footerBtn = document.querySelector('#routeItemsView .route-bottom-btn');
  if (footerBtn) {
    footerBtn.textContent = isSorting ? '並び替えを完了' : 'フォルダ一覧へ戻る';
    footerBtn.onclick = isSorting ? () => toggleRouteSortMode('item') : () => showRouteFolderView();
  }

  const items = state.spots
    .filter(i => (i.folderId == null ? null : Number(i.folderId)) === fId)
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  items.forEach((item, idx) => {
    listEl.appendChild(createRouteItemCard(item, isSorting, idx, items.length));
  });
}

function createRouteItemCard(item, isSorting, idx, total) {
  const card = document.createElement('div');
  card.className = 'route-item-card';
  const dest = item.destination || '';
  const way = item.waypoints || '';
  const hasWay = !!(way && String(way).trim());

  if (isSorting) {
    card.innerHTML = `
      <div class="route-item-top" style="align-items:center;">
        <div class="route-item-title">📍 ${escapeHtml(item.title || '')}</div>
        <div style="display:flex;gap:6px;">
          <button class="route-card-menu-btn" ${idx === 0 ? 'disabled style="opacity:0.3;"' : ''} data-dir="-1">↑</button>
          <button class="route-card-menu-btn" ${idx === total - 1 ? 'disabled style="opacity:0.3;"' : ''} data-dir="1">↓</button>
        </div>
      </div>
    `;
    card.querySelectorAll('button[data-dir]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        moveRouteItem(item.folderId, item.id, Number(btn.dataset.dir));
      });
    });
    return card;
  }

  card.innerHTML = `
    <div class="route-item-top">
      <div class="route-item-title">📍 ${escapeHtml(item.title || '')}</div>
      <button class="route-item-edit-btn" title="編集">✎</button>
    </div>
    ${hasWay ? `<div class="route-item-way">経由：${escapeHtml(way)}</div>` : ''}
    <div class="route-item-dest">目的地：${escapeHtml(dest)}</div>
    ${item.memo ? `<div class="route-item-memo">${escapeHtml(item.memo)}</div>` : ''}
    <button class="route-nav-btn">
      ▲ ${hasWay ? '経由地つきでナビ開始' : 'Googleマップでナビ開始'}
    </button>
  `;
  card.querySelector('.route-item-edit-btn').addEventListener('click', () => {
    openRouteItemModal(item.folderId, item.id);
  });
  card.querySelector('.route-nav-btn').addEventListener('click', () => {
    launchGoogleMapsNav(dest, way);
  });
  return card;
}

function launchGoogleMapsNav(dest, way) {
  if (!dest) return;
  let url = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(String(dest).trim())}&travelmode=driving`;
  if (way && String(way).trim()) {
    const joined = String(way).split('\n').map(s => s.trim()).filter(Boolean).join('|');
    if (joined) url += `&waypoints=${encodeURIComponent(joined)}`;
  }
  window.open(url, '_blank');
}

function openRouteFolderModal(folderId = null) {
  ensureRouteState();
  editingRouteFolderId = folderId == null ? null : Number(folderId);
  const delBtn = document.getElementById('routeFolderDeleteBtn');
  if (editingRouteFolderId != null) {
    const f = state.spotFolders.find(x => Number(x.id) === editingRouteFolderId);
    document.getElementById('routeFolderModalTitle').textContent = 'フォルダを編集';
    document.getElementById('routeFolderNameInput').value = f ? f.name : '';
    delBtn.style.display = 'inline-block';
  } else {
    document.getElementById('routeFolderModalTitle').textContent = 'フォルダを追加';
    document.getElementById('routeFolderNameInput').value = '';
    delBtn.style.display = 'none';
  }
  document.getElementById('routeFolderModal').classList.add('active');
}

async function saveRouteFolder() {
  const name = document.getElementById('routeFolderNameInput').value.trim();
  if (!name) return;
  if (editingRouteFolderId != null) {
    const f = state.spotFolders.find(x => Number(x.id) === editingRouteFolderId);
    if (f) f.name = name;
  } else {
    state.spotFolders.push({
      id: nextNumericId(state.spotFolders),
      name,
      sortOrder: state.spotFolders.length
    });
  }
  await persist();
  closeModal('routeFolderModal');
  renderRouteFolders();
}

function deleteRouteFolder() {
  if (editingRouteFolderId == null) return;
  const targetId = editingRouteFolderId;
  const f = state.spotFolders.find(x => Number(x.id) === targetId);
  closeModal('routeFolderModal');

  openConfirmDialog({
    type: 'warn',
    icon: '▲',
    title: 'フォルダの削除',
    bodyHtml: `<div>「${escapeHtml(f ? f.name : '')}」を削除しますか？</div><div class="dialog-warn-text">※中の行き先は「未分類」に移動します</div>`,
    okLabel: '削除する',
    onConfirm: async () => {
      state.spotFolders = state.spotFolders.filter(x => Number(x.id) !== targetId);
      state.spots.forEach(i => {
        if (Number(i.folderId) === targetId) i.folderId = null;
      });
      await persist();
      renderRouteFolders();
    }
  });
}

function openRouteItemModal(defaultFolderId = null, itemId = null) {
  ensureRouteState();
  editingRouteItemId = itemId == null ? null : Number(itemId);
  const sel = document.getElementById('routeItemFolderSelect');
  sel.innerHTML = `<option value="">未分類</option>` +
    state.spotFolders
      .slice()
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0))
      .map(f => `<option value="${f.id}">${escapeHtml(f.name)}</option>`)
      .join('');

  const delBtn = document.getElementById('routeItemDeleteBtn');
  if (editingRouteItemId != null) {
    const item = state.spots.find(x => Number(x.id) === editingRouteItemId);
    document.getElementById('routeItemModalTitle').textContent = '行き先の編集';
    document.getElementById('routeItemNameInput').value = item.title || '';
    sel.value = item.folderId == null ? '' : String(item.folderId);
    document.getElementById('routeItemDestInput').value = item.destination || '';
    document.getElementById('routeItemWayInput').value = item.waypoints || '';
    document.getElementById('routeItemMemoInput').value = item.memo || '';
    delBtn.style.display = 'inline-block';
  } else {
    document.getElementById('routeItemModalTitle').textContent = '行き先の追加';
    document.getElementById('routeItemNameInput').value = '';
    sel.value = defaultFolderId == null ? '' : String(defaultFolderId);
    document.getElementById('routeItemDestInput').value = '';
    document.getElementById('routeItemWayInput').value = '';
    document.getElementById('routeItemMemoInput').value = '';
    delBtn.style.display = 'none';
  }
  document.getElementById('routeItemModal').classList.add('active');
}

async function saveRouteItem() {
  const title = document.getElementById('routeItemNameInput').value.trim();
  const dest = document.getElementById('routeItemDestInput').value.trim();
  if (!title || !dest) return;
  const folderVal = document.getElementById('routeItemFolderSelect').value;
  const data = {
    title,
    folderId: folderVal === '' ? null : Number(folderVal),
    destination: dest,
    waypoints: document.getElementById('routeItemWayInput').value.trim(),
    memo: document.getElementById('routeItemMemoInput').value.trim()
  };
  if (editingRouteItemId != null) {
    const item = state.spots.find(x => Number(x.id) === editingRouteItemId);
    if (item) Object.assign(item, data);
  } else {
    const countInFolder = state.spots.filter(i => (i.folderId == null ? null : Number(i.folderId)) === data.folderId).length;
    state.spots.push({
      id: nextNumericId(state.spots),
      ...data,
      sortOrder: countInFolder
    });
  }
  await persist();
  closeModal('routeItemModal');
  if (currentRouteFolderId != null) renderRouteItems(currentRouteFolderId);
  else renderRouteFolders();
}

function deleteRouteItem() {
  if (editingRouteItemId == null) return;
  const targetId = editingRouteItemId;
  const item = state.spots.find(x => Number(x.id) === targetId);
  closeModal('routeItemModal');

  openConfirmDialog({
    type: 'warn',
    icon: '▲',
    title: '行き先の削除',
    bodyHtml: `<div>「${escapeHtml(item ? (item.title || '') : '')}」を削除しますか？</div><div class="dialog-warn-strong">元には戻せません</div>`,
    okLabel: '削除する',
    onConfirm: async () => {
      state.spots = state.spots.filter(i => Number(i.id) !== targetId);
      await persist();
      if (currentRouteFolderId != null) renderRouteItems(currentRouteFolderId);
      else renderRouteFolders();
    }
  });
}

/* =========================================================================
   18. 人名メモ（メンバー一覧）
   ========================================================================= */
let activePersonId = null;

function openPersonListScreen() {
  document.getElementById('menuModal').classList.remove('active');
  renderPersonList();
  document.getElementById('personListScreen').classList.add('active');
  if (history.state && history.state.overlay === 'menu') {
    history.replaceState({ overlay: 'personList' }, '');
  } else {
    pushOverlayState('personList');
  }
}

function closePersonListScreen() {
  closeWithHistory(() => {
    document.getElementById('personListScreen').classList.remove('active');
  });
}

function renderPersonList() {
  const el = document.getElementById('personListContainer');
  if (!el) return;
  const people = [...state.people].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  el.innerHTML = people.map(p => {
    const memoPreview = p.memo ? escapeHtml(p.memo.split('\n')[0]) : '（メモなし）';
    const imgCount = (p.imagesBase64 || []).length;
    const imgBadge = imgCount > 0 ? ` / 画像 ${imgCount}枚` : '';
    return `
      <div class="route-folder-card" onclick="openPersonMemoModal(${p.id})">
        <div class="route-folder-left">
          <span class="route-folder-icon">👤</span>
          <div>
            <div class="route-folder-name">${escapeHtml(p.name)}</div>
            <div class="route-folder-count">${memoPreview}${imgBadge}</div>
          </div>
        </div>
        <span style="color:var(--text-sub); font-size:20px;">›</span>
      </div>
    `;
  }).join('');
}

function openPersonMemoModal(personId) {
  activePersonId = personId;
  const p = state.people.find(x => x.id === personId);
  if (!p) return;
  document.getElementById('personMemoTitle').textContent = p.name;
  document.getElementById('personMemoEdit').value = p.memo || '';
  renderPersonThumbs();
  document.getElementById('personMemoModal').classList.add('active');
  pushOverlayState('personMemo');
}

function closePersonMemoModal() {
  closeWithHistory(() => {
    document.getElementById('personMemoModal').classList.remove('active');
    activePersonId = null;
  });
}

function renderPersonThumbs() {
  const p = state.people.find(x => x.id === activePersonId);
  const imgs = p?.imagesBase64 || [];
  const el = document.getElementById('personThumbs');
  if (!el) return;
  el.style.display = imgs.length ? 'flex' : 'none';
  el.innerHTML = imgs.map((b64, i) => `
    <div style="position:relative; display:inline-block; flex-shrink:0;">
      <img src="data:image/jpeg;base64,${b64}" onclick="openImgViewer('person', ${activePersonId}, ${i})" style="display:block;">
      <button onclick="event.stopPropagation(); deletePersonImage(${i})" style="position:absolute; top:2px; right:2px; width:24px; height:24px; padding:0; border-radius:50%; background:rgba(0,0,0,0.75); color:#fff; border:1px solid #fff; font-size:14px; line-height:1;">×</button>
    </div>
  `).join('');
}

async function deletePersonImage(idx) {
  const p = state.people.find(x => x.id === activePersonId);
  if (!p || !p.imagesBase64) return;
  p.imagesBase64.splice(idx, 1);
  await persist();
  renderPersonThumbs();
  renderPersonList();
}

function handlePersonImages(e) {
  const targetId = activePersonId;
  const p = state.people.find(x => x.id === targetId);
  if (!p) return;
  const files = Array.from(e.target.files || []);
  if (!files.length) return;
  files.forEach(file => {
    const r = new FileReader();
    r.onload = async () => {
      if (!p.imagesBase64) p.imagesBase64 = [];
      p.imagesBase64.push(String(r.result).split(',')[1]);
      await persist();
      if (activePersonId === targetId) renderPersonThumbs();
      renderPersonList();
    };
    r.readAsDataURL(file);
  });
  e.target.value = '';
}

async function savePersonMemo() {
  const p = state.people.find(x => x.id === activePersonId);
  if (!p) return;
  p.memo = document.getElementById('personMemoEdit').value;
  await persist();
  renderPersonList();
  closePersonMemoModal();
}

/* =========================================================================
   19. 順番変更（コース / 人）
   ========================================================================= */
let sortOrderTab = 'jobs';

function openSortOrderScreen() {
  document.getElementById('menuModal').classList.remove('active');
  sortOrderTab = 'jobs';
  setSortOrderTab('jobs');
  document.getElementById('sortOrderScreen').classList.add('active');
  if (history.state && history.state.overlay === 'menu') {
    history.replaceState({ overlay: 'sortOrder' }, '');
  } else {
    pushOverlayState('sortOrder');
  }
}

function closeSortOrderScreen() {
  closeWithHistory(() => {
    document.getElementById('sortOrderScreen').classList.remove('active');
  });
}

function setSortOrderTab(tab) {
  sortOrderTab = tab;
  document.getElementById('sortTabJobs').className = tab === 'jobs' ? 'primary' : '';
  document.getElementById('sortTabPeople').className = tab === 'people' ? 'primary' : '';
  renderSortOrderList();
}

function renderSortOrderList() {
  const el = document.getElementById('sortOrderList');
  if (!el) return;
  const list = (sortOrderTab === 'jobs' ? state.jobs : state.people)
    .slice()
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));

  el.innerHTML = list.map((item, idx) => `
    <div class="route-folder-card" style="padding:12px 16px;">
      <div class="route-folder-name">${escapeHtml(item.name)}</div>
      <div style="display:flex; gap:8px;">
        <button ${idx === 0 ? 'disabled style="opacity:0.3;"' : ''} onclick="moveSortItem(${idx}, -1)">↑</button>
        <button ${idx === list.length - 1 ? 'disabled style="opacity:0.3;"' : ''} onclick="moveSortItem(${idx}, 1)">↓</button>
      </div>
    </div>
  `).join('');
}

async function moveSortItem(idx, dir) {
  const arr = (sortOrderTab === 'jobs' ? state.jobs : state.people)
    .slice()
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const to = idx + dir;
  if (to < 0 || to >= arr.length) return;
  const tmp = arr[idx];
  arr[idx] = arr[to];
  arr[to] = tmp;
  arr.forEach((item, i) => { item.sortOrder = i; });

  if (sortOrderTab === 'jobs') state.jobs = arr;
  else state.people = arr;

  await persist();
  renderSortOrderList();
  renderTable();
}

/* =========================================================================
   20. 2本指ピンチイン・ピンチアウトでの拡大・縮小
   ========================================================================= */
(() => {
  const target = document.getElementById('tableWrap');
  if (!target) return;

  let startDist = 0;
  let startScale = 1.0;
  let isPinching = false;

  const getDistance = (t1, t2) =>
    Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

  target.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      isPinching = true;
      startDist = getDistance(e.touches[0], e.touches[1]);
      startScale = state.settings.tableScale || 1.0;
      // 1本指の長押しドラッグが誤発動しないように解除
      if (typeof longPressTimer !== 'undefined' && longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    }
  }, { passive: true });

  target.addEventListener('touchmove', (e) => {
    if (!isPinching || e.touches.length !== 2) return;
    e.preventDefault(); // ブラウザ側のスクロール・ズームを止める

    const currentDist = getDistance(e.touches[0], e.touches[1]);
    if (startDist <= 0) return;

    const rawScale = startScale * (currentDist / startDist);
    // 範囲を 0.5倍 〜 1.3倍 に制限（changeScale と同じ範囲）
    const nextScale = Math.min(1.3, Math.max(0.5, Number(rawScale.toFixed(2))));

    state.settings.tableScale = nextScale;
    document.documentElement.style.setProperty('--scale', nextScale);
    const scaleBtn = document.getElementById('scaleBtn');
    if (scaleBtn) scaleBtn.textContent = `×${nextScale.toFixed(1)}`;
  }, { passive: false });

  const endPinch = async (e) => {
    if (!isPinching || e.touches.length >= 2) return;
    isPinching = false;
    // 小数第1位で丸めて保存＆表示を更新
    state.settings.tableScale = Number((state.settings.tableScale || 1.0).toFixed(1));
    await persist();
    renderTable();
    if (typeof updateSettingsScaleLabel === 'function') {
      updateSettingsScaleLabel();
    }
  };

  target.addEventListener('touchend', endPinch, { passive: true });
  target.addEventListener('touchcancel', endPinch, { passive: true });
})();

/* =========================================================================
   21. コース名（左端の列）の長押しドラッグ＆ドロップ ＋ 右スワイプで行き先・ルート
   ========================================================================= */
(() => {
  let jobLongPressTimer = null;
  let jobDragState = null;

  document.addEventListener('touchstart', (e) => {
    const td = e.target.closest('#rotTable tbody td.sticky-col');
    if (!td) return;
    if (activeMode === 'fix' || activeMode === 'rename') return;

    const tbody = td.closest('tbody');
    if (!tbody) return;

    const colCells = Array.from(tbody.querySelectorAll('tr td.sticky-col'));
    const fromIdx = colCells.indexOf(td);
    if (fromIdx < 0) return;

    const touch = e.touches[0];
    const startX = touch.clientX;
    const startY = touch.clientY;
    let swipeLocked = false; // 右スワイプ中と確定したフラグ

    // 1. 長押し確定前の監視
    const onEarlyMove = (ev) => {
      if (jobDragState) return;
      const t = ev.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;

      // すでに右スワイプ中と確定している場合：
      // 画面の右端まで指を動かしても、裏の人名表を絶対に動かさない
      if (swipeLocked) {
        ev.preventDefault();
        if (dx >= 45) {
          suppressNextClick = true;
          document.removeEventListener('touchmove', onEarlyMove);
          document.removeEventListener('touchend', onEnd);
          document.removeEventListener('touchcancel', onEnd);
          if (typeof openRouteScreen === 'function') {
            openRouteScreen();
          }
          setTimeout(() => { suppressNextClick = false; }, 250);
        }
        return;
      }

      // まだ方向が未確定の場合：
      // 少しでも右（dx > 8）に動いて、かつ縦ズレより横が大きいなら「右スワイプ」にロック！
      if (dx > 8 && Math.abs(dx) >= Math.abs(dy)) {
        swipeLocked = true;
        clearTimeout(jobLongPressTimer);
        jobLongPressTimer = null;
        ev.preventDefault();
        return;
      }

      // 明確に「縦（上または下）」に 15px 以上動いた時だけ、通常の縦スクロールに譲る
      if (Math.abs(dy) > 15 && Math.abs(dy) > Math.abs(dx)) {
        clearTimeout(jobLongPressTimer);
        jobLongPressTimer = null;
        document.removeEventListener('touchmove', onEarlyMove);
      }
    };

    // 2. 長押し確定後のドラッグ処理（上下並び替え）
    const onDragMove = (ev) => {
      if (!jobDragState) return;
      ev.preventDefault();
      const t = ev.touches[0];

      const deltaY = t.clientY - jobDragState.startY;
      jobDragState.ghost.style.top = `${jobDragState.baseTop + deltaY}px`;

      const ghostCenterY = jobDragState.baseTop + deltaY + jobDragState.cellHeight / 2;
      let closestIdx = jobDragState.fromIdx;
      let minDist = Infinity;

      jobDragState.colCells.forEach((c, idx) => {
        const r = c.getBoundingClientRect();
        const centerY = r.top + r.height / 2;
        const dist = Math.abs(ghostCenterY - centerY);
        if (dist < minDist) {
          minDist = dist;
          closestIdx = idx;
        }
      });

      if (closestIdx !== jobDragState.targetIdx) {
        jobDragState.colCells.forEach(c => c.classList.remove('drop-job-target'));
        jobDragState.targetIdx = closestIdx;

        if (closestIdx !== jobDragState.fromIdx) {
          const targetCell = jobDragState.colCells[closestIdx];
          targetCell.classList.add('drop-job-target');
          jobDragState.sourceCell.textContent = targetCell.textContent;
        } else {
          jobDragState.sourceCell.textContent = jobDragState.ghost.textContent;
        }
      }
    };

    const onEnd = async () => {
      clearTimeout(jobLongPressTimer);
      jobLongPressTimer = null;
      document.removeEventListener('touchmove', onEarlyMove);
      document.removeEventListener('touchmove', onDragMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);

      if (jobDragState) {
        suppressNextClick = true;
        const { fromIdx, targetIdx, colCells, sourceCell, ghost } = jobDragState;

        if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
        sourceCell.classList.remove('dragging-job-source');
        sourceCell.textContent = ghost.textContent;
        colCells.forEach(c => c.classList.remove('drop-job-target'));
        jobDragState = null;

        if (targetIdx !== fromIdx) {
          const jobs = [...state.jobs].sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
          const [moved] = jobs.splice(fromIdx, 1);
          jobs.splice(targetIdx, 0, moved);
          jobs.forEach((j, i) => { j.sortOrder = i; });
          state.jobs = jobs;
          await persist();
          renderTable();
        }
        setTimeout(() => { suppressNextClick = false; }, 120);
      }
    };

    jobLongPressTimer = setTimeout(() => {
      document.removeEventListener('touchmove', onEarlyMove);
      document.addEventListener('touchmove', onDragMove, { passive: false });

      const rect = td.getBoundingClientRect();
      const ghost = document.createElement('div');
      ghost.className = 'job-drag-ghost';
      ghost.textContent = td.textContent;
      ghost.style.width = `${rect.width}px`;
      ghost.style.height = `${rect.height}px`;
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${rect.top}px`;
      document.body.appendChild(ghost);

      td.classList.add('dragging-job-source');

      jobDragState = {
        fromIdx,
        targetIdx: fromIdx,
        startY,
        baseTop: rect.top,
        cellHeight: rect.height,
        colCells,
        sourceCell: td,
        ghost
      };

      if (navigator.vibrate) navigator.vibrate(40);
    }, 450);

    document.addEventListener('touchmove', onEarlyMove, { passive: false });
    document.addEventListener('touchend', onEnd);
    document.addEventListener('touchcancel', onEnd);
  }, { passive: true });
})();

