# 이음 AI 중계 서버 (백엔드)

평가자가 **링크만 열어도(폰 포함) AI 기능을 쓸 수 있게** 해 주는 서버입니다.
Gemini API 키는 이 서버의 환경변수에만 있고, 브라우저와 저장소에는 없습니다.

## 구조

```
[이용자 브라우저 / 폰]
   GitHub Pages (index.html, ai.js …)
        │  POST { model, body }      ← 키 없음
        ▼
[AI 중계 서버]  server/api/gemini.js  (Vercel, 미국 동부 iad1 고정)
   ① 주소 확인: 우리 GitHub Pages에서 온 요청만 통과
   ② 모델 확인: 앱이 쓰는 모델만 통과
   ③ 형식 정리: systemInstruction·contents·generationConfig만 남김
   ④ 안전 규칙: 서버 고정 규칙(세액·유불리·법적 효력 판단 금지)을 항상 앞에 붙임
   ⑤ 번호 가림: 계좌·주민·전화번호처럼 보이는 번호를 •••• 로 바꿈
   ⑥ 호출 제한: IP당 1분 30회·하루 150회, 서버 전체 1분 60회·하루 1000회
      (학교 와이파이처럼 여러 명이 IP 하나를 나눠 쓰는 경우를 고려)
   ⑦ 키 첨부: 환경변수 GEMINI_API_KEY를 붙여 전달
   ⑧ 응답 검사: 세액 추정·유불리 권유·법적 효력 단정 문장을 가리고 개수(ieumScreened)를 알려 줌
        │
        ▼
[Google Gemini API]
        │  응답
        ▼
   브라우저(ai.js)에서 한 번 더 검사(screen) — 관리자 키로 직접 부를 때도 안전장치가 남도록. 재시도·예비 모델 전환
```

관리자가 화면에서 키를 직접 넣은 기기는 예전처럼 Gemini를 바로 부릅니다(개발·점검용).

## 파일

| 파일 | 역할 |
| --- | --- |
| `api/gemini.js` | 중계 함수 (위 ①~⑦) |
| `vercel.json` | 실행 지역(iad1), 최대 실행 시간 60초 |
| `../tests/relay.test.js` | 서버 테스트 14개 (`node --test tests/relay.test.js`) |

## 배포 (처음 한 번)

PowerShell에서:

```powershell
cd $HOME\Documents\GitHub\ieum-demo\server
npx vercel login                                  # GitHub 계정으로 로그인
npx vercel                                        # 질문에 답: 새 프로젝트, 이름 ieum-relay, 폴더 ./
npx vercel env add GEMINI_API_KEY production      # 키를 붙여 넣기 (화면에 남지 않음)
npx vercel --prod                                 # 실제 주소로 배포
```

마지막 줄에 나온 `https://….vercel.app` 주소 뒤에 `/api/gemini`를 붙여
`ai.js`의 `RELAY_URL`에 넣고 커밋·푸시하면 GitHub Pages에 반영됩니다.

## 설정 (선택, Vercel 환경변수)

| 이름 | 기본값 |
| --- | --- |
| `ALLOWED_ORIGINS` | `https://bilguun0410-coder.github.io,http://localhost:8000,http://127.0.0.1:8000` |
| `ALLOWED_MODELS` | `gemini-4-hydrogen,gemini-flash-latest,gemini-3.5-flash-lite,gemini-3.1-flash-lite` |
| `LIMIT_PER_IP_PER_MIN` / `LIMIT_PER_IP_PER_DAY` | `30` / `150` |
| `LIMIT_PER_MIN` / `LIMIT_PER_DAY` | `60` / `1000` |

## 한계

- 호출 횟수는 서버 메모리에서 셉니다. 서버 인스턴스가 여러 개 뜨면 각자 따로 세므로 정확한 상한은 아닙니다. 요금은 Google 쪽 예산 알림으로 한 번 더 막습니다.
- 주소(Origin) 확인은 브라우저 요청을 거르는 장치입니다. 브라우저가 아닌 프로그램은 주소를 꾸밀 수 있어서, 호출 제한이 실제 방어선입니다.
- Vercel 요청 크기 한도(약 4.5MB) 때문에 큰 사진은 서버를 거쳐 보낼 수 없습니다. 3MB 이하 사진을 쓰세요.
- 응답 검사 규칙(GUARDS)은 `ai.js`와 서버에 같은 내용으로 두 번 있습니다. 한쪽만 고치면 테스트가 실패하도록 해 두었습니다.
