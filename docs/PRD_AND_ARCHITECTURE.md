# CloudMask *(가칭)* — PRD & 시스템 아키텍처 설계서

> **한 줄 정의**: 공사비 0원, 기존 스피커와 브라우저(PWA)만으로 심리상담실·병원 대기실의 대화 유출을 막고 환자에게 시각적·청각적 안심을 주는 **생성형 피아노 공간 음향 마스킹 SaaS**

---

## 1. 확정된 핵심 의사결정 요약 (`/grill-me` 합의안)

| 영역 | 확정된 의사결정 | 설계 근거 |
| :--- | :--- | :--- |
| **1차 타깃 시장 (ICP)** | 심리상담센터 · 병원(정신과·피부과·치과) 상담실 및 대기실 | 방음 공사비(수천만 원) 대비 대기실 대화 유출 컴플레인이 치명적 → 즉각적 지불 의사 |
| **마이크 프라이버시 정책** | **기본 마이크 권한 0%** (빨간 녹음 아이콘 없음) + 선택 토글 로컬 FFT 감응 | 정신과·상담실의 녹음 오해 원천 차단 + 고급 기능(적응형 증폭) 선택권 유지 |
| **핵심 오디오 엔진** | **하이브리드 생성 엔진** (실시간 DSP 4공간 마스킹 + 피아노 샘플 기반 알고리즘 무한 연주) | 말소리 명료도(STI) 실질 저하 + 하루 8시간 청취에도 반복 피로 및 저작권료 0원 |
| **현장 배포 구조** | 오프라인 캐싱 **웹앱(PWA)** + 스마트폰 원격 리모컨 | 기존 태블릿·PC·스피커 100% 재활용, 인터넷 단절 시에도 음향 무중단 |
| **기기 연결·보안** | **로그인 없는 키오스크 페어링** (6자리 코드 / QR → 관리자 폰 연동) | 공용 대기실 태블릿에 원장 계정·결제 화면 노출 방지 |
| **화면·UX 정체성** | **보이는 프라이버시 안심 디스플레이** (4공간 비주얼 + "녹음 없음" 배지) | 소리로 대화를 가리고, 시각으로 대기 환자의 불안 해소 (사람관계 신뢰 강화) |
| **시각 디자인 톤** | 4공간 연동(`파란하늘·구름`=라이트 / `깊은바다·협곡`=다크) + **인테리어 고정 옵션** | 밝은 피부과·치과 및 어두운 상담실 조명 모두 자연스럽게 조화 |
| **전환 퍼널 (PLG)** | 랜딩 **10초 3단 비교 체험기** → 카드 미등록 14일 무료체험 → 온라인 자동결제 | "유튜브 BGM과 뭐가 달라?" 의심을 10초 안에 귀로 해소 |
| **1차 런칭 시장** | **한국 시장 우선** (한국어 · KRW · 토스페이먼츠), 코드에 i18n 구조 사전 탑재 | 국내 고밀도 의원·상담실로 빠른 검증 후 글로벌(HIPAA) 확장 |
| **과금 구조** | 14일 전 기능 무료체험 + **2-Tier** (`Solo` 월 29,000원 / `Clinic` 월 79,000원) | 영구 무료 이탈 방지 + 병원 로고 커스텀·멀티존으로 자연스러운 업셀 |
| **기술 스택** | **Next.js (TypeScript, SEO+PWA)** + **FastAPI (WebSocket+JWT)** + **PostgreSQL** 모노레포 | 검색(SEO)·PWA·실시간 원격 제어·향후 Python AI 음향(78만/150만) 확장성 확보 |

---

## 2. 제품 요구사항 정의서 (PRD)

### 2.1 7개 핵심 키워드의 제품 매핑
- **사람관계**: 내담자–상담사·환자–의사 간의 대화 프라이버시 보호 및 대기실 불안 해소
- **소음**: 문틈·얇은 벽을 통과해 새어 나오는 말소리(`500Hz–4kHz`)를 실시간 음향 텍스처로 중화
- **피아노**: 어쿠스틱 그랜드 피아노 샘플 기반 알고리즘 무한 연주(반복 피로 제로, 정서적 안정)
- **4가지 공간 모드**:
  - **협곡 (Canyon)**: 상담실 문 앞·복도용 — 바람과 긴 잔향으로 새어 나오는 말소리 분산
  - **깊은바다 (Deep Sea)**: 방음이 약한 인접 방·집중실용 — 묵직한 저·중역대 밀도로 잡담 압도
  - **구름 (Cloud)**: 병원 대기실·라운지용 — 푹신한 에어 패드와 느린 피아노로 긴장 완화
  - **파란하늘 (Blue Sky)**: 개원/마감·휴식 시간대용 — 마스킹 최소화, 맑고 투명한 웰컴 피아노

### 2.2 타깃 페르소나
1. **Solo 원장님 (1인 심리상담센터 / 개인 클리닉)**
   - 페인포인트: 임대 공간이라 방음 공사가 불가능하고, 대기실과 상담실이 가까워 내담자가 불안해함.
   - 핵심 니즈: 기존 블루투스 스피커와 아이패드 하나로 1분 만에 켜고 끄기.
2. **Clinic 총괄실장 / 원장님 (정신건강의학과 · 피부과 · 치과)**
   - 페인포인트: 대기실·접수처·상담실 복도 등 2~4곳에 각각 다른 강도가 필요하고, 직원이 매번 스피커를 조절하기 번거로움.
   - 핵심 니즈: 스마트폰 원격 제어, 영업시간 자동 스케줄, 병원 로고가 들어간 고급스러운 대기실 안심 화면.
3. **대기실 환자 / 내담자 (간접 사용자)**
   - 페인포인트: "안에서 내 사적인 고민이나 병명을 말하면 대기실에 들리지 않을까?"
   - 핵심 니즈: 대기실 화면의 *"대화 프라이버시 음향 보호 중 · 녹음 없음"* 배지와 평온한 공간 사운드.

### 2.3 핵심 사용자 여정 (PLG & 현장 운영)

```mermaid
flowchart TD
    A["검색/광고 유입 (심리상담실 방음, 병원 프라이버시)"] --> B["랜딩페이지: 10초 3단 비교 체험기"]
    B --> B1["1. 마스킹 OFF: 문 너머 대화 선명"]
    B --> B2["2. 일반 피아노 BGM: 곡 빈틈마다 대화 노출"]
    B --> B3["3. CloudMask 엔진: 말소리 명료도 붕괴 + 평온함"]
    B3 --> C["카드 미등록 14일 무료체험 가입"]
    C --> D["대시보드에서 공간 존 생성 (예: 대기실, 1번 상담실 앞)"]
    D --> E["대기실 태블릿에서 /kiosk 열기 (로그인 불필요)"]
    E --> F["화면에 6자리 코드 및 QR 표시"]
    F --> G["원장님 폰에서 코드 입력 -> 실시간 WebSocket 페어링 완료"]
    G --> H["대기실: 보이는 프라이버시 안심 디스플레이 + 음향 재생"]
    G --> I["원장님 폰: 4공간 모드·강도·테마·스케줄 원격 제어"]
    H --> J["체험 D-3 알림 -> Solo 또는 Clinic 정기결제 전환"]
```

### 2.4 요금제 및 기능 권한 매트릭스

| 항목 | 14일 무료체험 | Solo (월 29,000원) | Clinic (월 79,000원) |
| :--- | :--- | :--- | :--- |
| **연간 결제 시 (20% 할인)** | - | 월 23,200원 | 월 63,200원 |
| **동시 활성 플레이어(존) 수** | 최대 5대 | **1대** | **최대 5대** |
| **4공간 마스킹 + 무한 피아노 엔진** | 포함 | 포함 | 포함 |
| **오프라인 PWA 재생 & 화면 절전 방지** | 포함 | 포함 | 포함 |
| **보이는 프라이버시 안심 디스플레이** | 포함 | 기본 브랜딩 | **병원 로고·안내문 커스텀** |
| **라이트/다크 자동 연동 및 테마 고정** | 포함 | 포함 | 포함 |
| **키오스크 QR 페어링 & 스마트폰 원격 리모컨** | 포함 | 1대 제어 | **최대 5대 멀티존 일괄/개별 제어** |
| **영업시간·요일별 자동 모드 스케줄러** | 포함 | 미포함 | **포함** |
| **선택적 로컬 FFT 실시간 소음 감응 모드** | 포함 | 미포함 | **포함** |

### 2.5 화면 구성 및 시각·UX 가이드
1. **랜딩페이지 (`/`)**
   - 히어로 섹션 바로 아래 **10초 3단 비교 체험기** 배치 (회원가입 없이 즉시 재생 가능).
   - "녹음 권한 0% · 공사비 0원 · 저작권료 0원" 3대 신뢰 배지.
2. **키오스크 안심 디스플레이 (`/kiosk`)**
   - 미연동 시: 정갈한 6자리 페어링 코드 + QR 코드 + "이 기기는 음성 녹음 권한을 사용하지 않습니다" 안내.
   - 연동 후:
     - 상단: 병원 로고(Clinic) 또는 CloudMask 미니 워드마크 + 현재 공간 이름(예: `1층 대기실`).
     - 중앙: 4공간 추상 유기적 비주얼 (`파란하늘·구름` = 포근한 라이트 톤, `깊은바다·협곡` = 차분한 딥 톤, `theme_override`로 고정 가능) + 피아노 타건에 연동된 미세한 빛의 파동.
     - 하단 좌측: 신뢰 배지 — **"대화 프라이버시 음향 보호 중 · 음성 녹음 기능 없음"** (FFT 선택 토글 시에도 *"로컬 주파수 분석만 동작 · 음성 미저장"* 명시).
     - 하단 우측: 숨김형 미니 제어 바 (3초 길게 누르거나 우측 모서리 더블탭 시 로컬 볼륨·일시정지·연결 해제 표시 → 환자 오조작 방지).
3. **관리자 리모컨 & 대시보드 (`/app`, `/app/zones`, `/app/schedules`, `/app/billing`)**
   - 모바일 퍼스트 설계(원장님/실장님이 진료실·복도에서 한 손으로 조작).
   - 각 존 카드에서 `협곡 / 깊은바다 / 구름 / 파란하늘` 1탭 전환, 마스킹 강도(0–100%) 및 피아노 밀도(0–100%) 슬라이더, 전체 끄기/켜기.
4. **다국어(i18n) 준비**
   - 모든 UI 카피를 `frontend/messages/ko.json`으로 분리하고 `next-intl` 구조를 적용해 추후 `en.json` 추가만으로 영문판 즉시 배포.

---

## 3. 하이브리드 생성 오디오 엔진 설계서

### 3.1 신호 처리 파이프라인 (Web Audio API)

```mermaid
flowchart LR
    subgraph L1["Layer 1: 4공간 마스킹 베이스 (실시간 DSP)"]
        N["Seamless Pink/Brown Noise"] --> EQ["Speech-Band Filter Bank (500Hz-4kHz)"]
        EQ --> MOD["Space Texture Modulator (LFO/Swell)"]
        MOD --> MG["Masking Gain Node"]
    end

    subgraph L2["Layer 2: 비반복 생성형 피아노"]
        ALG["Markov Harmonic Scheduler"] --> SMP["Grand Piano Sample Buffers"]
        SMP --> VEL["Soft-Pedal LPF & Velocity Envelope"]
        VEL --> REV["Space Convolution Reverb"]
        REV --> PG["Piano Gain Node"]
    end

    subgraph L3["Layer 3: 선택적 로컬 FFT 감응 (기본 OFF)"]
        MIC["Opt-in Local Mic (No Recording)"] --> ANA["AnalyserNode (500Hz-3.5kHz RMS)"]
        ANA --> ENV["Smooth Envelope (Attack 1.5s / Release 6s)"]
    end

    ENV -. "Auto-Gain Boost (+0 to +6dB)" .-> MG
    MG --> BUS["Master Bus + Warm Limiter (-1dB)"]
    PG --> BUS
    BUS --> OUT["Clinic Speaker Output"]
```

### 3.2 Layer 1 — 말소리 명료도(STI) 차폐 마스킹 베이스
- **음향학적 목표**: 인간의 말소리에서 단어 뜻을 구분하게 만드는 자음 핵심 대역(`500Hz–4,000Hz`)의 신호 대 잡음비(SNR)를 낮춰, 소리가 들리더라도 **무슨 말인지 알아듣지 못하게** 만듦.
- **8시간 청취 피로 방지**: `6kHz` 이상의 날카로운 치찰음 대역은 `-12dB/oct` 로우패스로 부드럽게 깎아 거슬리는 "치이익" 소리 제거.
- **4공간 프리셋 파라미터**:

| 공간 모드 | 핵심 용도 | 마스킹 주파수 프로파일 | 텍스처 변조 | 리버브 성격 |
| :--- | :--- | :--- | :--- | :--- |
| **협곡 (Canyon)** | 상담실 문 앞·복도 | `600Hz–3.8kHz` 중심, 중고역 공기감 강조 | 느린 스테레오 바람 패닝 LFO (`0.08Hz`) | 긴 공간 잔향 (`RT60 ~3.2s`) |
| **깊은바다 (Deep Sea)** | 얇은 벽 인접 방 | `250Hz–2.2kHz` 저·중역대 밀도 극대화 | 완만한 수중 로우패스 스윕 (`0.05Hz`) | 깊고 어두운 감쇄 잔향 (`RT60 ~2.4s`) |
| **구름 (Cloud)** | 병원 대기실·라운지 | `400Hz–3.0kHz` 균일 핑크 노이즈 + 따뜻한 배음 패드 | 푹신한 볼륨 브리딩 (`0.06Hz`) | 포근한 미디엄 홀 (`RT60 ~2.0s`) |
| **파란하늘 (Blue Sky)** | 개원/마감·오픈 타임 | 마스킹 베이스 `-24dB` 이하로 최소화 | 미세한 공기감만 유지 | 맑고 짧은 룸 리버브 (`RT60 ~1.2s`) |

### 3.3 Layer 2 — 비반복 생성형 피아노 엔진
- **음원 자산 전략 (저작권료 0원 & 초경량)**:
  - 오픈 라이선스 어쿠스틱 그랜드 피아노(예: Salamander Grand Piano CC-BY-3.0)에서 **단3도 간격 16개 앵커 노트(`C2`–`C6`)**만 압축(OGG/AAC, 총 `~2.5MB`)해 PWA Service Worker에 영구 캐싱.
  - 샘플 로딩 중이거나 오프라인 초기 실행 시에는 Web Audio 물리 모델링/FM 소프트 피아노 신스로 0.1초 만에 끊김 없이 폴백.
- **무한 비반복 작곡 알고리즘 (Harmonic Engine)**:
  - 고정 루프 금지. 상태 전이 확률 행렬(Markov Chain)이 매 4~8초마다 다음 화성과 분산 화음을 실시간 생성.
  - **공간별 화성 규칙**:
    - `파란하늘`: C/F Lydian, 밝은 Major9·Add9 개방 보이싱, 템포 `64–72 BPM`
    - `구름`: Pentatonic / Maj7 4도 보이싱, 부유하는 리듬, 템포 `52–60 BPM`
    - `깊은바다`: D/A Dorian 저음역(`C2–G4`) 중심, 극도로 여유로운 잔향, 템포 `42–50 BPM`
    - `협곡`: 넓은 5도·옥타브 간격의 여백 있는 타건 + 부드러운 메아리 딜레이, 템포 `48–56 BPM`
  - **인간화(Humanization)**: 음표별 미세 타이밍 흔들림(`±35ms`), 부드러운 벨로시티 곡선, 펠트 피아노(Soft Pedal) 로우패스 적용.

### 3.4 Layer 3 — 프라이버시 우선 선택적 로컬 FFT 감응 모드
- **기본 상태 (`fft_enabled = false`)**: 브라우저의 `navigator.mediaDevices.getUserMedia` API 자체를 호출하지 않음 → 브라우저 탭에 **빨간 녹음 아이콘이 절대 표시되지 않음**.
- **선택 활성화 시 (`Clinic` 플랜, 관리자 명시적 동의)**:
  - 로컬 `AnalyserNode` (`fftSize = 2048`)에서 `250ms`마다 `500Hz–3,500Hz` 빈(bin)의 평균 에너지(dB)만 숫자로 계산하고 즉시 폐기.
  - **부드러운 반응 곡선**: 말소리가 커지면 `1.5초`에 걸쳐 천천히 마스킹 게인을 최대 `+6dB`까지 올리고, 조용해지면 `6초`에 걸쳐 서서히 복귀(갑작스러운 볼륨 출렁임 방지).
  - 오디오 버퍼는 파일 저장·IndexedDB 기록·네트워크 전송을 일절 하지 않음.

### 3.5 Layer 4 — 랜딩페이지 10초 3단 비교 체험기
- **시뮬레이션 음원**: 얇은 문 너머로 들리는 듯한 한국어 상담 대화 모의 샘플(개인정보 없는 연기 음성, `2.6kHz` 로우패스 + 룸 리버브로 벽 투과 특성 재현).
- **3단 즉시 전환 (크로스페이드 `200ms`)**:
  1. `마스킹 꺼짐`: 대화 내용이 또렷하게 들려 민망함을 즉시 체감.
  2. `일반 피아노 BGM`: 멜로디 사이 빈틈마다 대화 단어가 그대로 뚫고 나옴을 체감.
  3. `CloudMask 엔진`: 4공간 마스킹 베이스 + 생성형 피아노가 겹치며 말소리의 뜻이 사라지고 평온한 공간음만 남음을 10초 안에 체감.

### 3.6 현장 무중단 안정성 (PWA Reliability)
- **Service Worker**: 앱 셸 + 피아노 샘플 16개 + 컨볼루션 IR 파일을 로컬 캐싱하여 병원 Wi-Fi가 끊겨도 소리 중단 없음.
- **Screen Wake Lock API**: 태블릿 화면 절전으로 인해 오디오 스레드가 정지되는 현상 방지.
- **오프라인 로컬 스케줄 실행**: 마지막으로 동기화된 `schedules` 배열을 로컬 스토리지에 캐시해, 서버 연결이 일시 끊겨도 정해진 시간에 자동 모드 전환 유지.

---

## 4. 시스템 아키텍처 및 모노레포 구조

### 4.1 전체 시스템 구성도

```mermaid
flowchart LR
    subgraph Client_Admin["관리자 스마트폰 / PC (Next.js)"]
        LP["랜딩 + 10초 비교 체험기"]
        DASH["원격 리모컨 & 스케줄/결제 UI"]
    end

    subgraph Client_Kiosk["대기실 공용 태블릿 (Next.js PWA)"]
        KUI["보이는 안심 디스플레이"]
        AUDIO["Web Audio 하이브리드 엔진"]
        SW["Service Worker 오프라인 캐시"]
    end

    subgraph Backend["FastAPI 백엔드 (Python 3.12)"]
        REST["REST API (Auth, Zones, Billing, Schedules)"]
        WSM["WebSocket Manager (Kiosk & Remote Sync)"]
        CRON["Billing Scheduler (구독 자동갱신)"]
    end

    subgraph Data["인프라 & 외부 연동"]
        PG["PostgreSQL 16"]
        OBJ["Object Storage (병원 로고 / 오디오 에셋)"]
        TOSS["토스페이먼츠 API (빌링키 정기결제)"]
    end

    DASH -->|"HTTPS + JWT"| REST
    DASH <-->|"WSS /ws/remote"| WSM
    KUI <-->|"WSS /ws/kiosk"| WSM
    KUI --> AUDIO
    SW --> AUDIO
    REST --> PG
    WSM --> PG
    REST --> OBJ
    REST --> TOSS
    CRON --> TOSS
```

### 4.2 모노레포 디렉터리 구조

```text
cloudmask/
├── docker-compose.yml              # PostgreSQL + FastAPI + Next.js 원클릭 로컬 실행
├── frontend/                       # Next.js 15 (App Router, TypeScript, Tailwind)
│   ├── public/
│   │   ├── manifest.json           # PWA 매니페스트
│   │   ├── sw.js                   # 오디오 에셋 및 앱 셸 오프라인 캐싱
│   │   └── audio/
│   │       ├── piano/              # 경량 어쿠스틱 피아노 샘플 16개
│   │       ├── ir/                 # 4공간 컨볼루션 리버브 IR
│   │       └── demo/               # 10초 비교 체험기용 모의 대화/일반 BGM 샘플
│   ├── messages/
│   │   ├── ko.json                 # 한국어 기본 리소스
│   │   └── en.json                 # 영문 확장 슬롯
│   └── src/
│       ├── app/
│       │   ├── page.tsx            # SEO 랜딩 + 10초 3단 비교 체험기
│       │   ├── kiosk/page.tsx      # 로그인 없는 대기실 안심 디스플레이 (PWA)
│       │   └── app/                # 원장님/실장님 리모컨·존·스케줄·결제 대시보드
│       ├── audio/
│       │   ├── CloudMaskEngine.ts  # 마스터 Web Audio 컨트롤러
│       │   ├── SpaceMasker.ts      # 4공간 실시간 DSP 마스킹 모듈
│       │   ├── PianoGenerator.ts   # Markov 기반 무한 피아노 연주 모듈
│       │   └── LocalFftSensor.ts   # 선택적 로컬 전용 FFT 감응 모듈
│       └── lib/                    # API 클라이언트, WebSocket 재연결 훅, i18n
└── backend/                        # Python 3.12 + FastAPI + SQLAlchemy 2.0 + Alembic
    ├── pyproject.toml
    ├── alembic/                    # DB 마이그레이션
    └── app/
        ├── main.py                 # FastAPI 엔트리포인트 + CORS/Lifespan
        ├── core/                   # 설정, JWT 보안, 비밀번호 해싱
        ├── models/                 # SQLAlchemy ORM 모델
        ├── schemas/                # Pydantic v2 요청/응답 스키마
        ├── api/v1/                 # auth, clinics, zones, kiosks, schedules, billing
        ├── ws/                     # Kiosk <-> Remote 실시간 브로커 (ConnectionManager)
        └── services/               # 토스페이먼츠 빌링 클라이언트, 플랜 권한 검증기
```

---

## 5. 데이터베이스 스키마 (PostgreSQL)

### 5.1 ER 다이어그램

```mermaid
erDiagram
    USERS ||--o{ CLINICS : owns
    CLINICS ||--|| SUBSCRIPTIONS : has
    SUBSCRIPTIONS ||--o{ PAYMENT_LOGS : generates
    CLINICS ||--o{ ZONES : contains
    ZONES ||--o| KIOSK_DEVICES : paired_with
    ZONES ||--o{ SCHEDULES : automates

    USERS {
        uuid id PK
        string email UK
        string password_hash
        string name
        string locale
        timestamptz created_at
    }

    CLINICS {
        uuid id PK
        uuid owner_id FK
        string name
        string category
        string logo_url
        string custom_notice
        string default_theme
        string timezone
        timestamptz created_at
    }

    SUBSCRIPTIONS {
        uuid id PK
        uuid clinic_id FK
        string plan_tier
        string billing_cycle
        string status
        int max_zones
        timestamptz trial_ends_at
        timestamptz current_period_end
        string toss_customer_key
        string toss_billing_key_enc
        timestamptz updated_at
    }

    PAYMENT_LOGS {
        uuid id PK
        uuid subscription_id FK
        string order_id UK
        string payment_key
        int amount_krw
        string status
        string receipt_url
        timestamptz paid_at
    }

    ZONES {
        uuid id PK
        uuid clinic_id FK
        string name
        string space_mode
        int masking_level
        int piano_density
        int master_volume
        string theme_override
        boolean fft_enabled
        boolean is_playing
        timestamptz updated_at
    }

    KIOSK_DEVICES {
        uuid id PK
        uuid zone_id FK
        string device_token_hash UK
        string pairing_code UK
        timestamptz pairing_expires_at
        string status
        string user_agent
        timestamptz last_seen_at
    }

    SCHEDULES {
        uuid id PK
        uuid zone_id FK
        int_array days_of_week
        time start_time
        string space_mode
        int masking_level
        int piano_density
        boolean is_playing
        boolean is_active
    }
```

### 5.2 주요 컬럼 설계 노트
- **`subscriptions.toss_billing_key_enc`**: 토스페이먼츠 빌링키는 애플리케이션 레벨 암호화(Fernet/AES-GCM) 후 저장. `plan_tier`는 `trial | solo | clinic`, `status`는 `trialing | active | past_due | canceled`.
- **`zones.space_mode`**: `canyon | deep_sea | cloud | blue_sky` 4종 열거형.
- **`zones.theme_override`**: `auto | light | dark` (기본 `auto`는 하늘·구름=라이트, 깊은바다·협곡=다크).
- **`kiosk_devices`**:
  - 태블릿이 처음 `/kiosk`에 접속하면 로그인 없이 익명 등록되어 `device_token`(클라이언트 localStorage 보관)과 10분 유효한 6자리 숫자 `pairing_code`를 발급받음.
  - 원장님이 리모컨에서 `pairing_code`를 특정 `zone_id`에 연결하면 `status = 'paired'`로 전환되고, 이후 `device_token`만으로 해당 존의 상태와 WebSocket 명령만 수신(결제·타 존 접근 원천 차단).

---

## 6. REST API & WebSocket 명세 (FastAPI)

### 6.1 REST API 엔드포인트 (`/api/v1`)

| 그룹 | Method & Path | 설명 | 인증 |
| :--- | :--- | :--- | :--- |
| **Auth** | `POST /auth/signup` | 이메일 가입 + 기본 Clinic + 14일 `trial` 구독 + 기본 존 1개 자동 생성 | 공개 |
| | `POST /auth/login` / `POST /auth/refresh` | Access JWT(15분) + HttpOnly Refresh 쿠키 발급 | 공개 |
| **Clinic** | `GET /clinics/me` · `PATCH /clinics/me` | 병원명, 기본 테마, 안심 디스플레이 안내문 수정 | JWT |
| | `POST /clinics/me/logo` | 병원 로고 이미지 업로드 (`Clinic` / `trial` 전용) | JWT |
| **Zones** | `GET /zones` · `POST /zones` | 존 목록 조회 및 신규 존 생성 (플랜별 `max_zones` 검증) | JWT |
| | `PATCH /zones/{zone_id}` | 모드·볼륨·테마·FFT 변경 → DB 저장 후 연결된 키오스크에 즉시 WS 브로드캐스트 | JWT |
| | `DELETE /zones/{zone_id}` | 존 삭제 및 페어링된 키오스크 연결 해제 | JWT |
| **Kiosk** | `POST /kiosks/register` | 태블릿 최초 접속 시 익명 `device_token` + 6자리 `pairing_code` 발급 | 공개 |
| | `POST /kiosks/pair` | 관리자 폰에서 `pairing_code` + `zone_id` 제출해 페어링 완료 | JWT |
| | `POST /kiosks/{zone_id}/unpair` | 분실·교체된 공용 태블릿 즉시 연결 해제 (토큰 무효화) | JWT |
| | `GET /kiosks/me/bootstrap` | 키오스크 재접속 시 현재 존 상태 + 병원 로고 + 로컬 스케줄 일괄 동기화 | Device Token |
| **Schedules** | `GET /zones/{zone_id}/schedules` · `POST` · `DELETE` | 영업시간별 자동 모드 전환 스케줄 관리 (`Clinic` / `trial` 전용) | JWT |
| **Billing** | `POST /billing/toss/issue-key` | 토스페이먼츠 `authKey`로 빌링키 발급 및 첫 결제 실행 | JWT |
| | `PATCH /billing/plan` / `POST /billing/cancel` | `Solo ↔ Clinic` 플랜 변경 및 구독 해지 예약 | JWT |
| | `GET /billing/history` | 결제 내역 및 영수증 URL 조회 | JWT |

### 6.2 실시간 WebSocket 프로토콜 (키오스크 페어링 & 원격 리모컨)

```mermaid
sequenceDiagram
    participant T as 대기실 태블릿 (/kiosk)
    participant API as FastAPI 서버
    participant P as 원장님 폰 (/app)

    T->>API: POST /kiosks/register
    API-->>T: device_token + 6자리 코드 (예: 482910)
    T->>API: WSS /ws/kiosk?token=device_token (대기 연결)
    P->>API: POST /kiosks/pair {code: "482910", zone_id}
    API-->>T: WS EVENT: PAIRING_COMPLETED + 초기 존 상태/로고/스케줄
    API-->>P: 200 OK (페어링 완료)
    P->>API: WSS /ws/remote?token=jwt
    P->>API: WS CMD: COMMAND_UPDATE_ZONE {zone_id, space_mode: "canyon", masking_level: 75}
    API->>API: DB 업데이트 + 플랜 권한 확인
    API-->>T: WS EVENT: STATE_SYNC {space_mode: "canyon", masking_level: 75}
    T->>T: 1.5초 크로스페이드로 협곡 마스킹 & 디스플레이 전환
    T-->>API: WS ACK: HEARTBEAT {is_playing: true, audio_state: "running"}
    API-->>P: WS EVENT: DEVICE_STATUS {zone_id, online: true, is_playing: true}
```

#### 주요 WebSocket 페이로드 규격
- **관리자 → 서버 (`COMMAND_UPDATE_ZONE`)**:
  ```json
  {
    "type": "COMMAND_UPDATE_ZONE",
    "zone_id": "uuid",
    "patch": {
      "space_mode": "canyon",
      "masking_level": 75,
      "piano_density": 50,
      "master_volume": 65,
      "theme_override": "auto",
      "fft_enabled": false,
      "is_playing": true
    }
  }
  ```
- **서버 → 키오스크 (`STATE_SYNC`)**:
  ```json
  {
    "type": "STATE_SYNC",
    "zone": { "...": "최신 존 상태 전체" },
    "clinic": { "name": "마음결 심리상담센터", "logo_url": "...", "custom_notice": "..." },
    "schedules": [ { "days_of_week": [1,2,3,4,5], "start_time": "09:00", "space_mode": "cloud" } ]
  }
  ```
- **장애 및 재연결 규칙**:
  - 키오스크는 `30초`마다 `HEARTBEAT` 송신, 연결 끊김 시 지수 백오프(`1s → 2s → 5s → 15s`)로 자동 재연결.
  - WebSocket이 끊겨도 **오디오 엔진은 절대 멈추지 않으며**, 마지막 `STATE_SYNC`와 로컬 `schedules` 기준으로 자율 동작 유지.

---

## 7. 단계별 MVP 개발 로드맵

| 단계 | 목표 & 산출물 | 완료 검증 기준 |
| :--- | :--- | :--- |
| **Phase 1: 코어 음향 & 디스플레이** | 모노레포 스캐폴딩 + **하이브리드 Web Audio 엔진** + **10초 3단 비교 체험기** + **4공간 보이는 안심 디스플레이** | 실제 스피커에서 4공간 마스킹·피아노 품질과 말소리 차폐 효과 체감 완료 |
| **Phase 2: 키오스크 & 원격 제어** | FastAPI + PostgreSQL + 6자리 코드/QR 페어링 + WebSocket 실시간 원격 리모컨 + 영업시간 자동 스케줄 | 폰에서 모드 전환 시 태블릿 음향·화면이 `0.3초` 내 크로스페이드 전환 |
| **Phase 3: PLG & 결제 출시** | JWT 인증, 14일 무료체험, 병원 로고 업로드, 토스페이먼츠 빌링키 정기결제, PWA 오프라인 캐싱 + i18n 구조 | 가입 → 체험 → 페어링 → 카드 결제 → 오프라인 재생 E2E 통과 |

> [!TIP]
> **확장 시나리오 (v2 이후)**: 동일한 FastAPI + Web Audio 아키텍처 위에서, 향후 **78만 번째(상담원 헤드셋 폭언 감쇄·회복)** 및 **150만 번째(주거 층간소음 완충)** 모듈을 별도 클라이언트 모드만 추가해 자연스럽게 확장할 수 있습니다.
