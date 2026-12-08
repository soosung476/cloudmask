# CloudMask *(가칭)* — PRD & 시스템 아키텍처 설계서

> **한 줄 정의**: 공사비 0원, 기존 스피커와 브라우저(PWA)만으로 심리상담실·병원 대기실의 대화 유출을 막고 환자에게 시각적·청각적 안심을 주는 **생성형 피아노 공간 음향 마스킹 SaaS**

---

## 1. 확정된 핵심 의사결정 요약 (`/grill-me` 합의안)

| 영역 | 확정된 의사결정 | 설계 근거 |
| :--- | :--- | :--- |
| **1차 타깃 시장 (ICP)** | 심리상담센터 · 병원(정신과·피부과·치과) 상담실 및 대기실 | 방음 공사비(수천만 원) 대비 대기실 대화 유출 컴플레인이 치명적 → 즉각적 지불 의사 |
| **마이크 프라이버시 정책** | **기본 마이크 권한 0%** + 현장 PIN 승인 Opt-in 로컬 AI 음성 감응 | 정신과·상담실의 녹음 오해 원천 차단 + OS 마이크 표시등과 일치하는 투명 고지 유지 |
| **핵심 오디오 엔진** | **하이브리드 생성 엔진** (실시간 DSP 4공간 마스킹 + 피아노 17 앵커 알고리즘 무한 연주) | 말소리 명료도(SII/PI) 실질 저하 + 하루 8시간 청취에도 반복 피로 및 저작권료 0원 |
| **현장 배포 구조** | 오프라인 캐싱 **웹앱(PWA)** + 출력 워치독 + 스마트폰 원격 리모컨 | 기존 태블릿·PC·스피커 100% 재활용, 무음 실패 즉시 감지 및 인터넷 단절 시 무중단 |
| **기기 연결·보안** | **로그인 없는 키오스크 페어링** (8자리 Base32 코드 / QR + SAS 확인 → 관리자 폰 연동) | 공용 대기실 태블릿에 원장 계정·결제 화면 노출 방지 및 대기실 기기 탈취 원천 차단 |
| **화면·UX 정체성** | **보이는 프라이버시 안심 디스플레이** (4공간 비주얼 + 투명 프라이버시 배지) | 소리로 대화를 가리고, 시각으로 대기 환자의 불안 해소 (사람관계 신뢰 강화) |
| **시각 디자인 톤** | 4공간 연동(`파란하늘·구름`=라이트 / `깊은바다·협곡`=다크) + **인테리어 고정 옵션** | 밝은 피부과·치과 및 어두운 상담실 조명 모두 자연스럽게 조화 |
| **전환 퍼널 (PLG)** | 랜딩 **10초 3단 비교 체험기** → 카드 미등록 14일 무료체험 → 온라인 자동결제 | "유튜브 BGM과 뭐가 달라?" 의심을 10초 안에 귀로 해소 |
| **1차 런칭 시장** | **한국 시장 우선** (한국어 · KRW · 토스페이먼츠), 코드에 i18n 구조 사전 탑재 | 국내 고밀도 의원·상담실로 빠른 검증 후 글로벌(HIPAA) 확장 |
| **과금 구조** | 14일 전 기능 무료체험 + **2-Tier** (`Solo` 월 29,000원 / `Clinic` 월 79,000원) + 7일 유예 전이 | 영구 무료 이탈 방지 + 상담 중 무중단 보호 + 병원 로고·멀티존·Mode B 업셀 |
| **기술 스택** | **Next.js (TypeScript, SEO+PWA)** + **FastAPI (WebSocket+JWT)** + **PostgreSQL** 모노레포 | 검색(SEO)·PWA·실시간 원격 제어·향후 Python AI 음향(78만/150만) 확장성 확보 |

---

## 2. 제품 요구사항 정의서 (PRD)

### 2.1 7개 핵심 키워드의 제품 매핑
- **사람관계**: 내담자–상담사·환자–의사 간의 대화 프라이버시 보호 및 대기실 불안 해소
- **소음**: 문틈·얇은 벽을 통과해 새어 나오는 저·중역 모음과 자음 말소리(`200Hz–4kHz`)를 실시간 음향 텍스처로 중화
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

| 항목 | 14일 무료체험 (`trial`) | Solo (월 29,000원) | Clinic (월 79,000원) |
| :--- | :--- | :--- | :--- |
| **연간 결제 시 (20% 할인)** | - | 월 23,200원 | 월 63,200원 |
| **동시 활성 플레이어(존) 수** | 최대 5대 | **1대** | **최대 5대** |
| **4공간 마스킹 + 무한 피아노 엔진** | 포함 | 포함 | 포함 |
| **오프라인 PWA 재생 & 화면 절전 방지** | 포함 | 포함 | 포함 |
| **보이는 프라이버시 안심 디스플레이** | 포함 | 기본 브랜딩 | **병원 로고·안내문 커스텀** |
| **라이트/다크 자동 연동 및 테마 고정** | 포함 | 포함 | 포함 |
| **키오스크 QR 페어링 & 스마트폰 원격 리모컨** | 포함 | 1대 제어 | **최대 5대 멀티존 일괄/개별 제어** |
| **영업시간·요일별 자동 모드 스케줄러** | 포함 | 미포함 | **포함** |
| **선택적 로컬 AI 실시간 음성 감응 모드** | 포함 | 미포함 | **포함** |
| **룸 캘리브레이션 AI (Mode A 단일 기기 + A/B 튜닝)** | 포함 | **포함 (1존)** | **포함 (최대 5존)** |
| **룸 캘리브레이션 AI (Mode B 듀얼 벽 투과 실측 + STI 리포트)** | 포함 | 미포함 | **포함** |

- **플랜 전이 상태 머신 (구독 만료·다운그레이드 안전 규칙)**:
  - 상태 전이: `trialing → active | grace(7일 유예) → restricted → canceled`.
  - `trial(최대 5존) → Solo(1존)` 전환 또는 `Clinic → Solo` 다운그레이드 시, 관리자가 유지할 1개 존을 직접 선택하며 초과 존은 **다음 영업 종료 시각 이후에만 `suspended`로 전환**합니다(**상담·진료 중 즉시 음향 정지 절대 금지**).
  - 키오스크는 마지막 `STATE_SYNC`에 포함된 서명된 권한 만료 시각(`entitlement_expires_at`)을 기준으로 오프라인 유예 기간을 자율 판정합니다.

### 2.5 화면 구성 및 시각·UX 가이드
1. **랜딩페이지 (`/`)**
   - 히어로 섹션 바로 아래 **10초 3단 비교 체험기** 배치 (회원가입 없이 즉시 재생 가능).
   - "녹음 권한 0% · 공사비 0원 · 저작권료 0원" 3대 신뢰 배지.
2. **키오스크 안심 디스플레이 (`/kiosk`)**
   - 미연동 시: 정갈한 페어링 코드 + QR 코드 + "이 기기는 음성 녹음 권한을 사용하지 않습니다" 안내.
   - 연동 후:
     - 상단: 병원 로고(Clinic) 또는 CloudMask 미니 워드마크 + 현재 공간 이름(예: `1층 대기실`).
     - 중앙: 4공간 추상 유기적 비주얼 (`파란하늘·구름` = 포근한 라이트 톤, `깊은바다·협곡` = 차분한 딥 톤, `theme_override`로 고정 가능) + 피아노 타건에 연동된 미세한 빛의 파동.
     - 하단 좌측: 신뢰 배지 — 기본 **"대화 프라이버시 음향 보호 중 · 음성 녹음 기능 없음"**. 감응 모드 ON 시에는 OS 마이크 표시등(iOS 주황 점·Android 초록 아이콘)과 충돌하지 않도록 **"마이크로 주변 소리 크기만 기기 내 실시간 측정 · 녹음·변환·전송 없음 (기기 마이크 표시등이 켜질 수 있음)"**으로 투명 고지하며, 실시간 부스트 수치(`+X.XdB`)는 상담실 발화 강도 부채널 누출을 막기 위해 환자 화면에 노출하지 않습니다(숨김 직원 패널·관리자 화면 전용).
     - 하단 우측: 숨김형 미니 제어 바 (3초 길게 누르기 진입 후 **관리자 PIN 인증** 필수 → 환자 오조작·무단 연결 해제 방지. 로컬 일시정지는 최대 N분 후 자동 재개 및 리모컨 경보 전송, 연결 해제는 PIN 또는 원격 승인 필수).
3. **관리자 리모컨 & 대시보드 (`/app`, `/app/zones`, `/app/schedules`, `/app/billing`)**
   - 모바일 퍼스트 설계(원장님/실장님이 진료실·복도에서 한 손으로 조작).
   - 각 존 카드에서 `협곡 / 깊은바다 / 구름 / 파란하늘` 1탭 전환, 마스킹 강도(0–100%) 및 피아노 밀도(0–100%) 슬라이더, 전체 끄기/켜기.
   - `파란하늘(Blue Sky)`은 `privacy_grade: ambient` 보호 약화 모드로 분류하며, 영업 시간대 전환 시 확인 팝업 및 키오스크 배지 전환("웰컴 음향 재생 중")을 적용합니다.
4. **다국어(i18n) 준비**
   - 모든 UI 카피를 `frontend/messages/ko.json` / `en.json`으로 분리하고 `next-intl` 구조를 적용해 영문판 즉시 배포 가능.

---

## 3. 하이브리드 생성 오디오 엔진 설계서

### 3.1 신호 처리 파이프라인 (Web Audio API — 3개 설계서 공통 단일 그래프)

```mermaid
flowchart LR
    subgraph L1["Layer 1: 4공간 마스킹 베이스 (실시간 DSP)"]
        N["Seamless Pink Noise + DC Block"] --> EQ["Mode Shaping EQ (200Hz-5kHz) + 3-Layer Speech Masker"]
        EQ --> MG["Masking Gain (userLevel × calibOffset × adaptiveBoost)"]
    end

    subgraph L2["Layer 2: 비반복 생성형 피아노"]
        ALG["Markov Harmonic Scheduler"] --> SMP["Grand Piano Sample Buffers (17 Anchors)"]
        SMP --> VEL["Soft-Pedal LPF & Velocity Envelope"]
        VEL --> REV["Dual Convolution Reverb (Click-Free Xfade, RT60 Scaled)"]
        REV --> PG["Piano Gain (0.5x Masker-Follow)"]
    end

    MG --> RB["roomBus"]
    PG --> RB
    RB --> REQ["6-Band RoomCalibrationEq (Peaking × 6)"]
    REQ --> RT["roomNormTrim (In-Band RMS/K-Weighted Norm)"]
    RT --> MASTER["masterGain"]
    MASTER --> HR["headroom (-2dB)"]
    HR --> LIM["Warm Limiter (-2dB thr, ratio 20)"]
    LIM --> CT["ceilingTrim (-1dBFS)"]
    CT --> WD["OutputWatchdog (AnalyserNode 1s RMS/Clock)"]
    CT --> OUT["Clinic Speaker Output (destination)"]
    CT -. "Post-EQ/Post-Limiter Reference Tap" .-> L3["Layer 3: AdaptiveVoiceSensor (Opt-in Local AI)"]
    L3 -. "Boost (+0 to +6dB)" .-> MG
```

- **게인 스테이징 & 크로스페이드 원칙**:
  - 각 `GainNode`(사용자 슬라이더, 캘리브레이션 오프셋, 적응 부스트)는 단일 컨트롤러만 소유해 `AudioParam` 스케줄 경합을 방지합니다.
  - 기본 운용(`level 65`, `vol 65–75`)에서 마스커 피크가 `-13..-11 dBFS`에 머물도록 헤드룸(`-2 dB` + `computeLimiterTrimDb()`)을 확보해 평상시 리미터 펌핑(GR=0)을 방지합니다. 극한 볼륨+부스트 시나리오에서도 마스커 펌핑을 막기 위해 피아노 전용 컴프레서 분리 및 true-peak 안전 리미터(4× 오버샘플링) 확장을 지원합니다.
  - 비상관 노이즈 간 모드 전환은 선형 페이드(-3 dB 구멍) 대신 **equal-power(cos/sin) `1.5초` 크로스페이드**를 적용하며, 리버브 IR 교체는 듀얼 `ConvolverNode` 교차 전환으로 클릭을 제거합니다.
  - 캘리브레이션 연동 시 청취점 `dB(A)` 안전 상한(마스커 `≤ 50 dBA`, 부스트 포함 `≤ 55 dBA`) 가이드를 제공합니다.

### 3.2 Layer 1 — 말소리 명료도(STI) 차폐 마스킹 베이스
- **음향학적 목표**: 벽/문 투과로 유출되는 저·중역 모음(F0/F1·억양, `200–500Hz`)과 단어 뜻을 가르는 자음 핵심 대역(`500Hz–4,000Hz`)을 연속 커버하는 **3-레이어 심리음향 마스커**(Layer 1 연속 스펙트럼 베드 + Layer 2 음절 변조 포먼트 텍스처 + Layer 3 저레벨 배음 패드)로 말소리 명료도를 낮춥니다.
- **8시간 청취 피로 방지**: 공통 상류 대역통과(`500Hz–4kHz`)를 두지 않고 `200Hz–5kHz` 연속 기준 스펙트럼 위에서 모드별 shaping EQ를 적용하며, `6kHz` 이상 치찰음 대역은 부드럽게 감쇄합니다.
- **4공간 프리셋 파라미터**:

| 공간 모드 | 보호 등급 | 핵심 용도 | 마스킹 주파수 프로파일 | 텍스처 변조 | 리버브 성격 |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **협곡 (Canyon)** | `protect` | 상담실 문 앞·복도 | `300Hz–3.8kHz` (중고역 공기감·자음 차폐 강화) | 느린 스테레오 바람 패닝 LFO (`0.08Hz`) | 긴 공간 잔향 (`RT60 ~3.2s`) |
| **깊은바다 (Deep Sea)** | `protect` | 얇은 벽 인접 방 | `250Hz–2.2kHz` 저·중역대 밀도 극대화 | 완만한 수중 로우패스 스윕 (`0.05Hz`) | 깊고 어두운 감쇄 잔향 (`RT60 ~2.4s`) |
| **구름 (Cloud)** | `protect` | 병원 대기실·라운지 | `250Hz–3.0kHz` 균일 핑크 노이즈 + 따뜻한 배음 패드 | 푹신한 볼륨 브리딩 (`0.06Hz`) | 포근한 미디엄 홀 (`RT60 ~2.0s`) |
| **파란하늘 (Blue Sky)** | `ambient` | 개원/마감·오픈 타임 | 마스킹 베이스 `-24dB` 이하로 최소화 (영업시간 전환 시 경고) | 미세한 공기감만 유지 | 맑고 짧은 룸 리버브 (`RT60 ~1.2s`) |

### 3.3 Layer 2 — 비반복 생성형 피아노 엔진
- **음원 자산 전략 (저작권료 0원 & 초경량)**:
  - 오픈 라이선스 어쿠스틱 그랜드 피아노(Salamander Grand Piano, **CC-BY-3.0** — 앱 정보/푸터에 저작자 크레딧 필수 표기)에서 **단3도(3반음) 간격 17개 앵커 노트(`C2`–`C6`, 양 끝 포함 `48/3 + 1 = 17`)**를 경량 압축(OGG/AAC, 총 `~2.6MB`)해 PWA Cache Storage에 캐싱.
  - 샘플 로딩 중이거나 오프라인 초기 실행 시에는 Web Audio 물리 모델링/FM 소프트 피아노 신스로 0.1초 만에 끊김 없이 폴백.
- **무한 비반복 작곡 알고리즘 (Harmonic Engine)**:
  - 고정 루프 금지. 상태 전이 확률 행렬(Markov Chain)이 매 4~8초마다 다음 화성과 분산 화음을 실시간 생성.
  - **공간별 화성 규칙**:
    - `파란하늘`: C/F Lydian, 밝은 Major9·Add9 개방 보이싱, 템포 `64–72 BPM`
    - `구름`: Pentatonic / Maj7 4도 보이싱, 부유하는 리듬, 템포 `52–60 BPM`
    - `깊은바다`: D/A Dorian 저음역(`C2–G4`) 중심, 극도로 여유로운 잔향, 템포 `42–50 BPM`
    - `협곡`: 넓은 5도·옥타브 간격의 여백 있는 타건 + 부드러운 메아리 딜레이, 템포 `48–56 BPM`
  - **인간화(Humanization)**: 음표별 미세 타이밍 흔들림(`±35ms`), 부드러운 벨로시티 곡선, 펠트 피아노(Soft Pedal) 로우패스 적용.

### 3.4 Layer 3 — 프라이버시 우선 선택적 로컬 음성 감응 모드
- **기본 상태 (`fft_enabled = false`)**: 브라우저의 `navigator.mediaDevices.getUserMedia` API 자체를 호출하지 않음 → 브라우저 탭에 마이크 사용 표시등 0%.
- **선택 활성화 시 (`Clinic` / `trial` 플랜, 현장 PIN 승인 선행)**:
  - **주 엔진 (`AdaptiveVoiceSensor`)**: `ceilingTrim` 후단 참조 신호를 이용한 3-스레드 로컬 AI 파이프라인(AudioWorklet → Worker GCC-PHAT + Subband NLMS + Silero VAD v5 + SpeechBoostController)으로 자기 출력 양성 피드백을 차단합니다. 상세 규격은 [`LOCAL_VOICE_AI_DESIGN.md`](./LOCAL_VOICE_AI_DESIGN.md)를 따릅니다.
  - **권한 부여 경로 분리**: 원격 `fft_enabled = true` 토글로 대기실 환자 앞에 권한 팝업이 뜨는 것을 금지합니다. 키오스크 현장에서 관리자 PIN 세션으로 내장 마이크 권한을 선행 허용(`permissions.query === 'granted'` 하트비트 보고)한 기기에서만 원격 토글을 허용합니다.
  - **폴백 안전 규칙 (`LocalFftSensor`)**: AI Worker 실패 시 유선 환경에서만 선형 전력 평균 기반 폴백(최대 `+2 dB` 캡 + 고착 감시 리셋)으로 전환하며, 블루투스(`outputLatency > 60ms`) 환경에서는 자기증폭 방지를 위해 폴백 대신 감응 `off`(고정 레벨 유지)로 안전 강등합니다.
  - **오디오 미저장**: 원본 PCM은 파일 저장·IndexedDB 기록·네트워크 전송을 일절 하지 않습니다.

### 3.5 Layer 4 — 랜딩페이지 10초 3단 비교 체험기
- **시뮬레이션 음원**: 얇은 문 너머로 들리는 듯한 한국어 상담 대화 모의 샘플(개인정보 없는 연기 음성, `2.6kHz` 로우패스 + 룸 리버브로 벽 투과 특성 재현).
- **3단 즉시 전환 (equal-power 크로스페이드 `200ms`)**:
  1. `마스킹 꺼짐`: 대화 내용이 또렷하게 들려 민망함을 즉시 체감.
  2. `일반 피아노 BGM`: 멜로디 사이 빈틈마다 대화 단어가 그대로 뚫고 나옴을 체감.
  3. `CloudMask 엔진`: 4공간 마스킹 베이스 + 생성형 피아노가 겹치며 말소리의 뜻이 사라지고 평온한 공간음만 남음을 10초 안에 체감(효능 문구는 캘리브레이션 실측/합성 SII 개선치에 근거해 표기).

### 3.6 현장 무중단 안정성 (PWA Reliability & Silent-Failure Guard)
- **오디오 상태 머신 & 출력 워치독 (`OutputWatchdog`)**:
  - 상태: `locked(제스처 필요) → starting → running → degraded → recovering`.
  - `ceilingTrim` 후단에 연결한 `AnalyserNode`로 **1초마다** 실제 출력 RMS(`> 바닥값`)와 `AudioContext.currentTime` 단조증가를 검증합니다.
  - iPadOS 자동재생 잠금·전화/Siri 인터럽션·무음 스위치 등으로 무음(`locked`/`degraded`)이 감지되면 하트비트를 기다리지 않고 즉시 리모컨으로 푸시 경보를 발송하고, 키오스크 전체화면에 *"터치하면 보호 음향이 다시 시작됩니다"* 복구 오버레이를 표시합니다.
  - `navigator.audioSession.type = 'playback'` 설정(지원 브라우저), `statechange` 시 `resume()` 자동 재시도, 일시정지는 `AudioContext.suspend()` 대신 게인 0 램핑으로 컨텍스트 잠금을 예방합니다.
- **Service Worker 캐시 레지스트리 & 영속성**:
  - 캐시 레지스트리를 `app-shell`, `audio`, `cloudmask-ml-<manifestHash>` allowlist로 관리해 activate 시 타 캐시 삭제를 방지하고, **재생 중에는 `skipWaiting`/자동 reload를 금지**합니다(영업 종료 후 적용).
  - 키오스크는 설치형 PWA를 필수로 안내하고 `navigator.storage.persist()`를 요청해 결과를 하트비트로 보고합니다(iOS Safari 비설치 7일 축출 대비).
- **Screen Wake Lock API**: `visibilitychange`로 화면 복귀 시 Wake Lock을 자동 재획득하며, iPad Guided Access / Android 키오스크 모드 배포 가이드를 제공합니다.
- **서버 권위 + 오프라인 자율 스케줄 실행**: 온라인 시 서버(`scheduler.py`, 병원 타임존 기준 ISO 요일 `1=월..7=일`)가 단일 권위를 가지며, 오프라인 단절 중에는 마지막 동기화된 `schedules` 배열을 로컬에서 자율 실행하고 재연결 시 `rev` 기반 결정적 유효 상태 함수로 정합합니다.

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
│   │   ├── sw.js                   # 앱 셸·오디오·버전화 ML 캐시(cloudmask-ml-<hash>)
│   │   ├── worklets/
│   │   │   └── voice-capture.worklet.js # AudioWorklet (16kHz 캡처/리샘플링)
│   │   ├── ml/                     # 온디맨드 로컬 AI 자산 (기본 0 bytes)
│   │   │   ├── silero_vad_v5.onnx
│   │   │   └── ort/1.31.1/         # 버전화 WASM SIMD 런타임
│   │   └── audio/
│   │       ├── piano/              # 경량 어쿠스틱 피아노 앵커 샘플 17개 (C2–C6)
│   │       ├── ir/                 # 4공간 컨볼루션 리버브 IR
│   │       └── demo/               # 10초 비교 체험기용 모의 대화/일반 BGM 샘플
│   ├── messages/
│   │   ├── ko.json                 # 한국어 기본 리소스
│   │   └── en.json                 # 영문 리소스
│   └── src/
│       ├── app/
│       │   ├── page.tsx            # SEO 랜딩 + 10초 3단 비교 체험기
│       │   ├── kiosk/page.tsx      # 로그인 없는 대기실 안심 디스플레이 (PWA)
│       │   └── app/                # 원장님/실장님 리모컨·존·스케줄·캘리브레이션·결제
│       ├── audio/
│       │   ├── biquadMath.ts       # 공유 RBJ Biquad/PSD 순수 수학 모듈
│       │   ├── CloudMaskEngine.ts  # 마스터 Web Audio 컨트롤러 + OutputWatchdog
│       │   ├── SpaceMasker.ts      # 4공간 3-레이어 심리음향 마스킹 모듈
│       │   ├── PianoGenerator.ts   # Markov 기반 무한 피아노 연주 모듈
│       │   ├── LocalFftSensor.ts   # 유선 전용 폴백 감응 모듈 (+2dB 캡)
│       │   ├── voice/              # 로컬 음성 감지 AI (AdaptiveVoiceSensor, Worker 등)
│       │   └── calibration/        # 룸 캘리브레이션 AI (RoomCalibrator, Worker, Solver 등)
│       └── lib/                    # API 클라이언트, WebSocket 지터 재연결 훅, i18n
└── backend/                        # Python 3.12 + FastAPI + SQLAlchemy 2.0 + Alembic
    ├── pyproject.toml
    ├── alembic/                    # DB 마이그레이션 (0001~0003+)
    └── app/
        ├── main.py                 # FastAPI 엔트리포인트 + CORS/Lifespan/WS
        ├── core/                   # 설정, JWT 보안, 비밀번호 해싱, 레이트리밋
        ├── models/                 # SQLAlchemy ORM 모델
        ├── schemas/                # Pydantic v2 엄격 검증 스키마
        ├── api/v1/                 # auth, clinics, zones, kiosks, schedules, billing
        ├── ws/                     # Kiosk <-> Remote 브로커 (단일→Redis Pub/Sub 확장)
        └── services/               # 토스페이먼츠 멱등 빌링, 플랜 권한 검증, 서버 스케줄러
```

- **수평 확장(멀티 워커) 및 결제 무결성 원칙**:
  - 현행 단일 프로세스 인메모리 `ConnectionManager`는 멀티 워커 환경에서 브로드캐스트 유실($1 - 1/W$)을 유발하므로, 프로덕션 멀티 워커 전환 시 **Redis Pub/Sub(소규모는 PG `LISTEN/NOTIFY`)** 백플레인을 도입해 `zone:{id}`·`clinic:{id}` 채널로 팬아웃합니다.
  - 과금 CRON은 Lifespan 워커마다 중복 실행되지 않도록 **전용 단일 워커 또는 `pg_try_advisory_lock`**으로 보호하며, 결정적 `order_id` (`sub_{id}_{period_start}`), 토스 `Idempotency-Key` 헤더, DB `UNIQUE(subscription_id, period_start)` 제약으로 이중 결제를 원천 차단합니다.

---

## 5. 데이터베이스 스키마 (PostgreSQL)

### 5.1 ER 다이어그램

```mermaid
erDiagram
    USERS ||--o{ CLINICS : owns
    CLINICS ||--o{ CLINIC_MEMBERS : grants_role
    USERS ||--o{ CLINIC_MEMBERS : participates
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

    CLINIC_MEMBERS {
        uuid clinic_id FK
        uuid user_id FK
        string role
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
        boolean calibration_enabled
        jsonb calibration_profile
        jsonb calibration_backup
        bigint rev
        timestamptz updated_at
    }

    KIOSK_DEVICES {
        uuid id PK
        uuid zone_id FK_UK_NULLABLE
        string device_token_hash UK
        string pairing_code UK_PARTIAL_PENDING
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
- **`clinic_members` (`[역할 분리 개정]`)**: "Clinic 총괄실장" 페르소나가 원장 계정·결제 화면을 공유하지 않도록 `role ∈ {owner, manager, operator}`(`UNIQUE(clinic_id, user_id)`) 멤버십으로 권한을 분리합니다.
- **`subscriptions.toss_billing_key_enc`**: 토스페이먼츠 빌링키는 애플리케이션 레벨 암호화(Fernet/AES-GCM) 후 저장. `plan_tier`는 `trial | solo | clinic`, `status`는 `trialing | active | grace | past_due | restricted | canceled`.
- **`zones`**:
  - `space_mode`: `canyon | deep_sea | cloud | blue_sky`, `theme_override`: `auto | light | dark`.
  - `calibration_enabled / calibration_profile / calibration_backup`: Alembic `0003_zone_calibration.py`로 추가([`ROOM_CALIBRATION_AI_DESIGN.md`](./ROOM_CALIBRATION_AI_DESIGN.md) §6.1 참조).
  - `rev` (`[동시성 개정]`): REST `PATCH`와 WS `COMMAND` 이중 쓰기 경합을 막기 위해 낙관적 동시성(`UPDATE … WHERE rev = :expected`) 및 단조 증가 `STATE_SYNC.rev` 적용을 정의합니다. 신규 존 생성 시 구독 행 `SELECT … FOR UPDATE` 잠금으로 `max_zones` TOCTOU를 차단합니다.
- **`kiosk_devices`**:
  - `zone_id`는 **`unique=True, nullable=True`**(미페어링 시 `NULL`, 페어링 시 존당 최대 1대, 현행 `entities.py` 일치).
  - `pairing_code`는 현행 6자리 숫자 → **8자리 Crockford Base32(약 40 bit) + 부분 유니크 인덱스 `UNIQUE(pairing_code) WHERE status='pending'`** 및 만료 배치 정리(`pairing_code=NULL, status='expired'`)로 코드 고갈 DoS를 원천 차단합니다.
- **`schedules.days_of_week`**: **ISO 8601 요일(`1=월 … 7=일`, 하위 호환 `0=일` 허용)**을 단일 규약으로 고정합니다(현행 `backend/app/services/scheduler.py` 일치). JS `getDay()`와 Python `weekday()` 불일치로 하루 어긋나는 버그를 방지하기 위해 서버·프론트 공통 테스트 벡터를 유지합니다.

---

## 6. REST API & WebSocket 명세 (FastAPI)

### 6.1 REST API 엔드포인트 (`/api/v1`)

| 그룹 | Method & Path | 설명 | 인증 |
| :--- | :--- | :--- | :--- |
| **Auth** | `POST /auth/signup` | 이메일 가입 + 기본 Clinic + 14일 `trial` 구독 + 기본 존 1개 자동 생성 | 공개 |
| | `POST /auth/login` / `POST /auth/refresh` | Access JWT(15분) + HttpOnly Refresh 쿠키 발급 | 공개 |
| | `POST /auth/ws-ticket` | `[보안 개정]` 30초 유효 1회용 WS 핸드셰이크 티켓 발급(URL 쿼리 JWT 노출 제거) | JWT / Device Token |
| **Clinic** | `GET /clinics/me` · `PATCH /clinics/me` | 병원명, 기본 테마, 안심 디스플레이 안내문 수정 | JWT (`owner`/`manager`) |
| | `POST /clinics/me/logo` | 병원 로고 이미지 업로드 (`Clinic` / `trial` 전용) | JWT (`owner`/`manager`) |
| **Zones** | `GET /zones` · `POST /zones` | 존 목록 조회 및 신규 존 생성 (`FOR UPDATE` + 플랜별 `max_zones` 검증) | JWT |
| | `PATCH /zones/{zone_id}` | 모드·볼륨·테마·감응 변경 (`rev` 검증) → DB 저장 후 WS 브로드캐스트 | JWT |
| | `DELETE /zones/{zone_id}` | 존 삭제 및 페어링된 키오스크 연결 해제 | JWT |
| | `PUT/PATCH/POST/DELETE /zones/{zone_id}/calibration*` | 룸 캘리브레이션 저장·토글·롤백·초기화 ([`ROOM_CALIBRATION_AI_DESIGN.md`](./ROOM_CALIBRATION_AI_DESIGN.md) §6.4) | JWT + 플랜 검증 |
| **Kiosk** | `POST /kiosks/register` | 태블릿 최초 접속 시 익명 `device_token` + 페어링 코드 발급 (레이트리밋 + 챌린지 적용) | 공개 |
| | `POST /kiosks/pair` | 관리자 폰에서 코드 + `zone_id` 제출(테넌트 소유 검증 + 코드당 5회 실패 무효화 + 키오스크 SAS 확인) | JWT |
| | `POST /kiosks/{zone_id}/unpair` | 분실·교체된 공용 태블릿 즉시 연결 해제 (토큰 무효화 + 활성 WS 즉시 `4403` 종료) | JWT |
| | `GET /kiosks/me/bootstrap` | 키오스크 재접속 시 현재 존 상태 + 병원 로고 + 로컬 스케줄 + 서버 시각 오프셋 동기화 | Device Token |
| **Schedules** | `GET /zones/{zone_id}/schedules` · `POST` · `DELETE` | 영업시간별 자동 모드 전환 스케줄 관리 (`Clinic` / `trial` 전용, ISO 요일) | JWT |
| **Billing** | `POST /billing/toss/issue-key` | 토스페이먼츠 `authKey`로 빌링키 발급 및 멱등 첫 결제 실행 | JWT (`owner`) |
| | `PATCH /billing/plan` / `POST /billing/cancel` | `Solo ↔ Clinic` 플랜 변경 및 구독 해지 예약 | JWT (`owner`) |
| | `GET /billing/history` | 결제 내역 및 영수증 URL 조회 | JWT (`owner`) |

### 6.2 실시간 WebSocket 프로토콜 (키오스크 페어링 & 원격 리모컨)

```mermaid
sequenceDiagram
    participant T as 대기실 태블릿 (/kiosk)
    participant API as FastAPI 서버
    participant P as 원장님 폰 (/app)

    T->>API: POST /kiosks/register (레이트리밋/챌린지)
    API-->>T: device_token + 8자리 Base32 코드
    T->>API: WSS /ws/kiosk (1회용 ws-ticket 또는 첫 프레임 AUTH)
    P->>API: POST /kiosks/pair {code, zone_id} (소유권 검증 + SAS 발행)
    API-->>T: WS EVENT: PAIRING_SAS_CONFIRM {clinic_name, sas_2digit}
    Note over T,P: 키오스크·관리자 폰 SAS 일치 확인 후 페어링 확정
    API-->>T: WS EVENT: PAIRING_COMPLETED + 초기 존 상태/로고/스케줄/server_time
    API-->>P: 200 OK (페어링 완료)
    P->>API: WSS /ws/remote (1회용 ws-ticket 또는 첫 프레임 AUTH + Origin 검증)
    P->>API: WS CMD: COMMAND_UPDATE_ZONE {zone_id, expected_rev, space_mode: "canyon", masking_level: 75}
    API->>API: 테넌트·역할·플랜 인가 + rev 낙관적 업데이트
    API-->>T: WS EVENT: STATE_SYNC {rev, space_mode: "canyon", masking_level: 75}
    T->>T: 수신 ≤0.3초 내 equal-power 1.5초 크로스페이드 시작
    T-->>API: WS ACK: HEARTBEAT {rev, is_playing: true, audio_state: "running", sensor_mode: "ai", mic_permission: "granted"}
    API-->>P: WS EVENT: DEVICE_STATUS {zone_id, online: true, audio_state: "running", sensor_mode: "ai"}
```

#### 보안·세션·동기화 규칙 (`[보안·분산 개정]`)
- **인증 & 폐기 전파**:
  - 장수명 자격증명(`device_token`, `jwt`)은 URL 쿼리(`?token=...`)에 노출하지 않고 **30초 1회용 `ws-ticket`** 또는 **연결 직후 첫 프레임 `AUTH`(10초 내 미수신 시 `4401` 종료)**로 전환합니다.
  - 핸드셰이크 시 **Origin allowlist(CSWSH 방어)**를 검증하며, 모든 수신 명령마다 `authorize(user, clinic_id, zone_id, action)` 테넌트·역할·플랜 인가를 수행합니다.
  - Access JWT 만료(`exp`)에 맞춰 `REAUTH` 프레임을 요구하고, `unpair`·로그아웃·역할 변경·구독 `restricted` 이벤트 발생 시 pub/sub로 전파해 열려 있는 WS를 즉시 `4403`으로 강제 종료합니다.
- **스케줄 ↔ 수동 조작 권위 모델 (`[현행 scheduler.py 반영 + 개정]`)**:
  - 서버(`backend/app/services/scheduler.py`)가 병원 타임존(`clinics.timezone`) 기준으로 가장 최근 스케줄 발화 시각(`latest_firing`)을 평가하며, **`Zone.updated_at`보다 이후에 발화한 스케줄만 적용**합니다(수동 조작이 다음 스케줄 발화까지 우선 유지).
  - 오프라인 중 키오스크가 로컬 스케줄을 적용한 경우 `APPLIED {rev, source: "schedule", at}`를 기록하고, 재연결 시 서버와 동일한 결정적 유효 상태 함수로 정합합니다.
- **장애 및 재연결 규칙**:
  - 키오스크는 `30초`마다 `HEARTBEAT` 송신(단, `OutputWatchdog`가 무음/오류 감지 시 즉시 송신). 연결 끊김 시 **full-jitter 지수 백오프**(`sleep = rand(0, min(15s, 1s · 2^n))`)로 재연결해 배포 시 동시 접속 폭주(thundering herd)를 방지합니다.
  - WebSocket이 끊겨도 **오디오 엔진은 절대 멈추지 않으며**, 마지막 `STATE_SYNC`와 로컬 `schedules` 기준으로 자율 동작을 유지합니다.

---

## 7. 단계별 MVP 개발 로드맵

| 단계 | 목표 & 산출물 | 완료 검증 기준 |
| :--- | :--- | :--- |
| **Phase 1: 코어 음향 & 디스플레이** | 모노레포 스캐폴딩 + **하이브리드 Web Audio 엔진(17 앵커, equal-power 페이드)** + **10초 3단 비교 체험기** + **4공간 보이는 안심 디스플레이** | 합성 음향 하네스 기준 SII/Privacy Index 목표(`≤ 0.20`) 및 4공간 음질·클리핑 0건 검증 |
| **Phase 2: 인증·키오스크·원격 제어·오프라인** | FastAPI + PostgreSQL + **JWT 인증·WS 티켓/권한** + **보안 페어링(SAS)** + WebSocket 원격 리모컨 + **서버 권위 ISO 스케줄러** + **SW 오프라인 캐싱 & OutputWatchdog** | 원격 모드 전환 시 명령 수신 → 크로스페이드 **시작 `≤ 0.3초`**(equal-power `1.5초` 페이드), 오프라인 무중단 재생 및 무음 경보 E2E 통과 |
| **Phase 3: PLG·결제·로컬 AI·룸 캘리브레이션** | 14일 무료체험·플랜 전이 상태 머신, 병원 로고 업로드, 토스페이먼츠 멱등 정기결제, **로컬 음성 감지 AI**, **룸 캘리브레이션 AI**, i18n | 가입 → 체험 → 페어링 → 캘리브레이션/로컬 AI → 결제 → 오프라인 재생 E2E 및 벤치마크(T1–T7, A0, C1–C7) 전체 통과 |

> [!TIP]
> **확장 시나리오 (v2 이후)**: 동일한 FastAPI + Web Audio 아키텍처 위에서, 향후 **78만 번째(상담원 헤드셋 폭언 감쇄·회복)** 및 **150만 번째(주거 층간소음 완충)** 모듈을 별도 클라이언트 모드만 추가해 자연스럽게 확장할 수 있습니다.
