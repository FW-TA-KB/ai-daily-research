# AI 일일 리서치

[수집 가이드 v2.0](GUIDE.md)을 위한 공개 출처 수집 도구와 한국어 일일 아카이브입니다. Node.js 22 이상에서 동작하며 `npm install`이나 빌드가 필요하지 않습니다.

## 구성

| 경로 | 역할 |
| --- | --- |
| `sources.json` | 공개 관찰망 설정과 수동 검색 프리셋 |
| `scripts/collect.mjs` | 공개 RSS/Atom·JSON·HTML에서 후보 URL 발견 |
| `_cache/raw-YYYY-MM-DD.json` | 발견 목록과 출처별 성공/실패 로그. 로컬 전용 |
| `data/YYYY-MM-DD.json` | 원문을 확인한 후 편집자가 작성하는 발행 데이터 |
| `scripts/validate.mjs` | 발행 데이터 검사, 보정, `data/index.json` 생성 |
| `index.html` | 단일 정적 뷰어 |
| `scripts/publish.mjs` | 검증 후 허용 파일만 Git에 커밋·푸시 |

## 매일 운영

이 폴더에서 다음 순서로 실행합니다.

```sh
node scripts/collect.mjs
# 필요하면 파일 날짜를 지정: node scripts/collect.mjs --date 2026-12-23
```

1. `_cache/raw-…json`에서 `already_seen: false`인 항목을 먼저 검토합니다. 비슷한 링크를 합치고 실제 원문·게시일·시각자료를 확인합니다. `search_queries`는 브라우저 등에서 직접 사용할 검색식입니다. 수집기는 로그인하지 않으며, 날짜를 지정해도 현재 피드의 스냅샷이지 과거 피드 재현은 아닙니다. 목록 페이지 자체(`listing: true`)는 원문을 찾기 위한 출발점입니다.
2. `data/YYYY-MM-DD.json`에 발행일, `timezone: "Asia/Seoul"`, `generated_at`(시간대 포함 ISO 시각), `guide_version: "2.0"`, `metrics`, `items`, `holds`를 작성합니다. 편집 기준과 점수 배점은 가이드 6~8장을 참고하세요. 각 `items`에 `dedup_key`, 분야·상태·최신성, `tags` 배열, 발행일(`null` 가능), 수집 시각, 작성자, 제목·요약, `source_url`, `additional_urls` 배열, `score`의 여섯 기준값을 넣습니다. 시각 링크가 없으면 `visual_url: null`로 두세요. `holds`에는 `title`, `category`, `reason`, `source_url`을 기록합니다.
3. 확인 건수·분야·최신성 및 시각 링크 비율은 검증기가 계산합니다. 디자인 레퍼런스 전용 항목은 AI 디자인 목표 건수에 넣지 않습니다. `확인` 항목마다 공식/원작자 여부를 `is_official_or_creator: true/false`로 기록하면 비율을 계산하며, 누락이 있으면 `null`입니다. 발견·제외 건수(`raw_urls_discovered`, `excluded_count`)는 편집 과정에서 확인한 수를 기록하고, 모르면 `null`로 둡니다.

```sh
node scripts/validate.mjs --fix                 # 전체 보정·검사, 인덱스 갱신
node scripts/validate.mjs 2026-12-23            # 해당 일자 검사만
node scripts/validate.mjs 2026-12-23 --fix      # 해당 일자 보정, 유효한 일자의 인덱스 갱신
```

로컬 미리보기는 이 폴더를 HTTP로 제공한 뒤 브라우저에서 `http://localhost:8000/`을 열면 됩니다. Python이 설치되어 있으면 `python -m http.server 8000 --bind 127.0.0.1`을 사용할 수 있습니다. `file://`에서는 브라우저가 JSON 요청을 막습니다. 날짜 링크는 `?date=2026-12-23` 또는 `#2026-12-23` 형식입니다. 읽음·찜·메모·테마는 브라우저 로컬에만 저장됩니다.

## 배포

이 폴더를 독립 Git 저장소로 준비하고 배포 승인을 받은 뒤 실행합니다.

```sh
node scripts/publish.mjs --dry-run
node scripts/publish.mjs --message "일일 리서치 업데이트"
```

드라이런은 데이터 쓰기·스테이징·커밋·푸시를 하지 않습니다. 실제 배포는 검증·보정 후 허용 경로만 스테이징합니다. 관리 파일 또는 `_cache/`가 추적되거나 허용 외 파일이 스테이징되어 있으면 중단합니다. 새 커밋이 만들어졌고 `origin`이 있으면 현재 브랜치로 푸시합니다. `noindex, nofollow`는 검색 엔진 지시일 뿐 접근 제어가 아니므로 공개 가능한 내용만 넣으세요.

## 관찰망 추가

`sources.json`의 `sources`에 고유 `id`, `name`, `group`, `type`, `url`을 추가합니다. `enabled: false`로 일시 제외하거나 `limit`으로 소스당 건수(기본 30)를 조정할 수 있습니다.

| `type` | 추가 설정 |
| --- | --- |
| `rss` | RSS 및 Atom을 읽습니다. 추가 설정 불필요 |
| `json` | 최상위가 배열이 아니면 `items_path` 지정. `fields`에 `url`, `title`, `date`, `author`를 점 경로로 지정. URL 필드가 ID이면 `url_template`의 `{value}`로 URL 조립 |
| `html` | 절대 URL과 비교할 정규식 `link_pattern` 필수. 필요하면 앵커 태그의 `tag_pattern`도 지정. `include_self: true`는 목록 페이지를 탐색용으로 포함. HTML은 서버 응답의 `<a>`만 읽으며 JS를 실행하지 않음 |

`search_queries`에는 `group`, `channel`, `query`를 추가합니다. `{since}`와 `{until}`은 지정 수집일 기준 이틀 전/다음 날로 바뀝니다. 출처가 실패하면 캐시의 `failed_sources`를 확인하고 접근 가능한 공개 원문을 수동 확인하세요.
