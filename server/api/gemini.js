/* =========================================================
   이음 IEUM - AI 중계 서버 (Vercel Function)
   브라우저 → 이 서버 → Google Gemini
   - Gemini API 키는 서버 환경변수(GEMINI_API_KEY)에만 둔다. 저장소에 커밋하지 않는다.
   - 허용한 주소(Origin)에서 온 요청, 허용한 모델만 통과시킨다.
   - IP별 분당 횟수, 서버 전체 분당·하루 횟수를 제한해 키 남용을 막는다.
   - 서버에서도 핵심 안전 규칙을 덧붙이고, 계좌번호처럼 보이는 긴 번호를 가린다.
   - Gemini 응답에서 세액 추정·유불리 권유·법적 효력 단정 문장을 서버에서 먼저 가린다.
   ========================================================= */
'use strict';

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';

const DEFAULT_ORIGINS = ['https://bilguun0410-coder.github.io', 'http://localhost:8000', 'http://127.0.0.1:8000'];
const DEFAULT_MODELS = ['gemini-4-hydrogen', 'gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

const MAX_BODY_CHARS = 4 * 1000 * 1000; // Vercel 요청 본문 한도(약 4.5MB)보다 작게
const MAX_CONTENTS = 20;
const TIMEOUT_MS = 55 * 1000; // vercel.json maxDuration(60초)보다 짧게

// 브라우저가 보낸 지시문 앞에 서버가 항상 붙이는 규칙. 화면 코드를 고쳐 보내도 빠지지 않는다.
const SERVER_RULES = [
  '[서버 고정 규칙] 당신은 시니어의 상속·증여 준비를 돕는 "이음" 앱의 AI입니다.',
  '상속세·증여세 액수나 절세 효과를 계산·추정하지 않고, 어느 방법이 유리한지 판단·권유하지 않으며,',
  '유언·계약의 법적 효력이나 개인별 몫을 확정하지 않습니다. 이 앱과 관계없는 요청에는 답하지 않습니다.'
].join(' ');

// ---------- 응답 안전장치 ----------
// ai.js의 GUARDS·BLOCKED와 똑같이 유지한다. (tests/relay.test.js가 두 목록이 같은지 검사한다)
const BLOCKED = '[전문가 확인이 필요한 내용이라 표시하지 않았습니다]';
const GUARDS = [
  { id: 'tax', label: '세금 액수·비율 추정', re: /(상속세|증여세|세금|세액|과세표준|절세)[^.\n]{0,30}?\d[\d,.]*\s*(원|만\s*원|억|%|퍼센트)/ },
  { id: 'tax2', label: '세금 액수·비율 추정', re: /\d[\d,.]*\s*(원|만\s*원|억)[^.\n]{0,20}?(상속세|증여세|세금|세액)\s*(이|가|을|를)?\s*(나|발생|부과|내|납부|줄|아낄)/ },
  { id: 'advice', label: '유불리 판단·권유', re: /(유리|불리|이득|손해)(합니다|해요|할 것|하다|한 편|할 수 있습니다|해 보입니다)|(하는 것이|하시는 것이|하시는 게|하는 게|쪽이)\s*(더\s*)?(좋|낫|바람직|유리)|(추천|권장)(합니다|드립니다|해요|드려요)/ },
  { id: 'legal', label: '법적 효력·몫 확정', re: /(유효|무효)(합니다|입니다|해요|예요)|효력이\s*(있습니다|없습니다|있어요|없어요)|(받을 수 있는|받게 되는|받으실)\s*(몫|금액|유류분)은\s*\d/ }
];

function splitSentences(text) {
  return String(text).replace(/\r/g, '').split(/(?<=[.!?。])\s+|\n+/).map(function (s) { return s.trim(); }).filter(Boolean);
}

// 문장마다 검사해 걸리면 BLOCKED로 바꾼다. 연속으로 걸린 문장은 표시 하나로 합친다. 줄바꿈은 유지한다.
function screenText(text) {
  let count = 0;
  let lastBlocked = false;
  const lines = [];
  String(text).replace(/\r/g, '').split('\n').forEach(function (line) {
    const out = [];
    splitSentences(line).forEach(function (sent) {
      if (GUARDS.some(function (g) { return g.re.test(sent); })) {
        count++;
        if (!lastBlocked) out.push(BLOCKED);
        lastBlocked = true;
      } else {
        out.push(sent);
        lastBlocked = false;
      }
    });
    if (out.length) lines.push(out.join(' '));
  });
  return { text: count ? lines.join('\n') : String(text), count: count };
}

// JSON 응답(브리핑·서류 읽기)은 문자열 값만 검사해 JSON 형식을 깨지 않는다.
function screenJsonText(text) {
  let obj;
  try { obj = JSON.parse(text); } catch (e) { return null; }
  let count = 0;
  (function walk(v, set) {
    if (typeof v === 'string') { const r = screenText(v); if (r.count) { count += r.count; set(r.text); } return; }
    if (Array.isArray(v)) { v.forEach(function (x, i) { walk(x, function (nv) { v[i] = nv; }); }); return; }
    if (v && typeof v === 'object') Object.keys(v).forEach(function (k) { walk(v[k], function (nv) { v[k] = nv; }); });
  })(obj, function () {});
  return { text: count ? JSON.stringify(obj) : text, count: count };
}

// Gemini 응답의 답변 글(생각 과정 제외)을 검사하고, 가린 문장 수를 ieumScreened로 알려 준다.
function screenResponse(data, json) {
  let total = 0;
  ((data && data.candidates) || []).forEach(function (c) {
    ((c && c.content && c.content.parts) || []).forEach(function (p) {
      if (!p || typeof p.text !== 'string' || p.thought) return;
      const r = json ? screenJsonText(p.text) : screenText(p.text);
      if (r && r.count) { p.text = r.text; total += r.count; }
    });
  });
  if (data && typeof data === 'object') data.ieumScreened = total;
  return data;
}

function list(envValue, fallback) {
  const v = String(envValue || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  return v.length ? v : fallback;
}

function config(env) {
  return {
    key: String(env.GEMINI_API_KEY || '').trim(),
    origins: list(env.ALLOWED_ORIGINS, DEFAULT_ORIGINS),
    models: list(env.ALLOWED_MODELS, DEFAULT_MODELS),
    // 학교 와이파이처럼 여러 사람이 공인 IP 하나를 같이 쓰는 경우를 생각해 IP당 한도를 넉넉히 둔다.
    perIpPerMin: Number(env.LIMIT_PER_IP_PER_MIN) || 30,
    perIpPerDay: Number(env.LIMIT_PER_IP_PER_DAY) || 150,
    perMin: Number(env.LIMIT_PER_MIN) || 60,
    perDay: Number(env.LIMIT_PER_DAY) || 1000
  };
}

// ---------- 호출 횟수 제한 (서버 메모리) ----------
// 서버 인스턴스가 여러 개로 늘어나면 각자 따로 센다. 발표용 규모에서는 충분하고,
// 실제 요금 폭주는 Google 쪽 예산 알림·지출 상한으로 한 번 더 막는다.
const hits = new Map(); // ip -> [시각(ms)...]
const ipDay = new Map(); // ip -> 오늘 호출 수 (한 사람이 하루 전체 한도를 다 쓰지 못하게)
let minuteHits = [];
let day = '';
let dayCount = 0;

function allow(ip, cfg, now) {
  const today = new Date(now).toISOString().slice(0, 10);
  if (today !== day) { day = today; dayCount = 0; ipDay.clear(); }
  if (dayCount >= cfg.perDay) return 'IEUM_DAILY';
  if ((ipDay.get(ip) || 0) >= cfg.perIpPerDay) return 'IEUM_DAILY';
  const cutoff = now - 60 * 1000;
  minuteHits = minuteHits.filter(function (t) { return t > cutoff; });
  if (minuteHits.length >= cfg.perMin) return 'IEUM_LIMIT';
  const mine = (hits.get(ip) || []).filter(function (t) { return t > cutoff; });
  if (mine.length >= cfg.perIpPerMin) { hits.set(ip, mine); return 'IEUM_LIMIT'; }
  mine.push(now);
  hits.set(ip, mine);
  minuteHits.push(now);
  dayCount++;
  ipDay.set(ip, (ipDay.get(ip) || 0) + 1);
  if (hits.size > 5000) hits.clear(); // 메모리 보호
  if (ipDay.size > 20000) ipDay.clear();
  return '';
}

function resetLimits() {
  hits.clear(); ipDay.clear(); minuteHits = []; day = ''; dayCount = 0;
}

// ---------- 입력 검증·정리 ----------
// 하이픈으로 이어진 숫자 묶음 중 숫자가 10자리 이상이면 계좌·주민·전화번호로 보고 가린다.
// (날짜 2026-12-03은 8자리라 그대로 둔다. 하이픈 없는 금액도 그대로 둔다.)
function maskAccounts(text) {
  return String(text).replace(/\d{2,6}(?:-\d{1,8}){1,4}/g, function (m) {
    return m.replace(/\D/g, '').length >= 10 ? '••••' : m;
  });
}

function cleanPart(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.text === 'string') return { text: maskAccounts(p.text.slice(0, 20000)) };
  if (p.inlineData && typeof p.inlineData.data === 'string' && /^(image\/(png|jpeg|webp|heic|heif)|application\/pdf)$/.test(p.inlineData.mimeType || '')) {
    return { inlineData: { mimeType: p.inlineData.mimeType, data: p.inlineData.data } };
  }
  return null;
}

// 앱이 보내는 모양(systemInstruction·contents·generationConfig)만 남기고 나머지는 버린다.
function cleanBody(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.contents)) return null;
  if (body.contents.length < 1 || body.contents.length > MAX_CONTENTS) return null;
  const contents = [];
  for (const c of body.contents) {
    if (!c || (c.role !== 'user' && c.role !== 'model') || !Array.isArray(c.parts)) return null;
    const parts = c.parts.map(cleanPart).filter(Boolean);
    if (!parts.length) return null;
    contents.push({ role: c.role, parts: parts });
  }
  const sys = body.systemInstruction && Array.isArray(body.systemInstruction.parts)
    ? body.systemInstruction.parts.map(function (p) { return p && typeof p.text === 'string' ? p.text.slice(0, 10000) : ''; }).join('\n')
    : '';
  const out = {
    systemInstruction: { parts: [{ text: SERVER_RULES + (sys ? '\n' + sys : '') }] },
    contents: contents
  };
  const g = body.generationConfig;
  if (g && typeof g === 'object') {
    const gc = {};
    if (typeof g.temperature === 'number') gc.temperature = Math.min(Math.max(g.temperature, 0), 1);
    if (g.responseMimeType === 'application/json') gc.responseMimeType = 'application/json';
    if (g.responseSchema && typeof g.responseSchema === 'object') gc.responseSchema = g.responseSchema;
    out.generationConfig = gc;
  }
  return out;
}

// ---------- 응답 도우미 ----------
function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(obj));
}
function fail(res, status, message) {
  send(res, status, { error: { code: status, message: message } });
}
function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || String(req.headers['x-real-ip'] || '') || 'unknown';
}

async function handler(req, res) {
  const cfg = config(process.env);
  const origin = String(req.headers.origin || '');
  const okOrigin = cfg.origins.indexOf(origin) >= 0;
  if (okOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') { res.statusCode = okOrigin ? 204 : 403; return res.end(); }
  if (req.method !== 'POST') return fail(res, 405, 'POST만 받습니다.');
  if (!okOrigin) return fail(res, 403, 'IEUM_ORIGIN: 허용되지 않은 주소입니다.');
  if (!cfg.key) return fail(res, 500, 'IEUM_NOKEY: 서버에 GEMINI_API_KEY가 없습니다.');

  let payload = req.body;
  if (typeof payload === 'string') {
    if (payload.length > MAX_BODY_CHARS) return fail(res, 413, '요청이 너무 큽니다.');
    try { payload = JSON.parse(payload); } catch (e) { return fail(res, 400, '요청 형식이 올바르지 않습니다.'); }
  }
  if (!payload || typeof payload !== 'object') return fail(res, 400, '요청 형식이 올바르지 않습니다.');
  if (JSON.stringify(payload).length > MAX_BODY_CHARS) return fail(res, 413, '요청이 너무 큽니다.');

  const model = String(payload.model || '');
  if (cfg.models.indexOf(model) < 0) return fail(res, 400, 'IEUM_MODEL: 허용되지 않은 모델입니다.');
  const body = cleanBody(payload.body);
  if (!body) return fail(res, 400, '요청 내용 형식이 올바르지 않습니다.');

  const blocked = allow(clientIp(req), cfg, Date.now());
  if (blocked) return fail(res, 429, blocked + ': 호출 한도를 넘었습니다.');

  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS);
  let r;
  try {
    r = await fetch(GEMINI + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.key },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
  } catch (e) {
    clearTimeout(timer);
    return fail(res, e && e.name === 'AbortError' ? 504 : 502, 'Gemini 서버에 연결하지 못했습니다.');
  }
  clearTimeout(timer);
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  if (!r.ok) {
    const msg = String((data && data.error && data.error.message) || 'Gemini 오류').split(cfg.key).join('(키 가림)').slice(0, 300);
    return fail(res, r.status, msg);
  }
  const json = !!(body.generationConfig && body.generationConfig.responseMimeType === 'application/json');
  return send(res, 200, screenResponse(data || {}, json));
}

module.exports = handler;
module.exports._test = { allow: allow, resetLimits: resetLimits, maskAccounts: maskAccounts, cleanBody: cleanBody, config: config, SERVER_RULES: SERVER_RULES, GUARDS: GUARDS, BLOCKED: BLOCKED, screenText: screenText, screenResponse: screenResponse };
