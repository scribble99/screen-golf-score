/* Publishes the game list to the GitHub repo (data/games.json) so anyone
   opening the shared link sees the latest results. GitHub Pages then
   redeploys automatically (~1 min).

   - Owner device: has a GitHub token saved (설정 탭) → its local DB is the
     source of truth and every add/edit/delete is pushed to the repo.
   - Everyone else: no token → the app just reads data/games.json (read-only).

   Only the games are published — never displayNames or the token. */

const PUBLISH_REPO = 'scribble99/screen-golf-score';
const PUBLISH_PATH = 'data/games.json';

async function fetchPublishedGames() {
  try {
    const res = await fetch(`${PUBLISH_PATH}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.games) ? data.games : null;
  } catch (err) {
    return null;
  }
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function githubError(res, prefix) {
  let detail = '';
  try {
    detail = (await res.json()).message || '';
  } catch (e) {}
  if (res.status === 401) return new Error('토큰이 올바르지 않거나 만료되었습니다. (401)');
  if (res.status === 403 || res.status === 404) {
    return new Error(`${prefix}: 토큰 권한을 확인하세요. 저장소 "Contents" 읽기/쓰기 권한이 필요합니다. (${res.status})`);
  }
  return new Error(`${prefix}: ${detail || res.status}`);
}

async function publishGamesToGithub(token, games) {
  const api = `https://api.github.com/repos/${PUBLISH_REPO}/contents/${PUBLISH_PATH}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const sorted = [...games].sort((a, b) => (a.date === b.date ? (a.id || 0) - (b.id || 0) : a.date < b.date ? -1 : 1));
  const content = utf8ToBase64(JSON.stringify({ games: sorted }, null, 2) + '\n');

  // A 409/422 means the file's sha changed between our GET and PUT; re-read and retry once.
  for (let attempt = 0; attempt < 2; attempt++) {
    let sha;
    const getRes = await fetch(api, { headers, cache: 'no-store' });
    if (getRes.status === 200) sha = (await getRes.json()).sha;
    else if (getRes.status !== 404) throw await githubError(getRes, '현재 파일 조회 실패');

    const putRes = await fetch(api, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '경기 기록 업데이트', content, sha }),
    });
    if (putRes.ok) return;
    if ((putRes.status === 409 || putRes.status === 422) && attempt === 0) continue;
    throw await githubError(putRes, '게시 실패');
  }
}
