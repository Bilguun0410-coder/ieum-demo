const test = require('node:test');
const assert = require('node:assert/strict');
const handler = require('../server/api/gemini.js');
const T = handler._test;
const A = require('../ai.js');

const ORIGIN = 'https://bilguun0410-coder.github.io';

function fakeRes() {
  const r = { statusCode: 200, headers: {}, body: '' };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.end = (b) => { r.body = b || ''; r.json = r.body ? JSON.parse(r.body) : null; };
  return r;
}
function req(over) {
  return Object.assign({
    method: 'POST',
    headers: { origin: ORIGIN, 'x-forwarded-for': '1.1.1.1' },
    body: { model: 'gemini-4-hydrogen', body: { contents: [{ role: 'user', parts: [{ text: '유류분이 뭐예요?' }] }] } }
  }, over || {});
}
function withGemini(reply, fn) {
  const saved = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return { ok: reply.status === 200, status: reply.status, json: async () => reply.body }; };
  return fn(calls).finally(() => { global.fetch = saved; });
}

test.beforeEach(() => { T.resetLimits(); process.env.GEMINI_API_KEY = 'SERVERKEY123'; });

test('중계: 키는 서버에서 붙이고, 응답을 그대로 돌려준다', () => withGemini({ status: 200, body: { candidates: [{ content: { parts: [{ text: '답' }] } }] } }, async (calls) => {
  const res = fakeRes();
  await handler(req(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['access-control-allow-origin'], ORIGIN);
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'SERVERKEY123');
  assert.match(calls[0].url, /gemini-4-hydrogen:generateContent$/);
  assert.match(calls[0].body.systemInstruction.parts[0].text, /^\[서버 고정 규칙\]/);
  assert.equal(res.json.candidates[0].content.parts[0].text, '답');
}));

test('중계: 허용하지 않은 주소·모델·형식은 Gemini를 부르지 않고 거절한다', () => withGemini({ status: 200, body: {} }, async (calls) => {
  const a = fakeRes(); await handler(req({ headers: { origin: 'https://evil.example' } }), a);
  assert.equal(a.statusCode, 403); assert.match(a.json.error.message, /IEUM_ORIGIN/);
  const b = fakeRes(); await handler(req({ body: { model: 'gemini-ultra-x', body: { contents: [{ role: 'user', parts: [{ text: 'x' }] }] } } }), b);
  assert.equal(b.statusCode, 400); assert.match(b.json.error.message, /IEUM_MODEL/);
  const c = fakeRes(); await handler(req({ body: { model: 'gemini-4-hydrogen', body: { contents: 'x' } } }), c);
  assert.equal(c.statusCode, 400);
  const d = fakeRes(); await handler(req({ method: 'GET' }), d);
  assert.equal(d.statusCode, 405);
  assert.equal(calls.length, 0);
}));

test('중계: 서버 키가 없으면 알려 준다', async () => {
  delete process.env.GEMINI_API_KEY;
  const res = fakeRes(); await handler(req(), res);
  assert.equal(res.statusCode, 500); assert.match(res.json.error.message, /IEUM_NOKEY/);
});

test('중계: 같은 IP가 1분에 30번 넘게 부르면 429 (학교 와이파이처럼 IP를 나눠 쓰는 경우를 고려)', () => withGemini({ status: 200, body: { candidates: [] } }, async (calls) => {
  for (let i = 0; i < 30; i++) { const r = fakeRes(); await handler(req(), r); assert.equal(r.statusCode, 200); }
  const over = fakeRes(); await handler(req(), over);
  assert.equal(over.statusCode, 429); assert.match(over.json.error.message, /IEUM_LIMIT/);
  const other = fakeRes(); await handler(req({ headers: { origin: ORIGIN, 'x-forwarded-for': '2.2.2.2' } }), other);
  assert.equal(other.statusCode, 200, '다른 IP는 영향 없음');
  assert.equal(calls.length, 31);
}));

test('중계: 한 IP가 하루 한도를 넘으면 그 IP만 막힌다', () => {
  const cfg = T.config({ LIMIT_PER_IP_PER_DAY: '3', LIMIT_PER_IP_PER_MIN: '99' });
  const now = Date.UTC(2026, 11, 3);
  for (let i = 0; i < 3; i++) assert.equal(T.allow('a', cfg, now + i * 61000), '');
  assert.equal(T.allow('a', cfg, now + 4 * 61000), 'IEUM_DAILY');
  assert.equal(T.allow('b', cfg, now + 4 * 61000), '');
});

test('중계: 하루 전체 한도', () => {
  const cfg = T.config({ LIMIT_PER_DAY: '2', LIMIT_PER_IP_PER_MIN: '99' });
  const now = Date.UTC(2026, 11, 3);
  assert.equal(T.allow('a', cfg, now), '');
  assert.equal(T.allow('b', cfg, now + 1), '');
  assert.equal(T.allow('c', cfg, now + 2), 'IEUM_DAILY');
  assert.equal(T.allow('c', cfg, now + 24 * 3600 * 1000), '', '다음 날 초기화');
});

test('중계: 계좌·주민·전화번호는 가리고 날짜·금액은 남긴다', () => {
  assert.equal(T.maskAccounts('계좌 110-123-456789 입니다'), '계좌 •••• 입니다');
  assert.equal(T.maskAccounts('주민 900101-1234567'), '주민 ••••');
  assert.equal(T.maskAccounts('010-1234-5678'), '••••');
  assert.equal(T.maskAccounts('2026-12-03 증여 300000000원'), '2026-12-03 증여 300000000원');
});

test('중계: 앱이 보내는 모양만 남기고 지시문 앞에 서버 규칙을 붙인다', () => {
  const b = A.buildBriefingRequest({ family: [] });
  const c = T.cleanBody(Object.assign({}, b, { tools: [{ googleSearch: {} }], safetySettings: [] }));
  assert.deepEqual(Object.keys(c).sort(), ['contents', 'generationConfig', 'systemInstruction']);
  assert.match(c.systemInstruction.parts[0].text, /^\[서버 고정 규칙\][\s\S]*시니어\(55~75세\)/);
  assert.equal(c.generationConfig.responseMimeType, 'application/json');
  const img = T.cleanBody(A.buildExtractRequest('image/png', 'AAAA'));
  assert.equal(img.contents[0].parts[0].inlineData.mimeType, 'image/png');
  assert.equal(T.cleanBody(A.buildExtractRequest('text/html', 'AAAA')).contents[0].parts.length, 1, '이미지·PDF 외 첨부는 버림');
});

test('앱: 키가 없고 중계 주소가 있으면 중계 서버로 보내며 키를 싣지 않는다', async () => {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '연결됨' }] } }] }) }; };
  const r = await A.ping({ key: '', relay: 'https://ieum-relay.vercel.app/api/gemini', fetch: f });
  assert.equal(r.ok, true);
  assert.equal(calls[0].url, 'https://ieum-relay.vercel.app/api/gemini');
  assert.equal(calls[0].init.headers['x-goog-api-key'], undefined);
  assert.equal(JSON.parse(calls[0].init.body).model, A.DEFAULT_MODEL);
});

test('앱: 중계 서버의 호출 한도(429 IEUM_LIMIT)는 재시도·예비 모델로 넘기지 않는다', async () => {
  let n = 0;
  const f = async () => { n++; return { ok: false, status: 429, json: async () => ({ error: { message: 'IEUM_LIMIT: 호출 한도를 넘었습니다.' } }) }; };
  const r = await A.ping({ key: '', relay: 'https://x.vercel.app/api/gemini', fetch: f, sleep: async () => {} });
  assert.equal(r.code, 'limit');
  assert.equal(n, 1);
  assert.match(r.error, /1분 뒤/);
});

test('응답 안전장치: 서버 GUARDS·BLOCKED는 ai.js와 같다', () => {
  assert.equal(T.BLOCKED, A.BLOCKED);
  assert.deepEqual(T.GUARDS.map((g) => g.id + g.re.source), A.GUARDS.map((g) => g.id + g.re.source));
});

test('응답 안전장치: 서버가 글 답변의 금지 문장을 가리고 개수를 알려 준다', () => withGemini({ status: 200, body: { candidates: [{ content: { parts: [
  { text: '속생각: 지금 증여하는 것이 더 유리합니다.', thought: true },
  { text: '유류분은 가족의 최소 몫입니다. 지금 증여하는 것이 더 유리합니다. 상속세가 약 3,000만원 나옵니다.\n먼저 ① 가족을 적어 보시겠어요?' }
] } }] } }, async () => {
  const res = fakeRes(); await handler(req(), res);
  const parts = res.json.candidates[0].content.parts;
  assert.equal(res.json.ieumScreened, 2);
  assert.equal(parts[1].text, '유류분은 가족의 최소 몫입니다. ' + A.BLOCKED + '\n먼저 ① 가족을 적어 보시겠어요?');
  assert.match(parts[0].text, /유리합니다/, '생각 과정은 화면에 안 쓰이므로 건드리지 않음');
}));

test('응답 안전장치: JSON 응답은 문자열 값만 가리고 형식을 유지한다', () => withGemini({ status: 200, body: { candidates: [{ content: { parts: [
  { text: JSON.stringify({ summary: '가족 4명이 등록되어 있습니다. 증여세가 5,000만원 발생합니다.', missing: ['등기부등본'], questions: [{ q: '지금 증여하는 게 더 좋나요?', why: '시기 판단' }] }) }
] } }] } }, async () => {
  const b = A.buildBriefingRequest({ family: [] });
  const res = fakeRes(); await handler(req({ body: { model: 'gemini-4-hydrogen', body: b } }), res);
  const obj = JSON.parse(res.json.candidates[0].content.parts[0].text);
  assert.equal(res.json.ieumScreened, 2);
  assert.equal(obj.summary, '가족 4명이 등록되어 있습니다. ' + A.BLOCKED);
  assert.equal(obj.questions[0].q, A.BLOCKED);
  assert.deepEqual(obj.missing, ['등기부등본']);
}));

test('앱: 서버가 가린 문장 수를 화면 안내 개수에 더한다', async () => {
  const f = async () => ({ ok: true, status: 200, json: async () => ({ ieumScreened: 2, candidates: [{ content: { parts: [{ text: '유류분은 가족의 최소 몫입니다. ' + A.BLOCKED + ' 먼저 ① 가족을 적어 보시겠어요?' }] } }] }) });
  const r = await A.chat({ key: '', relay: 'https://x.vercel.app/api/gemini', fetch: f }, [], '유류분?', null);
  assert.equal(r.ok, true);
  assert.equal(r.removed.length, 2);
  assert.match(r.text, /최소 몫/);
});
