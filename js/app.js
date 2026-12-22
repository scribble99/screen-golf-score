let allGames = [];
let lastResult = null;
// readOnly = viewer device (no GitHub token): shows data/games.json from the
// repo, never touches the local DB. Owner device (token saved) uses the local
// DB and publishes every change.
let readOnly = false;
let remoteGames = [];
let githubToken = '';
let publishChain = Promise.resolve();

async function init() {
  githubToken = await GolfDB.getSetting('githubToken', '');
  if (!githubToken) {
    const published = await fetchPublishedGames();
    if (published) {
      readOnly = true;
      remoteGames = published;
    }
  }
  if (!readOnly) {
    await GolfDB.seedIfEmpty(SEED_GAMES);
    await migrateSeedFields();
  }
  const displayNames = await GolfDB.getSetting('displayNames', {});
  setPlayerDisplayNames(displayNames);

  applyReadOnlyUI();
  await reloadGames();
  buildScoreInputs();
  wireTabs();
  wireForm();
  wireOcr();
  wireSettings();
  if (!readOnly) {
    await consumePendingShare();
    if (githubToken && (await GolfDB.getSetting('publishDirty', false))) publishInBackground();
  }
}

function getGames() {
  return readOnly ? Promise.resolve(remoteGames) : GolfDB.getAllGames();
}

function applyReadOnlyUI() {
  document.querySelector('.tab-btn[data-tab="add"]').style.display = readOnly ? 'none' : '';
  document.getElementById('backupCard').style.display = readOnly ? 'none' : '';
  document.getElementById('readOnlyBanner').style.display = readOnly ? '' : 'none';
}

function setSyncStatus(text, isError = false) {
  const el = document.getElementById('syncStatus');
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.style.display = text ? '' : 'none';
}

// Pushes the current local games to GitHub. Calls are chained so rapid
// edits never race on the file's sha; a failed/offline publish leaves a
// "dirty" flag so it's retried on the next app launch or save.
function publishInBackground() {
  if (!githubToken) return;
  publishChain = publishChain.then(async () => {
    await GolfDB.setSetting('publishDirty', true);
    setSyncStatus('GitHub에 게시 중...');
    try {
      await publishGamesToGithub(githubToken, await GolfDB.getAllGames());
      await GolfDB.setSetting('publishDirty', false);
      setSyncStatus('게시 완료 — 1~2분 뒤 공유 링크에 반영됩니다.');
      setTimeout(() => setSyncStatus(''), 8000);
    } catch (err) {
      console.error(err);
      setSyncStatus('게시 실패: ' + err.message + ' (다음 저장/실행 때 다시 시도합니다)', true);
    }
  });
  return publishChain;
}

// seedIfEmpty only runs once (when the DB is empty), so anyone who had
// already installed the app before a field (e.g. 전장/yardage) was added to
// SEED_GAMES would never get it. This fills in just that missing field on
// already-seeded games, matched by (date, course) — it never touches a
// field the user has actually filled in.
async function migrateSeedFields() {
  const games = await GolfDB.getAllGames();
  const seedByKey = new Map(SEED_GAMES.map((g) => [`${g.date}|${g.course}`, g]));
  for (const g of games) {
    const seed = seedByKey.get(`${g.date}|${g.course}`);
    if (seed && seed.yardage && !g.yardage) {
      await GolfDB.updateGame({ ...g, yardage: seed.yardage });
    }
  }
}

async function reloadGames() {
  allGames = await getGames();
  lastResult = computeStats(allGames);
  renderStats(lastResult);
  renderCourseList();
  renderGameList();
  renderGap(lastResult);
  renderRecommend(lastResult);
}

function wireTabs() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });
}

function switchTab(name) {
  document.querySelector(`.tab-btn[data-tab="${name}"]`).click();
}

// Some Android keyboards (notably Samsung Keyboard) don't show a "-" key on
// the numeric keypad that type="number" triggers, making negative scores
// impossible to type directly. To work around that, each score input is
// paired with an explicit sign-toggle button: the number field only ever
// holds a non-negative magnitude, and the button tracks +/- separately.
function buildScoreInputs() {
  const container = document.getElementById('scoreInputs');
  container.innerHTML = '';
  PLAYERS.forEach((p) => {
    const wrap = document.createElement('label');
    wrap.textContent = `${playerName(p.id)} 스코어(파 대비)`;
    const row = document.createElement('div');
    row.className = 'score-input-row';

    const signBtn = document.createElement('button');
    signBtn.type = 'button';
    signBtn.className = 'sign-toggle-btn';
    signBtn.id = `sign_${p.id}`;
    signBtn.dataset.negative = 'false';
    signBtn.textContent = '+';
    signBtn.setAttribute('aria-label', '부호 전환(+/-)');
    signBtn.addEventListener('click', () => {
      const negative = signBtn.dataset.negative !== 'true';
      signBtn.dataset.negative = String(negative);
      signBtn.textContent = negative ? '-' : '+';
      signBtn.classList.toggle('negative', negative);
    });

    const input = document.createElement('input');
    input.type = 'number';
    input.id = `score_${p.id}`;
    input.min = '0';
    input.inputMode = 'numeric';
    input.required = true;
    input.placeholder = '예: 3';

    row.appendChild(signBtn);
    row.appendChild(input);
    wrap.appendChild(row);
    container.appendChild(wrap);
  });
}

// Sets a score input + its sign toggle from a signed value (used when
// loading an existing game for edit/OCR-fill, or resetting the form).
function setScoreInputValue(playerId, value) {
  const input = document.getElementById(`score_${playerId}`);
  const signBtn = document.getElementById(`sign_${playerId}`);
  if (value === null || value === undefined || value === '') {
    input.value = '';
    signBtn.dataset.negative = 'false';
    signBtn.textContent = '+';
    signBtn.classList.remove('negative');
    return;
  }
  const num = Number(value);
  const negative = num < 0;
  input.value = Math.abs(num);
  signBtn.dataset.negative = String(negative);
  signBtn.textContent = negative ? '-' : '+';
  signBtn.classList.toggle('negative', negative);
}

function readScoreInputValue(playerId) {
  const input = document.getElementById(`score_${playerId}`);
  const signBtn = document.getElementById(`sign_${playerId}`);
  const magnitude = Math.abs(parseInt(input.value, 10));
  return signBtn.dataset.negative === 'true' ? -magnitude : magnitude;
}

function renderStats(result) {
  const container = document.getElementById('statsContainer');
  if (!result.totalGames) {
    container.innerHTML = '<p>등록된 경기가 없습니다.</p>';
    return;
  }
  const { names, rows } = buildRows(result, { signed: false });
  let html = '<table class="stats-table"><thead><tr><th></th>';
  names.forEach((n) => (html += `<th>${n}</th>`));
  html += '</tr></thead><tbody>';
  rows.forEach((row) => {
    const label = row.label.replace(/\n/g, '<br>');
    if (row.type === 'section') {
      html += `<tr class="section-row"><td colspan="4">${label}</td></tr>`;
    } else {
      const rowClass = row.type === 'highlight' ? ' class="highlight-row"' : '';
      html += `<tr${rowClass}><td class="row-label">${label}</td>`;
      row.values.forEach((v) => (html += `<td>${v}</td>`));
      html += '</tr>';
    }
  });
  html += '</tbody></table>';
  container.innerHTML = html;
}

function renderCourseList() {
  const datalist = document.getElementById('courseList');
  const courses = [...new Set(allGames.map((g) => g.course))].sort();
  datalist.innerHTML = courses.map((c) => `<option value="${c}">`).join('');
  setKnownCourses(courses);
}

function renderGameList() {
  const container = document.getElementById('gameListContainer');
  if (!allGames.length) {
    container.innerHTML = '<p>등록된 경기가 없습니다.</p>';
    return;
  }
  const sorted = [...allGames].sort((a, b) => (a.date < b.date ? 1 : -1));
  let html = '<table class="list-table"><thead><tr><th>날짜</th><th>구장</th><th>전장(m)</th>';
  PLAYERS.forEach((p) => (html += `<th>${playerName(p.id)}</th>`));
  html += '<th></th></tr></thead><tbody>';
  sorted.forEach((g) => {
    html += `<tr><td>${g.date}</td><td>${g.course}</td><td>${g.yardage ? g.yardage.toLocaleString('ko-KR') : '-'}</td>`;
    PLAYERS.forEach((p) => (html += `<td>${fmtScore(g.scores[p.id])}</td>`));
    html += readOnly
      ? '<td></td></tr>'
      : `<td class="row-actions">
      <button data-action="edit" data-id="${g.id}">수정</button>
      <button data-action="delete" data-id="${g.id}">삭제</button>
    </td></tr>`;
  });
  html += '</tbody></table>';
  container.innerHTML = html;

  container.querySelectorAll('button[data-action="edit"]').forEach((btn) => {
    btn.addEventListener('click', () => startEditGame(parseInt(btn.dataset.id, 10)));
  });
  container.querySelectorAll('button[data-action="delete"]').forEach((btn) => {
    btn.addEventListener('click', () => deleteGame(parseInt(btn.dataset.id, 10)));
  });
}

function renderGap(result) {
  const container = document.getElementById('gapContainer');
  if (!result.totalGames) {
    container.innerHTML = '<p>등록된 경기가 없습니다.</p>';
    return;
  }
  const gaps = computeHandicapGaps(result.stats);
  let html = '<table class="list-table"><thead><tr><th>선수</th><th>핸디</th></tr></thead><tbody>';
  PLAYER_IDS.forEach((p) => {
    const h = round1(result.stats[p].handicap);
    html += `<tr><td>${playerName(p)}</td><td>${h === null ? '-' : fmtScore(h)}</td></tr>`;
  });
  html += '</tbody></table><br>';
  html += '<table class="list-table"><thead><tr><th>대결</th><th>핸디 격차</th></tr></thead><tbody>';
  gaps.forEach((g) => {
    html += `<tr><td>${g.label}</td><td>${g.gap === null ? '-' : g.gap.toFixed(1)}</td></tr>`;
  });
  html += '</tbody></table>';
  container.innerHTML = html;
}

function renderRecommend(result) {
  const container = document.getElementById('recommendContainer');
  if (!result.totalGames) {
    container.innerHTML = '<p>등록된 경기가 없습니다.</p>';
    return;
  }
  const recs = computeCourseRecommendations(result.timeline, 'park', 20);
  if (!recs.length) {
    container.innerHTML = '<p>박프로장난아의 핸디가 집계된 경기가 아직 없습니다.</p>';
    return;
  }
  let html = '<table class="list-table"><thead><tr><th>순위</th><th>구장</th><th>방문</th><th>평균<br>핸디대비</th><th>평균<br>절대스코어</th><th>평균<br>격차</th><th>평균<br>전장(m)</th></tr></thead><tbody>';
  recs.forEach((r, i) => {
    html += `<tr>
      <td>${i + 1}</td>
      <td class="row-label">${r.course}</td>
      <td>${r.games}</td>
      <td>${fmtNum(r.avgAdjusted, 1)}</td>
      <td>${fmtNum(r.avgRaw, 1)}</td>
      <td>${fmtNum(r.avgMargin, 1)}</td>
      <td>${r.avgYardage ? Math.round(r.avgYardage).toLocaleString('ko-KR') : '-'}</td>
    </tr>`;
  });
  html += '</tbody></table>';
  container.innerHTML = html;
}

function startEditGame(id) {
  const game = allGames.find((g) => g.id === id);
  if (!game) return;
  document.getElementById('f_editId').value = id;
  document.getElementById('f_date').value = game.date;
  document.getElementById('f_course').value = game.course;
  document.getElementById('f_yardage').value = game.yardage || '';
  PLAYERS.forEach((p) => setScoreInputValue(p.id, game.scores[p.id]));
  document.getElementById('cancelEditBtn').style.display = '';
  switchTab('add');
}

async function deleteGame(id) {
  if (!confirm('이 경기 기록을 삭제할까요?')) return;
  await GolfDB.deleteGame(id);
  await reloadGames();
  publishInBackground();
}

function wireForm() {
  const form = document.getElementById('gameForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('f_editId').value;
    const scores = {};
    PLAYERS.forEach((p) => {
      scores[p.id] = readScoreInputValue(p.id);
    });
    const yardageVal = document.getElementById('f_yardage').value;
    const game = {
      date: document.getElementById('f_date').value,
      course: document.getElementById('f_course').value.trim(),
      yardage: yardageVal ? parseInt(yardageVal, 10) : null,
      scores,
    };
    if (id) {
      game.id = parseInt(id, 10);
      await GolfDB.updateGame(game);
    } else {
      await GolfDB.addGame(game);
    }
    form.reset();
    PLAYERS.forEach((p) => setScoreInputValue(p.id, ''));
    document.getElementById('f_editId').value = '';
    document.getElementById('cancelEditBtn').style.display = 'none';
    document.getElementById('ocrStatus').textContent = '';
    await reloadGames();
    switchTab('stats');
    publishInBackground();
  });

  document.getElementById('cancelEditBtn').addEventListener('click', () => {
    form.reset();
    PLAYERS.forEach((p) => setScoreInputValue(p.id, ''));
    document.getElementById('f_editId').value = '';
    document.getElementById('cancelEditBtn').style.display = 'none';
  });
}

function wireOcr() {
  document.getElementById('ocrFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file) await runOcrAndFill(file);
  });

  document.getElementById('saveImageBtn').addEventListener('click', async () => {
    if (!lastResult) return;
    const btn = document.getElementById('saveImageBtn');
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = '이미지 생성 중...';
    try {
      await saveResultsImage(lastResult);
      alert('이미지가 저장되었습니다. (갤러리 또는 다운로드 폴더 확인)');
    } catch (err) {
      console.error(err);
      alert('이미지 저장에 실패했습니다: ' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  document.getElementById('shareBtn').addEventListener('click', async () => {
    if (!lastResult) return;
    const btn = document.getElementById('shareBtn');
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = '이미지 생성 중...';
    try {
      await shareResults(lastResult);
    } catch (err) {
      console.error(err);
      alert('공유에 실패했습니다: ' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });
}

async function runOcrAndFill(imageSource) {
  const status = document.getElementById('ocrStatus');
  status.textContent = '이미지 분석 중... 0%';
  try {
    const parsed = await recognizeGolfZoneCapture(imageSource, (pct) => {
      status.textContent = `이미지 분석 중... ${pct}%`;
    });
    if (parsed.date) document.getElementById('f_date').value = parsed.date;
    if (parsed.course) document.getElementById('f_course').value = parsed.course;
    if (parsed.yardage) document.getElementById('f_yardage').value = parsed.yardage;
    PLAYERS.forEach((p) => {
      if (parsed.scores[p.id] !== undefined) {
        setScoreInputValue(p.id, parsed.scores[p.id]);
      }
    });
    status.textContent = '인식 완료. 값을 확인한 뒤 저장하세요.';
  } catch (err) {
    console.error(err);
    status.textContent = '인식 실패: ' + err.message + ' (직접 입력해주세요)';
  }
}

async function consumePendingShare() {
  const pending = await GolfDB.getPendingShare();
  if (!pending) return;
  await GolfDB.clearPendingShare();
  switchTab('add');
  await runOcrAndFill(pending.blob);
}

function wireSettings() {
  const container = document.getElementById('displayNameInputs');
  GolfDB.getSetting('displayNames', {}).then((names) => {
    container.innerHTML = '';
    PLAYERS.forEach((p) => {
      const wrap = document.createElement('label');
      wrap.textContent = `${p.name} →`;
      const input = document.createElement('input');
      input.type = 'text';
      input.id = `dispname_${p.id}`;
      input.placeholder = p.name;
      input.value = names[p.id] || '';
      wrap.appendChild(input);
      container.appendChild(wrap);
    });
  });

  document.getElementById('saveDisplayNamesBtn').addEventListener('click', async () => {
    const names = {};
    PLAYERS.forEach((p) => {
      const v = document.getElementById(`dispname_${p.id}`).value.trim();
      if (v) names[p.id] = v;
    });
    await GolfDB.setSetting('displayNames', names);
    setPlayerDisplayNames(names);
    buildScoreInputs();
    await reloadGames();
    alert('저장했습니다.');
  });

  document.getElementById('exportBtn').addEventListener('click', async () => {
    const games = await GolfDB.getAllGames();
    const displayNames = await GolfDB.getSetting('displayNames', {});
    const payload = JSON.stringify({ games, displayNames }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `golf-score-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });

  document.getElementById('importBtn').addEventListener('click', () => {
    document.getElementById('importFileInput').click();
  });

  document.getElementById('importFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (!confirm('가져오기를 하면 현재 저장된 모든 경기 기록이 백업 파일 내용으로 대체됩니다. 계속할까요?')) {
      e.target.value = '';
      return;
    }
    const text = await file.text();
    const data = JSON.parse(text);
    const existing = await GolfDB.getAllGames();
    for (const g of existing) await GolfDB.deleteGame(g.id);
    for (const g of data.games) {
      const { id, ...rest } = g;
      await GolfDB.addGame(rest);
    }
    if (data.displayNames) {
      await GolfDB.setSetting('displayNames', data.displayNames);
      setPlayerDisplayNames(data.displayNames);
    }
    e.target.value = '';
    await reloadGames();
    publishInBackground();
    alert('가져오기를 완료했습니다.');
  });

  // --- GitHub 게시 설정 ---
  const tokenInput = document.getElementById('githubTokenInput');
  const tokenState = document.getElementById('githubTokenState');
  tokenState.textContent = githubToken
    ? '게시 켜짐: 경기를 저장/수정/삭제하면 자동으로 GitHub에 게시됩니다.'
    : '게시 꺼짐: 토큰을 저장하면 이 기기가 "관리자 기기"가 됩니다.';
  document.getElementById('publishNowBtn').style.display = githubToken ? '' : 'none';
  document.getElementById('removeTokenBtn').style.display = githubToken ? '' : 'none';

  document.getElementById('saveTokenBtn').addEventListener('click', async () => {
    const token = tokenInput.value.trim();
    if (!token) return;
    await GolfDB.setSetting('githubToken', token);
    // The owner device's local DB becomes the source of truth, so make sure
    // it gets published right after the reload.
    await GolfDB.setSetting('publishDirty', true);
    alert('토큰을 저장했습니다. 앱을 다시 불러옵니다.');
    location.reload();
  });

  document.getElementById('removeTokenBtn').addEventListener('click', async () => {
    if (!confirm('토큰을 삭제하면 이 기기에서는 더 이상 게시되지 않습니다. 계속할까요?')) return;
    await GolfDB.setSetting('githubToken', '');
    location.reload();
  });

  document.getElementById('publishNowBtn').addEventListener('click', async () => {
    await publishInBackground();
  });
}

init();
