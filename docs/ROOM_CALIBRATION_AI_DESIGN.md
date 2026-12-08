# CloudMask 상담실 맞춤 음향 캘리브레이션 AI 설계서 (Room Calibration AI)

> **한 줄 정의**: 기본 마이크 권한 0%·음성 미저장 원칙을 100% 유지하면서, 영업 전 빈 공간에서 1회 계측(Mode A 단일 기기 ~25초 또는 Mode B 2단계 참조+투과 실측 ~45초)만으로 **스피커 왜곡·방 잔향($RT_{60}$)·벽/문 투과 손실 $TL(f)$**을 분석하고, ANSI S3.5(SII) 기반 Privacy Index 제약 최적화 + 선택적 20초 양방향 A/B 선호 튜닝으로 **상담실마다 고유한 마스커 EQ·피아노 잔향·안전 볼륨 프로필**을 생성·적용하는 하이브리드 음향 캘리브레이션 엔진 설계서입니다.

---

## 1. 확정된 핵심 의사결정 요약 (`/grill-me` 합의안)

| 영역 | 확정된 의사결정 | 설계 근거 |
| :--- | :--- | :--- |
| **현장 계측 시나리오** | **2단 계측 (Mode A 단일 기기 ≤25초 + Mode B 2단계 참조·벽 투과 실측 ≤45초)** | 1인 원장님도 빠르게 세팅하면서, Mode B 2단계(1m 기준 참조 → 상담실 투과)로 폰 스피커 롤오프·기종 편차를 상쇄해 실제 $TL(f)$ 정밀 실측 |
| **AI · 최적화 전략** | **하이브리드 2단계 확장형 (`CalibrationSolver` 플러그인 인터페이스)** | 1차: 단일 dBFS 기준계 + SII 기반 Privacy Index 제약 최적화(`ΔL_K ≤ +4.0 LU`) + 양방향 A/B 선호 튜닝<br>2차: 합성 RIR·벽체 학습 경량 ONNX 공간 추론기를 버전화 `/public/ml/ort/` WASM 위에 무중단 교체 |
| **DSP 개입 깊이** | **풀 어쿠스틱 적응 (4공간 모드·스케줄 전환 시 공통 유지)** | 마스터 6밴드 룸 보정 EQ + `SpaceMasker` 투과 대역 오프셋(`ceilingHz`/`tiltDb`/`bodyPeakDb`/`textureRelDb`) + `PianoGenerator` 실측 $RT_{60}$ 연동 리버브 감쇄 + 추천 슬라이더·스피커 안전 볼륨 상한 |
| **UX 진입점 & 실행 동선** | **관리자 `/app` 원격 주도 + 키오스크 현장 직원 PIN/2초 롱프레스 승인 필수** | 원격 무인증 핫마이크를 원천 차단하고, 측정 중 전체화면 안내·1탭 중단·배경 첫 2s VAD 점유 중단을 집행 |
| **프라이버시 UX & 결과 노출** | **이중 노출 분리 (`/app` 상세 리포트 vs `/kiosk` 투명 안심 배지)** | `/app`에는 보호 등급(`A+/A/B/C`)·추정 차폐율·잔향/스피커 진단·±0.5 LU Before/After·배치 팁 제공. `/kiosk`는 측정 중 전체화면 고지, 평상시 안심 배지만 표시 |
| **요금제 권한 배치** | **계층형 차등 (`Solo` 기본 보정 / `Clinic`·`trial` 정밀 보정 + 듀얼 실측)** | `Solo`(1존)도 Mode A + A/B 튜닝으로 즉각적 가치 체감, `Clinic`·`trial`은 멀티존 + Mode B 듀얼 실측 + 상세 리포트로 업셀 |
| **데이터 저장 & 프라이버시** | **존별 최신 프로필 + 직전 백업(단방향 롤백용)만 DB 저장, 원음·외부 학습 수집 0%** | 순수 수치 JSON(일반 `< 4KB`, 서버 하드캡 `≤ 8KB`)만 `Zone`에 보관, `DELETE` 시 프로필·백업 원자적 즉시 삭제 |

---

## 2. 음향 문제 정의 및 정량 목표 KPI

### 2.1 현재 고정 프리셋의 한계
현재 [`frontend/src/audio/SpaceMasker.ts`](../frontend/src/audio/SpaceMasker.ts)는 3-레이어 마스커를 RBJ biquad 전달함수 적분(`computeCalibration`)으로 **디지털 dBFS 기준** 정밀 보정합니다. 그러나 실제 한국 심리상담센터·병원 현장에서는 4가지 물리 변수가 음질을 크게 좌우합니다.

1. **스피커 음색 왜곡과 저역 한계**: 보급형 블루투스 스피커나 아이패드 내장 스피커는 `220Hz` 이하가 급락하고 `1.5–3kHz`가 `+5~+8dB` 치솟아, 8시간 청취 시 귀가 피곤하거나 볼륨을 높이면 찢어짐(THD 급증)이 발생합니다.
2. **공간 잔향($RT_{60}$) 중복**: 유리 파티션·타일 바닥 복도는 자체 잔향이 `0.8–1.2s`에 달합니다. 여기에 [`PianoGenerator.ts`](../frontend/src/audio/PianoGenerator.ts)의 합성 리버브(`RT60 2.0–3.2s`)가 그대로 더해지면 소리가 뭉개지고 울림 피로가 커집니다.
3. **벽/문 구조별 상이한 말소리 투과 스펙트럼 $T_{\text{wall}}(f)$**:
   - **유리 파티션 / 문틈 누출**: `1.0–3.5kHz` 자음이 선명하게 새어 나와 단어 뜻이 그대로 전달됨.
   - **석고 가벽 / 두꺼운 목문**: `2kHz` 이상은 자연 감쇄되고 `250–900Hz` 저중역 모음(F1)만 먹먹하게 투과됨 → 고역 마스킹을 높이면 귀만 피곤함.
4. **원장님의 설정 부담(Guesswork)**: 방음 공사 없이 "어느 모드, 어느 볼륨이 안전한지" 감으로 맞춰야 하며, 너무 낮으면 대화 유출, 너무 높으면 대기실 소음 컴플레인이 발생합니다.

### 2.2 정량 목표 KPI

| 지표 | 목표 기준 | 비고 |
| :--- | :--- | :--- |
| **말소리 명료도 저하 (SII 기반 Privacy Index)** | 목표 최종 **`PI ≤ 0.20` (`A+` 경계 `0.18`)**, 심각 누출 방 **`ΔPI ≥ 0.12`** | ANSI S3.5 15밴드 SII + 잔향 MTF 근사(내부 필드명 `estimated_sti_*` 호환 유지, IEC 60268-16 STI와 용어 구분), **대기실 쾌적 상한 BS.1770 `ΔL_K ≤ +4.0 LU` 준수** |
| **스피커·룸 피크 평탄화** | `160Hz–4kHz` 1/3옥타브 피크 **`≥ 4 dB` 감쇄**, 딥 과보정 방지 | 전 구간·서버 공통 부스트 상한 **`+3.5 dB`**, 딥(`<-6 dB`) 인접 `±0.6 oct` **`≤ +1.0 dB`** |
| **잔향 시간($RT_{60}$) 추정 정확도** | `0.25s–1.8s` 합성 RIR 구간 상대 오차 **`≤ ±15%`** | Lundeby 노이즈 플로어 절단 + 직접음(DRR) 제외 Schroeder 적분 |
| **스피커 왜곡(THD) & 청각 안전 보호** | `THD > 5%` 또는 `min(H(160), H(200)) < -10 dB` → `safeMaxVolume ∈ [72, 80]` | 프로브 음압 **`≤ 70 dBA`** 하드캡, 측정·적용 중 디지털 클리핑 **0건** |
| **현장 소요 시간 & 연산 지연** | Mode A **`≤ 25초`**, Mode B **`≤ 45초`**(2단계 참조 포함), Worker 연산 **`< 400ms`** (워밍업 중앙값 `< 40ms`) | iPad / 보급형 안드로이드 태블릿 기준 |
| **프라이버시 & 번들 비용** | 오디오 송신/저장 **`0 bytes`**, 완료 즉시 캘리브레이션 리스 해제 | 미사용 사용자(랜딩/평상시) 추가 다운로드 **`0 bytes`** |

---

## 3. 전체 시스템 아키텍처 및 세션 상태 머신

### 3.1 컴포넌트 및 스레드 토폴로지

```mermaid
flowchart LR
    subgraph Admin["관리자 스마트폰 / PC (/app)"]
        WIZ["CalibrationWizard UI\n(Mode A/B 선택 · 진행률 · 리포트)"]
        LTASS["LTASSProbePlayer\n(Mode B 전용: 제스처 언락 + 로컬 카운트다운 + 처프 마커)"]
        AB["PreferenceTuner UI\n(20초 양방향 A/B 선호 튜닝 · ±0.5 LU 매칭)"]
    end

    subgraph Server["FastAPI 백엔드 (WS + PostgreSQL + Redis 확장)"]
        RELAY["ws_manager\nCalibrationSession (owner 바인딩 · 측정 리스 / 튜닝 드래프트 분리)"]
        DB["PostgreSQL zones\ncalibration_profile / backup / revision"]
    end

    subgraph Kiosk["대기실 공용 태블릿 (/kiosk PWA)"]
        BANNER["현장 직원 승인 배너\n(권한 상태 무관 PIN/2s 롱프레스 필수)"]
        ORCH["RoomCalibrator\n(로컬 상태별 워치독 · MicBroker 리스 · 엔진 제어)"]
        PROBE["EssProbeGenerator\n(100Hz–6kHz ESS 스윕, ≤200Hz -12dB 테이퍼)"]
        WKLT["voice-capture.worklet.js\n(16kHz Raw Mic + Ref 동기 캡처)"]
        WORKER["room-calibration.worker.ts\n(Farina RIR · RT60 · THD · SII/PI Solver)"]
        ENG["CloudMaskEngine\n(roomBus → RoomEq → roomNormTrim → masterGain → ceilingTrim)"]
    end

    WIZ <-->|"WSS /ws/remote\nCALIBRATION_*"| RELAY
    AB -->|"CALIBRATION_PREVIEW (DTO 검증)"| RELAY
    RELAY <-->|"WSS /ws/kiosk\nCALIBRATION_*"| ORCH
    WIZ -->|"PUT /zones/{id}/calibration (draft 해시 대조)"| DB
    DB -->|"STATE_SYNC"| ENG

    LTASS -. "Mode B 2단계: 1m 기준 재생 → 문 닫고 투과 재생" .-> WKLT
    ORCH --> BANNER
    ORCH --> PROBE
    PROBE -->|"masterGain·limiter·ceilingTrim 동일 경로 → Ref 탭"| WKLT
    WKLT -. "MessageChannel\nFloat32Array[1024]" .-> WORKER
    WORKER -. "스칼라 프로필 JSON (<4KB)" .-> ORCH
    ORCH --> ENG
```

### 3.2 캘리브레이션 세션 상태 머신 (`[설계 개정 P0]`)

- **세션 수명 2단계 분리**: 단일 `120s` TTL은 Mode B 실소요 시간 + 원장 이동 + A/B 튜닝을 수용할 수 없으므로, 세션을 **① 측정 리스(Measurement Lease: 마이크 ON, 10초 heartbeat 갱신, 하드캡 180초)**와 **② 튜닝 드래프트(Tuning Draft: 마이크 OFF, TTL 10분)**로 완전 분리합니다.
- **키오스크 독립 로컬 워치독 & 전 상태 탈출 전이**: 서버 단절 시 취소 브로드캐스트가 끊긴 키오스크에 도달할 수 없으므로, **키오스크가 상태별 데드라인**(`MIC 30s / AMBIENT 8s / SWEEP 25s / PLACEMENT 60s / LEAKAGE 20s`)을 서버와 독립 집행하며, **모든 활성 상태에서 `* → ABORTING` 전이**(`visibilitychange`, `pagehide`, WS close, heartbeat 2회 누락)를 보장합니다.
- **현장 승인 필수 & 핫마이크 차단**: 감응 모드가 이미 ON이라 마이크 권한이 허용된 기기라도 원격 명령만으로 대기실 마이크를 여는 것을 금지합니다. 항상 **키오스크 현장 직원 PIN 또는 2초 롱프레스 승인**을 거쳐야 하며, 영업 스케줄 동작 중 `START`는 차단합니다.
- **리소스 복원**: 캘리브레이션은 `MicBroker`에서 raw 리스만 획득·반납하며, `AWAITING_ROOM_PLACEMENT` 대기 중에는 `track.enabled = false` + Worklet 게이트를 적용합니다. `PREVIEW_AB_TUNING` 이탈 시 영속 프로필로 자동 복귀합니다.

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> AWAITING_STAFF_APPROVAL: CALIBRATION_START (영업시간 외, 존당 3회/10분 제한)
    AWAITING_STAFF_APPROVAL --> MEASURING_AMBIENT: 현장 직원 PIN/2s 롱프레스 + 마이크 허용 (30s 데드라인)
    AWAITING_STAFF_APPROVAL --> ABORTING: 거부 / 30s 타임아웃
    MEASURING_AMBIENT --> MEASURING_SWEEP: 배경소음 5s 완료 (첫 2s VAD 점유 감지 시 즉시 ABORT)
    MEASURING_SWEEP --> SOLVING: Mode A 완료 (ESS + 잔향꼬리, 25s 데드라인)
    MEASURING_SWEEP --> AWAITING_ROOM_PLACEMENT: Mode B 선택 시 (마이크 게이트 OFF, 60s 데드라인)
    AWAITING_ROOM_PLACEMENT --> MEASURING_REF_AND_LEAKAGE: Mode B 2단계 (1m 기준 재생 → 상담실 투과 재생, 폰 15s grace)
    MEASURING_REF_AND_LEAKAGE --> SOLVING: 투과 계측 완료 → 즉시 측정 리스 종료(마이크 OFF)
    SOLVING --> PREVIEW_AB_TUNING: Worker 최적화 완료 (<400ms) → 튜닝 드래프트(10분 TTL)
    PREVIEW_AB_TUNING --> APPLIED: 원장님 '적용하기' (PUT /calibration + draft 해시 검증)
    PREVIEW_AB_TUNING --> ABORTING: 취소 / 이탈 / 10분 만료 (영속 프로필 복귀)
    MEASURING_AMBIENT --> ABORTING: VAD 사람 음성 / 과소음 / 단절 / 숨김
    MEASURING_SWEEP --> ABORTING: 무출력 / >70dBA 안전차단 / 단절 / 숨김
    AWAITING_ROOM_PLACEMENT --> ABORTING: 60s 만료 / 단절 / 숨김
    MEASURING_REF_AND_LEAKAGE --> ABORTING: 20s 만료 / 단절 / 숨김
    SOLVING --> ABORTING: Worker 오류 / 단절
    ABORTING --> IDLE: 리스 해제 + 버퍼 0 덮어쓰기 + 이전 재생 복원
    APPLIED --> IDLE
```

---

## 4. 단계별 신호처리 및 AI 최적화 알고리즘 명세

### 4.1 Stage 1 — 원시 캡처 및 청각 안전 음량 프로브 (`RoomCalibrator` + `voice-capture.worklet.js`)

1. **브라우저 DSP 비활성화 (필수)**:
   - 룸 캘리브레이션은 자기 스피커가 방을 거쳐 돌아온 응답 $H(f)$ 자체를 측정해야 하므로 모든 브라우저 가공을 끄고 `track.getSettings()`로 적용 여부를 검증합니다.
   ```ts
   navigator.mediaDevices.getUserMedia({
     audio: {
       echoCancellation: false,
       noiseSuppression: false,
       autoGainControl: false,
       channelCount: 1,
     },
     video: false,
   });
   ```
2. **기존 Worklet 100% 재사용 & 동일 출력 경로**:
   - [`frontend/public/worklets/voice-capture.worklet.js`](../frontend/public/worklets/voice-capture.worklet.js)를 재사용합니다. 프로브는 마스커와 동일한 `masterGain → headroom(-2dB) → limiter(-2dB) → ceilingTrim(-1dBFS)` 경로를 거쳐 재생되고 `ceilingTrim`에서 `input[1]`(ref)을 탭하여, 경로 오프셋 없는 100% 정합을 보장합니다.
   - Worker 측정 버퍼는 활성 스윕 구간만 RAM에 유지하고 분석 직후 `.fill(0)`으로 덮어씁니다.
3. **청각 안전 음량 가드 (Auto-Level Pilot, 0.8초) (`[설계 개정 P0]`)**:
   - `-24 dBFS` 핑크 노이즈 파일럿을 `0.8s` 재생해 수음 레벨을 점검합니다.
   - **[현행 구현]**: `micPeak > -3 dBFS` 클리핑 감지 시 `-6 dB` 감쇄, `micRms < -52 dBFS` 시 최대 `-15 dBFS`까지 상향.
   - **[개정 목표 — 실제 음압(SPL) 하드캡]**: `-3 dBFS`는 ADC 클리핑 기준일 뿐 일반 MEMS 마이크(`-26 dBFS @ 94 dB SPL`)에서 약 `117 dB SPL`에 해당해 청각 안전을 보장하지 못합니다. 기종별 마이크 감도표(미식별 기기는 보수적 기본값 `-26 dBFS @ 94 dB SPL`)로 추정 음압을 환산하여 **청취점 `≤ 70 dBA` 하드캡**을 집행하고, 밴드 SNR이 `≥ 25 dB`에 도달하면 즉시 상향을 중단합니다.
4. **빈 공간 강제 집행 (Occupancy Guard)**:
   - 배경소음 측정 첫 2초 동안 경량 Silero VAD(또는 음성 대역 변조 감지기)로 사람 말소리가 감지되면 즉시 `ABORT`하고 버퍼를 0으로 덮어씁니다.

---

### 4.2 Stage 2 — Mode A: 단일 기기 룸·스피커 자동 진단 (약 20~25초)

#### Step A1 — 1/3옥타브 배경소음 플로어 $N_{\text{amb}}(f_b)$ (5초)
- 스피커 완전 무음 상태에서 16kHz PCM을 `2048-pt` Hann FFT(50% 오버랩, bin 폭 `7.8125Hz`)로 분석해 ANSI S3.5 핵심 **15개 1/3옥타브 밴드**(`160..4000 Hz`) 파워를 계산합니다.
- 일시적 충격음 오염 방지를 위해 **하위 20퍼센타일(`bandPowers`, `ambientOverallDb`, `ambientRelDb`)**과 Mode B 비교용 **75퍼센타일(`bandPowersP75`)**을 함께 산출합니다(`[현행 roomAnalyzer.ts 반영]`).
- 프레임 변동 표준편차 `> 9 dB`이거나 디지털 무음(`overallDb ≤ -110 dBFS`)이면 비정상(`isSteady = false`)으로 판정해 재측정을 안내합니다.

#### Step A2 — Farina Exponential Sine Sweep(ESS) & RIR 추출
- **프로브 신호 (`[설계 개정 P0]`)**:
  - **[현행 구현]**: `100Hz → 6000Hz` 지수 사인 스윕($T = 3.0\text{ s}$, 앞뒤 `150ms` 페이드, `1.2s` 잔향 꼬리) 2회 연속.
  - **[개정 목표]**: `T = 3.0s`에서는 $h_3 \to h_2$ 간격이 `0.297s`에 불과해 $RT_{60}=1.1\text{ s}$ 방에서 잔향 감쇄가 `16.2 dB`밖에 되지 않아 $E_{h_2}$가 오염되며, `100–200Hz` 풀 진폭 사인은 소형 스피커 과변위를 유발합니다. 따라서 **200Hz 이하 `-12 dB` 테이퍼를 적용한 `T = 6.0s` 단일 스윕**(동일 SNR, 고조파 간격 2배 `0.594s`, 정렬 오차 0)으로 개정합니다.
- **지연 정렬 & 탐색 범위 (`[현행 600ms 반영 / 0–500ms 통일]`)**:
  - `roomAnalyzer.ts`의 대역 제한(`200Hz–4kHz`) 선형 GCC-PHAT로 음향 지연 $\hat{\tau} \in [0, 500\text{ ms}]$ (현행 `maxDelayMs = 600`)을 서브샘플 추정합니다(A0 `420ms` BT 완벽 커버).
- **Farina 역필터 컨볼루션 ($N \ge 131072$ FFT @ 16kHz)**:
  - $\tau = 0$ 지점에 **선형 룸 임펄스 응답 $h_1(t)$**, 음의 시간 축 $\Delta t_k = -T \frac{\ln k}{\ln(f_2/f_1)}$ 지점에 **2차·3차 고조파 왜곡 $h_2(t), h_3(t)$**를 분리합니다.
- **추출되는 음향 지문 (순수 스칼라)**:
  1. **절대 루프백 이득 `essPassbandDb` & 상대 주파수 응답 $H_{\text{rel}}(f_b)$ (`[현행 반영]`)**:
     - $h_1(t)$의 `0..250ms` 응답에서 15개 1/3옥타브 파워를 추출하고, **`250Hz–2.5kHz` 절대 통과대역 루프백 이득 `essPassbandDb`를 보존**(STI 솔버 단일 기준계 결합용)하면서 EQ 계산용 정규화 응답 $H_{\text{rel}}(f_b)$(`250–2500Hz` 평균 `0 dB`)를 병행 산출합니다.
  2. **대역별 잔향 시간 $RT_{60}(f)$ 및 근접장 가드 (`[설계 개정 P1]`)**:
     - $h_1(t)$를 3개 옥타브 밴드(`500Hz`, `1kHz`, `2kHz`)로 분리 후 **Lundeby 노이즈 플로어 교차점**까지 Schroeder 역적분하여 $RT_{60,\text{room}} = 0.25\,RT_{60}(500) + 0.50\,RT_{60}(1000) + 0.25\,RT_{60}(2000)$을 산출합니다.
     - **근접장·구조전달음 보정**: 스피커–마이크 거리가 10–20cm(임계거리 $r_c \approx 0.40\text{ m}$ 내부, DRR `+8~12 dB`)이면 직접음 직후 Schroeder 급락으로 $T_{20}$이 과소추정됩니다. 따라서 위저드에서 **스피커–마이크 `≥ 1m` 이격(또는 폰 원격 마이크)**을 안내하고, 직접음 구간을 제외한 확산 꼬리 피팅 + DRR 기반 `rt60Confidence` 플래그를 기록합니다. `300Hz` 이하 모드 지배 영역은 컷 전용(또는 2–3점 공간평균)으로 제한합니다.
  3. **음향 지연 & 블루투스 판별**: $\hat{\tau} \ge 75\text{ ms}$이면 `is_bluetooth` 참고 플래그와 `echoSuppressor` 사전 중심(±50ms) 힌트로 기록합니다(저가 Android 유선 오분류 방지를 위해 출력장치 메타데이터 병행 참조).
  4. **스피커 등급 & 안전 최대 볼륨(`safeMaxVolume`) (`[임계값 5% 단일화 + P0 개정]`)**:
     - **[현행 구현]**: $\text{THD}(\%) = 100\sqrt{(E_{h_2}+E_{h_3})/E_{h_1}}$로 `THD > 5%`부터 `safeMaxVolume` 감쇄(`≤ 80`), `THD > 6%` 또는 `min(H(160),H(200)) < -10 dB`이면 `small_portable` 분류.
     - **[개정 목표]**: 7kHz LPF 하에서 고조파 대역 제한($f_2<3.5\text{kHz}$, $f_3<2.33\text{kHz}$)과 단일 레벨 외삽 한계를 해소하기 위해 **임계값을 `5%`로 단일화**하고, `−12 / −6 / 0 dB` **3단계 프로브 THD 계측**으로 비선형 압축 무릎점 `−3 dB` 지점을 `safeMaxVolume`으로 산정합니다.

---

### 4.3 Stage 3 — Mode B: 듀얼 기기 벽/문 투과 실측 (선택 +20초, `Clinic` / `trial`) (`[설계 개정 P0]`)

실제 사람 대화 녹음 없이 **그 상담실 문과 벽의 실제 투과 손실 $TL(f)$**을 측정합니다.

1. **2단계 참조 측정법 (폰 스피커 롤오프·기종별 SPL 편차 완전 상쇄)**:
   - 기존 단일 측정은 폰 스피커의 `250Hz` `−15~−25 dB` 롤오프와 기종별 `10 dB+` 볼륨 편차가 그대로 반영되어 석고벽 저역 누출(`low_mid_wall`)을 체계적으로 과소측정하는 물리적 결함이 있었습니다.
   - **Step B1 (1m 기준 참조 재생, 3초)**: 원장님이 대기실 키오스크 앞 1m에서 폰의 `'기준음 측정'`을 탭 → 사용자 제스처에서 폰 `AudioContext` 언락 + `Screen Wake Lock` 획득 → 폰이 로컬 1초 카운트다운 후 선두 처프 마커 + 3초 결정론적 LTASS 재생 → 키오스크가 기준 수신 파워 $P_{\text{ref}}(f_b)$ 기록.
   - **Step B2 (상담실 투과 재생, 6초)**: 안내 문구 통일 — *"상담실 안 내담자 의자에 폰을 두고 `'투과 측정 시작'`을 누른 뒤 5초 안에 나와 문을 닫아주세요."* 폰은 서버 푸시(`PLAY_PROBE`)에 의존하지 않고 **로컬 5초 카운트다운 후 선두 처프 마커 + 6초 LTASS(`4.0Hz`, `m=0.5`)를 자율 재생**합니다. 이동 중 Wi-Fi↔LTE 핸드오프·화면 잠금으로 폰 WS가 잠시 끊겨도 **15초 grace**를 허용해 세션이 취소되지 않습니다.
2. **대기실 키오스크(`/kiosk`) 정합 온셋 검출 & 투과 손실 산출**:
   - **[현행 구현 (`roomAnalyzer.ts`)]**: 고정 리드인 대신 GCC-PHAT / 최대 초과에너지 창으로 프로브 구간을 동적 탐지하고 **`rxP75 - noiseP75` (동일 75퍼센타일 비교)**로 `P75 vs P20` 유령 누출 편향을 제거했습니다.
   - **[개정 목표]**: 10–12초 가드 창에서 선두 처프 마커 정합필터로 온셋을 확정하고, 프로브 **직전·직후 각 2초 동시 배경소음**을 측정하며, 양측에 **동일 추정량(포락선 주기 정수배 에너지 평균)**을 적용합니다.
   - 대역별 벽 투과 손실 $TL(f_b) = P_{\text{ref}}(f_b) - P_{\text{rx}}(f_b)$를 산출(참조 SNR `< 10 dB` 밴드는 무효 처리 후 사전분포 폴백)하고, ANSI S3.5 표준 정상 발화 스펙트럼 대비 투과 레벨 $S_{\text{leak}}(f_b) = L_{\text{ANSI,normal}}(f_b) - TL(f_b)$를 단일 dBFS 기준계로 투입합니다. 밴드별 신뢰구간 하한이 `0 dB`를 초과할 때만 누출로 인정합니다.
3. **누출 패턴 분류 (`leakage_type`)**:
   - `minimal`: 전 대역 가중 양(+) 초과 평균 `< +2.5 dB` (방음 우수 → 과도한 마스킹 방지).
   - `low_mid_wall`: `250–800Hz` 평균 SNR이 `1.25–3.15kHz`보다 `≥ 4.5 dB` 높음 (석고 가벽·두꺼운 목문형).
   - `high_mid_gap`: `1.25–3.15kHz` 평균 SNR이 `250–800Hz`보다 `≥ 3.0 dB` 높음 (유리 파티션·문틈·환기구형).
   - `broadband`: 전 대역 균일 누출 (얇은 파티션·오픈 복도형).

---

### 4.4 Stage 4 — `CalibrationSolver` 인터페이스 & Phase 1 SII/Privacy Index 제약 최적화

기존 [`LOCAL_VOICE_AI_DESIGN.md`](./LOCAL_VOICE_AI_DESIGN.md)의 `VoiceDetector` 패턴과 동일하게, 2차 ONNX 모델로 무중단 교체할 수 있는 추상 인터페이스를 정의합니다.

```ts
export interface RoomMeasurement {
  mode: "single" | "dual";
  /** 15개 1/3옥타브 밴드 (160Hz..4kHz) 상대 배경소음 dB */
  ambientRelDb: Float32Array;
  /** 배경소음 절대 총 파워 dBFS (단일 dBFS 기준계 결합용, [현행 구현 반영]) */
  ambientOverallDb?: number;
  /** 15개 밴드 스피커+공간 상대 주파수 응답 H_rel (dB, 250–2500Hz 평균 = 0) */
  roomResponseRelDb: Float32Array;
  /** ESS 250–2500Hz 절대 루프백 통과대역 이득 dB (단일 dBFS 기준계 결합용, [현행 구현 반영]) */
  essPassbandDb?: number;
  /** 대역별 실측 잔향 RT60 (초): [500Hz, 1kHz, 2kHz] */
  rt60BandsSec: [number, number, number];
  /** 대표 잔향 시간 (초) */
  roomRt60Sec: number;
  /** GCC-PHAT 추정 음향 지연 (ms, 0–500ms 탐색) */
  delayMs: number;
  /** Farina 2/3차 고조파 기반 왜곡률 (%) */
  thdPercent: number;
  /** Mode B 전용: 15개 밴드 벽/문 투과 초과 SNR 또는 2단계 TL 기반 투과 레벨 (dB). Mode A에서는 null */
  leakageSnrDb: Float32Array | null;
  /** 측정 당시 키오스크 마스터 볼륨 (0–100) 및 미클램프 프로브 게인(dB) */
  referenceMasterVolume: number;
  referenceGainDb?: number;
}

export interface CalibrationSolver {
  readonly id: "dsp-sti-v1" | "onnx-room-v2";
  init?(assets?: { modelUrl?: string; wasmBaseUrl?: string }): Promise<void>;
  solve(measurement: RoomMeasurement, clinicCategory?: string): Promise<RoomCalibrationProfile>;
}
```

#### Phase 1 구현체: `DspStiCalibrationSolver` (`"dsp-sti-v1"`)

1. **6밴드 룸 보정 EQ 산출 (Cut-First, 딥 보호, 연속 저역 테이퍼)**:
   - 중심 주파수: `f_c = [200, 360, 650, 1150, 2000, 3200] Hz` (Peaking Biquad, $Q = [1.0, 1.2, 1.2, 1.3, 1.3, 1.1]$).
   - **[현행 구현 (`stiSolver.ts`)]**:
     - 피크는 중심 ±1/4옥타브 최댓값으로 과소추정을 막고, 딥은 3-탭(¼, ½, ¼) 평활과 원본 중 얕은 값을 취해 좁은 정재파 노치를 추격하지 않습니다.
     - 비대칭 클램핑(`Δ > 0`: `max(-6.0, -0.80·Δ)`, `Δ ≤ 0`: `min(+3.5, -0.45·Δ)`)에 더해 **`nearestNullDb(freq) < -6.0 dB` (±0.6 oct 이내 깊은 딥 존재 시) 부스트를 `+1.0 dB` 이하로 하드 캡**합니다.
     - 고역 자극 보호: `2000Hz ≤ +2.0 dB`, `3200Hz ≤ +1.5 dB`.
   - **[개정 목표 (`P1`)]**:
     - 소형 스피커 저역 보호의 `-10 dB` 불연속 절벽(`-9.9 dB → +3.5 dB` vs `-10.1 dB → 0 dB`)을 **`H_rel(200) ∈ [-6, -10 dB]` 구간 연속 선형 테이퍼(`3.5 → 0 dB`)**로 교체합니다.
     - 인접 `Q≈1.2` 필터 간 대역폭 중첩 과보정을 방지하기 위해 실제 $\sum\text{biquad}$ 합성 응답 기반 제약 최소제곱(QP)으로 산출하고, `roomNormTrim`은 `250Hz–4kHz` RMS 대신 마스커 PSD 가중 **K-weighting `160Hz–4kHz` 전체 적분**으로 200Hz 변화까지 포함합니다.

2. **단일 기준계(dBFS) 기반 SII / Privacy Index 제약 최적화 (`[현행 반영 + P0 개정]`)**:
   - **단일 기준계 정합 (`measuredCouplingDb`, `[현행 stiSolver.ts 반영]`)**: 정규화 응답 $H_{\text{rel}}$에 절대 루프백 이득 `essPassbandDb`, `referenceGainDb`, 배경 총 파워 `ambientOverallDb`를 결합해 모든 항($M_b, N_{\text{amb}}, S_{\text{leak}}$)을 **키오스크 마이크 단일 dBFS 도메인**으로 환산합니다.
   - **지표 명명 정정**: ANSI S3.5는 18밴드 **SII**이며 IEC 60268-16 **STI**와 구분됩니다. 본 솔버가 15밴드(`160Hz–4kHz`) SII 중요도 가중치 $I_b$($\sum I_b=1$)에 잔향 MTF 감쇄를 결합해 산출하는 지표는 **"SII 기반 Privacy Index (`PI ∈ [0, 1]`)"**로 정의하며(기존 API/DB 호환을 위해 JSON 키 `estimated_sti_before/after`는 유지), 등급 경계(`A+ ≤ 0.18`, `A ≤ 0.28`, `B ≤ 0.42`, `C > 0.42`)를 적용합니다.
   - **무차원 정규화 목적함수 & 하드 라우드니스 제약 (`[현행 반영 + BS.1770 개정]`)**:
     - **[현행 구현 (`stiSolver.ts`)]**: 후보 평가 전 `withinLoudnessCap` 하드 제약(`+4.0 dB` 초과 시 `∞` 반환)을 먼저 적용하며, 정규화항은 모든 축을 범위로 나눈 무차원 값(`offsetReg`: `(ceiling-prior)/450`, `(tilt-prior)/1.5`, `(body-prior)/2.0`, `(texture-prior)/2.0` + `levelVolumeReg`)을 사용합니다. *(구 문서의 Hz 원단위 `‖φ_delta‖²` 오기 및 라우드니스 제약 누락 정정)*
     - **[개정 목표]**: 라우드니스 척도를 **BS.1770 K-weighting `ΔL_K ≤ +4.0 LU`** 하드 제약으로 명문화하고, 목표 이하(`PI ≤ 0.18`) 구간에서는 불필요한 음량 상승 유인을 주는 선형항(`0.15·PI`)을 제거해 hinge 기반 최적화로 전환합니다:
       $$\mathcal{L}(\phi) = \begin{cases} \infty & \text{if } \Delta L_K(\phi) > +4.0\text{ LU} \\ \max(0,\; \text{PI}(\phi) - 0.18)^2 \cdot W_{\text{hinge}} + 0.08\,\text{Sharpness}(\phi) + 0.04\,\|\tilde{\phi}_{\text{delta}}\|^2 + 0.04\,\text{LevelVolReg}(\phi) & \text{otherwise} \end{cases}$$
   - 오프셋 안전 범위:
     - `ceilingHzDelta ∈ [-350, +450] Hz` (실제 적용 시 최종 `ceilingHz ∈ [1700, 2900] Hz` 보장)
     - `tiltDbDelta ∈ [-1.5, +1.5] dB`, `bodyPeakDbDelta ∈ [-1.5, +2.0] dB`, `textureRelDbDelta ∈ [-2.0, +2.0] dB`.

3. **`PianoGenerator` 실측 잔향 연동 스케일링**:
   - 기준 일반 방 잔향 $RT_{60,\text{ref}} = 0.45\text{ s}$ 초과 시 울림 중복을 막기 위해 합성 리버브 자동 감쇄:
     $$\text{wetScale} = \text{clamp}\!\big(1 - 0.55\,(RT_{60,\text{room}} - 0.45),\; 0.45,\; 1.0\big)$$
     $$\text{rt60Scale} = \text{clamp}\!\left(\sqrt{\max\big(0.25,\; 1 - 0.45\,(RT_{60,\text{room}} - 0.45)\big)},\; 0.55,\; 1.0\right)$$

4. **프라이버시 보호 등급 & 배치 개선 팁 규칙**:
   - `A+`: $\text{PI}_{\text{after}} \le 0.18$ / `A`: `≤ 0.28` / `B`: `≤ 0.42` / `C`: `> 0.42` (서버 `dto.py`가 저장 시 항상 `estimated_sti_after`로부터 재계산).
   - 자동 생성 팁(최대 3개, 허용 코드 열거형 결정론적 매핑).

---

### 4.5 Stage 5 — 선택적 20초 A/B 주관 선호 튜닝 (`PreferenceTuner`) (`[현행 순수함수 반영 + P1 개정]`)

물리 측정 직후 원장님이 현장에서 실제 보정된 소리를 들으며 **최대 3라운드** 1탭 피드백으로 3개 심리음향 잠재축 $\mathbf{u} = (u_{\text{mask}}, u_{\text{warm}}, u_{\text{piano}}) \in [-1, +1]^3$을 수렴시킵니다.

- **순수함수 재계산 (`[현행 preferenceTuner.ts 반영]`)**: 매 라운드마다 파라미터를 누적 변경하지 않고, 불변 물리 해 `baseProfile`로부터 `applyPreferenceAxes(baseProfile, u, rescore)`를 매번 순수함수로 재계산하므로 웅웅↔날카 번갈아 탭해도 히스테리시스가 발생하지 않습니다.
- **양방향 버튼 · 축별 스텝 · 라우드니스 매칭 · 빈 방 프로브 (`[설계 개정 P1]`)**:
  - 현행 `u_mask` 단방향(`+η` only) 래칫과 공유 스텝 `η_t ∈ {0.55, 0.35, 0.20}`(다축 목표 `(0.6, -0.6, 0.6)` 최소 오차 `0.40 > 0.25`)을 해결하기 위해, **모든 3축에 양방향 버튼 쌍**을 두고 **축별 탭 횟수 기반 독립 $\eta_{\text{axis}}$**를 적용하며 재클램프에 BS.1770 라우드니스 상한(`+4.0 LU`)을 포함합니다.
  - 영업 전 빈 방에서도 "말소리 차폐감"을 판단할 수 있도록 튜닝 중 폰이 상담실 안에서 **LTASS 모의음성을 반복 재생**할 수 있게 지원하며, Before/After 비교 시 **`±0.5 LU` 라우드니스 매칭**과 **통일된 램프 시정수(`0.4s`)**를 적용해 "큰 쪽 선호" 편향과 과도 응답을 제거합니다.

| 원장님 1탭 피드백 | 축별 잠재축 업데이트 (독립 $\eta_{\text{axis}} \in \{0.55, 0.35, 0.20\}$) | `baseProfile` 대비 순수 매핑 |
| :--- | :--- | :--- |
| **딱 좋아요 (확정)** | 튜닝 종료 → 최종 프로필 확정 | 현재 상태 유지 |
| **말소리 차폐 더 강하게 / 더 부드럽게** | $u_{\text{mask}} \mathrel{\pm}= \eta_{\text{mask}}$ | `masking_level` $\pm 6u_m$, `textureRelDbDelta` $\pm 1.2u_m$, `ceilingHzDelta` $\pm 180u_m$ |
| **웅웅거림 완화 / 날카로움 완화** | $u_{\text{warm}} \mathrel{\mp}= \eta_{\text{warm}}$ | $u_w<0$: `200/360Hz` EQ $-1.8|u_w|$, `bodyPeak` $-1.0|u_w|$, `tilt` $+0.8|u_w$<br>$u_w>0$: `2000/3200Hz` EQ $-1.8u_w$, `ceiling` $-250u_w$ |
| **피아노 더 잔잔하게 / 더 선명하게** | $u_{\text{piano}} \mathrel{\mp}= \eta_{\text{piano}}$ | `piano_density` $\pm 12u_p$, `wetScale` $\mp 0.06u_p$ |

---

### 4.6 Stage 6 — Phase 2 확장 로드맵: `OnnxRoomSolver` (`"onnx-room-v2"`)

- `CalibrationSolver` 인터페이스 뒤에 무중단 교체 가능하며, 버전화된 [`frontend/public/ml/ort/1.31.1/`](../frontend/public/ml/ort/) 단일 스레드 WASM SIMD 런타임을 재사용합니다(`COOP/COEP` 헤더 불필요).
- **합성 학습 데이터 파이프라인 (실제 녹음 0건)**: `Pyroomacoustics` RIR × 스피커 IR × 벽체 투과 곡선(STC 25–45) × 한국어 음성 → 35차원 입력 경량 MLP/1D-CNN (`INT8` ONNX `< 120KB`).

---

### 4.7 기존 로컬 음성 감지 AI (`AdaptiveVoiceSensor`)와의 시너지 (`[개정 P1]`)

- **마이크 소유권 단일화 (`MicBroker`)**: 캘리브레이션 시작 시 `AdaptiveVoiceSensor`를 `pause`하고 별도 raw 리스를 획득하며, 종료 시 캘리브레이션 리스만 해제하고 `AdaptiveVoiceSensor`를 재개합니다(iOS Safari에서 사용자 제스처 없이 마이크 재획득이 실패하는 위험 방지).
- **지연 힌트 & 경로 변경 연동**:
  - 양 문서 지연 탐색창을 **`0–500 ms`**로 통일합니다.
  - DB 영속 `delayMs`는 BT 재연결/코덱 변경 시 수십~150ms 달라질 수 있으므로 **고정값이 아닌 초기 사전 중심(`±50ms`) 힌트**로만 사용하고, 출력장치 지문 변경(`devicechange`) 시 즉시 무효화해 매 세션 재추정합니다.
  - 보정 프로필 적용/토글/`PreferenceTuner` 변경 시 `CloudMaskEngine`이 즉시 `fftSensor.notifyRoomProfileChange(roomRt60Sec)` 및 `recalibrate()`를 호출합니다.

---

## 5. 오디오 엔진 통합 명세 (`frontend/src/audio/`)

### 5.1 신호 그래프 통합 위치 (3개 문서 공통 단일 그래프)

```mermaid
flowchart LR
    M["SpaceMasker\n(+ RoomMaskerOffsets)"] --> RB["roomBus"]
    P["PianoGenerator\n(+ wetScale / rt60Scale)"] --> RB
    RB --> EQ["6-Band RoomCalibrationEq\n(Peaking Biquad × 6)"]
    EQ --> RT["roomNormTrim\n(K-Weighted 160Hz–4kHz Norm)"]
    RT --> MG["masterGain"]
    MG --> HR["headroom (-2dB)"]
    HR --> LIM["limiter (-2dB thr)"]
    LIM --> CT["ceilingTrim (-1dBFS)"]
    CT --> WD["OutputWatchdog (1s RMS/Clock)"]
    CT --> ANA["analyser → destination"]
    CT -. "Post-EQ/Post-Limiter Reference Tap" .-> VAD["AdaptiveVoiceSensor\n(EchoSuppressor)"]
```

- **왜 `roomBus → roomEq → roomNormTrim → masterGain → headroom → limiter → ceilingTrim` 위치인가?**
  1. `SpaceMasker`와 `PianoGenerator`가 동일한 스피커·방 공진 보정을 함께 받습니다.
  2. `roomNormTrim`이 6밴드 EQ의 대역 내 라우드니스 변화를 상쇄해 리미터 헤드룸(`-1dBFS`)과 슬라이더 볼륨감을 유지합니다(피크 헤드룸 보장은 `headroom(-2dB)` + `limiter`가 담당).
  3. 캘리브레이션 프로브도 동일한 `masterGain → headroom → limiter → ceilingTrim` 경로를 통해 재생되고 `ceilingTrim`에서 `refTap`을 공유하므로, 경로 오프셋 없이 `AdaptiveVoiceSensor`와 100% 정합됩니다.
  4. 보정 OFF / Before-After 토글 시 6개 `BiquadFilterNode.gain`과 `maskerOffsets`/`pianoReverb`를 통일된 `0.4s` 시정수로 램핑하여 클릭·과도 응답 없이 전환합니다.

### 5.2 모듈별 변경 계획

| 파일 | 변경 내용 |
| :--- | :--- |
| `frontend/src/audio/biquadMath.ts` | RBJ `biquadCoefficients`, `biquadMagSq`, `pinkPsd`, `integrateLog`, `roomNormTrimFor` 순수 공유 모듈 |
| [`SpaceMasker.ts`](../frontend/src/audio/SpaceMasker.ts) | `setRoomOffsets(offsets \| null, rampSec = 0.4)` (`blue_sky` `0.25×` 스케일) |
| [`PianoGenerator.ts`](../frontend/src/audio/PianoGenerator.ts) | `setRoomReverbScale(wetScale, rt60Scale, rampSec = 0.4)` (`0.05` 양자화 캐시 + 듀얼 Convolver 크로스페이드) |
| [`CloudMaskEngine.ts`](../frontend/src/audio/CloudMaskEngine.ts) | `roomEq` 6밴드 + `roomNormTrim`, `applyCalibration`·`setCalibrationPreview`, `MicBroker` 연동 및 `fftSensor.notifyRoomProfileChange()` |
| `frontend/src/audio/calibration/` (온디맨드 동적 import) | `types.ts`, `probeGenerator.ts`, `roomAnalyzer.ts`, `stiSolver.ts`, `preferenceTuner.ts`, `room-calibration.worker.ts`, `RoomCalibrator.ts` |

---

## 6. 데이터베이스 스키마, REST API & WebSocket 프로토콜

### 6.1 DB 스키마 변경 (Alembic `0003_zone_calibration.py` + 후속 보강)

[`backend/app/models/entities.py`](../backend/app/models/entities.py#L97-L117)의 `Zone` 모델에 캘리브레이션 컬럼을 추가합니다.

```python
class Zone(Base):
    # ... 기존 컬럼 유지 ...
    calibration_enabled: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    # PostgreSQL에서는 JSONB variant + CHECK(jsonb_typeof='object' AND octet_length<=8192) 적용
    calibration_profile: Mapped[dict | None] = mapped_column(
        JSON(none_as_null=True).with_variant(JSONB, "postgresql"), nullable=True
    )
    calibration_backup: Mapped[dict | None] = mapped_column(
        JSON(none_as_null=True).with_variant(JSONB, "postgresql"), nullable=True
    )
    calibration_revision: Mapped[int] = mapped_column(Integer, default=0, nullable=False)  # [동시성 개정]
```

### 6.2 `RoomCalibrationProfile` 스키마 (Pydantic v2 / TypeScript)

```json
{
  "version": 1,
  "mode": "dual",
  "solver_id": "dsp-sti-v1",
  "calibrated_at": "2026-12-07T09:30:00Z",
  "eq_bands": [
    { "freq": 200, "q": 1.0, "gain_db": -1.2 },
    { "freq": 360, "q": 1.2, "gain_db": -3.4 },
    { "freq": 650, "q": 1.2, "gain_db": 0.8 },
    { "freq": 1150, "q": 1.3, "gain_db": 1.6 },
    { "freq": 2000, "q": 1.3, "gain_db": -2.1 },
    { "freq": 3200, "q": 1.1, "gain_db": -1.5 }
  ],
  "masker_offsets": {
    "ceiling_hz_delta": 220,
    "tilt_db_delta": 0.4,
    "body_peak_db_delta": 0.6,
    "texture_rel_db_delta": 0.8
  },
  "piano_reverb": { "wet_scale": 0.72, "rt60_scale": 0.82 },
  "preference_axes": { "masking": 0.2, "warmth": 0.35, "piano": 0.0 },
  "recommended": { "space_mode": "canyon", "masking_level": 72, "piano_density": 50, "master_volume": 68 },
  "diagnostics": {
    "room_rt60_sec": 0.96,
    "delay_ms": 142.0,
    "is_bluetooth": true,
    "thd_percent": 2.4,
    "safe_max_volume": 85,
    "speaker_class": "standard_bt",
    "leakage_type": "high_mid_gap",
    "estimated_sti_before": 0.34,
    "estimated_sti_after": 0.16,
    "privacy_grade": "A+",
    "tips": ["high_mid_door_placement", "high_reverb_piano_tamed"]
  }
}
```

- **엄격한 서버 측 경계 검증 (`[현행 dto.py 일치]`)**:
  - `eq_bands`: 정확히 6개 정준 주파수(`[200, 360, 650, 1150, 2000, 3200]`), `q ∈ [0.5, 4.0]`, **`gain_db ∈ [-6.0, +3.5]`** (`2000Hz ≤ +2.0`, `3200Hz ≤ +1.5`, `small_portable`: `200Hz ≤ 0.0`, `360Hz ≤ +1.5`). *(구 문서 `+4.0` 오기 정정)*
  - `recommended.master_volume ≤ diagnostics.safe_max_volume ≤ SPEAKER_SAFE_MAX[speaker_class]` 강제.
  - `piano_reverb`: `wet_scale ∈ [0.45, 1.0]`, `rt60_scale ∈ [0.55, 1.0]`.
  - `privacy_grade`: 클라이언트 입력값을 신뢰하지 않고 서버가 `estimated_sti_after`로부터 항상 재계산.
  - 직렬화 크기: 일반 프로필 `< 4 KB`, 서버 하드 바이트 캡 `≤ 8192 bytes` (`413 Content Too Large`, 파싱 전 스트림 단계 차단).
  - **동일 검증 적용 범위**: `PUT /calibration`뿐만 아니라 **WS `CALIBRATION_RESULT` 및 `CALIBRATION_PREVIEW`**에도 동일한 `RoomCalibrationProfileDto` 검증을 적용합니다(`[현행 main.py 반영]`).

### 6.3 요금제 권한 매트릭스 ([`backend/app/services/plans.py`](../backend/app/services/plans.py))

| 플래그 (`PlanConfig` / `features`) | `trial` (14일) | `solo` (월 29,000원) | `clinic` (월 79,000원) | `expired` |
| :--- | :---: | :---: | :---: | :---: |
| `room_calibration_basic` (Mode A 단일 기기 + A/B 튜닝 + 롤백) | ✅ | ✅ (1존) | ✅ (최대 5존) | ❌ (기존 적용값 유지) |
| `room_calibration_dual` (Mode B 듀얼 벽 투과 실측 + 상세 STI 리포트) | ✅ | ❌ | ✅ | ❌ |

- `serialize_zone(zone, tier)` 및 WS `CALIBRATION_RESULT` (`[현행 main.py 반영]`):
  - `solo` 조회 및 WS `RESULT` 모두 `filter_calibration_profile(profile, tier)`를 거쳐 기본 항목(`room_rt60_sec`, `speaker_class`, `safe_max_volume`, `is_bluetooth`)만 제공하고, Mode B 저장/시작 요청 시 `403 plan_forbidden`을 반환합니다.
  - **`PUT` 플랜 우회 방지 (`[설계 개정 P1]`)**: `PUT /calibration`에 `session_id`를 필수로 두고, 서버가 `RESULT` 릴레이 시 보관한 검증된 `draft` 해시·`mode`와 대조해 허용된 변경(선호 축 매핑 범위) 외 임의 위조 프로필·위조 `A+` 등급 저장을 차단합니다.

### 6.4 REST API 엔드포인트 (`/api/v1`) (`[현행 routes.py 반영 + 동시성/백업 개정]`)

| Method & Path | 설명 | 권한 |
| :--- | :--- | :--- |
| `PUT /zones/{zone_id}/calibration` | `session_id` draft 해시 검증 + `If-Match(calibration_revision)` + `SELECT … FOR UPDATE`. 기존 프로필이 존재하고 해시가 변경된 경우에만 `{profile, enabled, slider_snapshot, revision}`을 `calibration_backup`으로 보관 → `STATE_SYNC` | JWT (테넌트·관리자 역할) + `basic` (Mode B는 `dual`) |
| `PATCH /zones/{zone_id}/calibration/toggle` | `{ enabled: boolean }` — 보정 1탭 ON/OFF 전환 → `STATE_SYNC` | JWT (테넌트·관리자 역할) |
| `POST /zones/{zone_id}/calibration/rollback` | **단방향 복원**(현행 스왑 방식에서 개정: `profile + slider_snapshot` 복원 후 `calibration_backup = None` 초기화로 2회 호출 시 redo 방지) → `STATE_SYNC` | JWT (테넌트·관리자 역할) + `basic` |
| `DELETE /zones/{zone_id}/calibration` | 보정 프로필 완전 초기화(**`enabled = false`, `calibration_profile = None`, `calibration_backup = None` 원자적 삭제**, `[현행 routes.py 일치]`) → `STATE_SYNC` | JWT (테넌트·관리자 역할) |

### 6.5 실시간 WebSocket 릴레이 프로토콜 (`/ws/remote` ↔ `/ws/kiosk`) (`[보안·분산 개정]`)

- **세션 소유권 & 동시성**: `CalibrationSession`을 `(clinic_id, zone_id)` 키로 관리하되 **`owner_user_id`, `owner_conn_id`, `kiosk_device_id`**를 엄격 바인딩하여, 같은 클리닉의 다른 소켓이 `session_id`만으로 `LEAKAGE_READY`/`PREVIEW`를 주입(하이재킹)하는 것을 차단합니다.
- **경합·남용 방지**:
  - 점유 중 `CALIBRATION_START`는 `409 calibration_busy`로 응답하며, 관리자 명시적 takeover 시 기존 키오스크 `ABORT` ACK 이후 시작합니다.
  - `CALIBRATION_START`에 **존당 3회/10분 레이트리밋**과 영업 스케줄 중 차단 가드를 적용합니다.
  - 멀티 워커 환경에서는 인메모리 딕셔너리 대신 **Redis `SET NX PX` + Pub/Sub**으로 세션 단일성과 릴레이를 보장합니다.

```mermaid
sequenceDiagram
    participant P as 원장님 폰 (/app)
    participant API as FastAPI WS Broker
    participant T as 대기실 태블릿 (/kiosk)

    P->>API: CALIBRATION_START {zone_id, mode: "dual"} (레이트리밋 + 영업시간 외 검증)
    API->>API: 플랜 권한 검증 + session_id 발급 (owner 바인딩, 측정 리스 180s 캡)
    API-->>T: CALIBRATION_START {zone_id, session_id, mode: "dual"}
    Note over T: 권한 상태 무관 현장 직원 PIN / 2s 롱프레스 승인 + 전체화면 측정 안내
    T-->>API: CALIBRATION_STATUS {stage: "measuring_ambient", progress: 15} (10s heartbeat)
    API-->>P: CALIBRATION_STATUS
    T-->>API: CALIBRATION_STATUS {stage: "measuring_sweep", progress: 45}
    T-->>API: CALIBRATION_STATUS {stage: "awaiting_room_placement", progress: 65} (마이크 게이트 OFF)
    Note over P: Mode B 2단계: (1) 키오스크 1m 앞 기준 LTASS 3s → (2) 상담실 입장·문 닫고 로컬 카운트다운 6s LTASS 자율 재생 (15s WS grace)
    Note over T: 처프 마커 온셋 검출 → 투과 수음 완료 → 즉시 측정 리스 종료(마이크 OFF) → Worker 최적화 (<400ms)
    T-->>API: CALIBRATION_RESULT {zone_id, session_id, draft_profile}
    API->>API: DTO 검증 + draft 해시 저장 + Solo 필터링 + 튜닝 드래프트(10분 TTL) 전환
    API-->>P: CALIBRATION_RESULT (상세 리포트 + 양방향 A/B 튜닝 화면 진입)
    P->>API: CALIBRATION_PREVIEW {zone_id, session_id, profile | null} (owner 검증 + DTO 검증)
    API-->>T: CALIBRATION_PREVIEW (0.4초 크로스페이드 실시간 청음)
    P->>API: PUT /api/v1/zones/{zone_id}/calibration {session_id, profile} (draft 해시 대조)
    API-->>T: STATE_SYNC (calibration_enabled: true + 최종 프로필 영구 반영)
```

---

## 7. 프라이버시 보증, UI/UX 및 i18n 카피 분리

### 7.1 Zero-Recording 구조적 검증 체크리스트 (`[보안·투명성 개정]`)
- [ ] 평상시 영업 중(`IDLE` / `APPLIED`) 캘리브레이션 모듈은 `getUserMedia`를 절대 호출하지 않음(마이크 권한 0% 유지).
- [ ] `CALIBRATION_START`는 권한 허용 여부와 무관하게 **키오스크 현장 직원 PIN / 2초 롱프레스 승인**을 필수로 요구하며, 영업 스케줄 중 차단 및 오디오 미포함 감사 로그(사용자·존·시각)를 기록.
- [ ] 측정 진행 중에는 키오스크 전체화면에 **"음향 측정 중 · 마이크 사용 · 저장 없음"**, 남은 카운트다운, **1탭 즉시 중단 버튼**을 표시.
- [ ] 배경 측정 첫 2초 Silero VAD 사람 음성 감지 시 즉시 `ABORT` 및 버퍼 0 덮어쓰기.
- [ ] `RoomCalibrator`는 모든 종료 경로(완료·취소·오류·탭 숨김·WS 단절·로컬 데드라인 만료)의 `finally`에서 캘리브레이션 `MicBroker` 리스(0개) 해제 및 Worker PCM `.fill(0)` 소거 보장.
- [ ] `CALIBRATION_RESULT` 및 `PUT /calibration` 페이로드는 오직 스칼라 수치(`RoomCalibrationProfile`, 일반 `< 4KB`, 서버 하드캡 `≤ 8KB`)만 전송, 오디오 데이터 0 bytes.
- [ ] 외부 서버 학습·익명 통계 집계 0%, `DELETE /calibration` 시 `calibration_profile`과 `calibration_backup` 원자적 즉시 삭제.

### 7.2 환자 안심 우선 카피 분리 (`ko.json` / `en.json`)

| 노출 위치 | 한국어 카피 (`ko.json`) | 영문 카피 (`en.json`) | 의도 |
| :--- | :--- | :--- | :--- |
| **대기실 `/kiosk` 안심 배지 (보정 적용, 감응 OFF)** | `대화 프라이버시 음향 보호 중 · 공간 맞춤 음향 적용 · 녹음 없음` | `Speech Privacy Active · Room-Tuned Sound · No Recording` | "AI·측정·등급" 용어 배제, 자연스러운 안심감 전달 |
| **대기실 `/kiosk` 안심 배지 (보정 적용, 감응 ON)** | `공간 맞춤 · 마이크로 주변 소리 크기만 기기 내 실시간 측정 · 녹음·변환·전송 없음` | `Room-Tuned · Real-time level sensing via mic · No Recording or Transcription` | OS 마이크 표시등과 정합되는 투명 고지 |
| **대기실 `/kiosk` 측정 중 전체화면 오버레이** | `음향 측정 중 · 마이크 사용 · 저장/전송 없음 (남은 시간 XX초 · 탭하여 즉시 중단)` | `Measuring Room Acoustics · Mic Active · No Storage/Upload (XXs left · Tap to Abort)` | 핫마이크 오해 차단 및 즉각 중단권 보장 |
| **대기실 `/kiosk` 직원 승인 배너 (PIN / 2초 롱프레스)** | `공간 음향 최적화 요청 · 빈 공간 확인 후 직원 PIN 또는 2초 길게 눌러 시작` | `Room Calibration Requested · Confirm Empty Room & Staff PIN / 2s Hold to Start` | 환자 오탭 및 원격 무인증 활성화 차단 |
| **관리자 `/app` 존 카드 배지** | `공간 맞춤 적용됨 (A+)` / Solo: `공간 맞춤 적용됨` | `Room Calibrated (A+)` / Solo: `Room Calibrated` | 관리자에게 보정 상태와 신뢰 등급 즉시 가시화 |
| **관리자 `/app` A/B 튜닝 안내** | `보정된 소리를 5초 들어보시고 느낌을 선택해 주세요` | `Listen for 5 seconds and pick how it feels` | 음향 전문 용어 없이 직관적 언어 사용 |

---

## 8. 합성 음향 벤치마크 및 검증 계획 (`frontend/tests/calibration_benchmark/`)

실제 마이크·현장에 의존하지 않고, [`voice_ai_benchmark`](../frontend/tests/voice_ai_benchmark/)와 동일한 결정론적 합성 음향 하네스로 `RoomAnalyzer + DspStiCalibrationSolver + PreferenceTuner` 전체 파이프라인을 정량 검증합니다.

| # | 시나리오 | 합성 입력 구성 | 합격 기준 |
| :---: | :--- | :--- | :--- |
| **A0** | **DSP · 계측 정합성 & 가드** | LTASS 스펙트럼, Mode B 지터(`0–3s`)·비정상 소음, `refDual` 리드 무음(`0/100/300ms`), `420ms` BT, 무신호 노이즈, `NaN` 오프셋, 무음 배경 | LTASS 15밴드 오차 `≤ ±1 dB`, 리드인 변동 `≤ 1.5 dB`, `refDual` 지연 오차 `0 ms`, 무신호 PMR 거부(`isValid === false`), `NaN`→유한 출력, 무음 `isSteady === false` |
| **C1** | **소형 블루투스 스피커 왜곡 & 청각 안전** | `220Hz` 24dB/oct HPF + `2.2kHz` `+7dB` 공진 피크 + `160ms` 지연 + 다단 THD(`4.5/5.5/7%`) + 근접장/SPL 상한 | `2.2kHz` 잔여 피크 `≥ 3.5 dB` 감쇄(`2000Hz EQ ≤ -4 dB`), `200Hz ≤ 0 dB`, `delayMs` 오차 `≤ 3ms`, `THD > 5%` 일관 감쇄(`safe_max_volume ≤ 80`), 프로브 `≤ 70 dBA` |
| **C2** | **유리 파티션 · 긴 잔향 복도 (Mode B 2단계)** | 합성 RIR $RT_{60} = 1.1\text{s}$(근접장 DRR 시나리오 포함) + 문틈 고역 투과(`1.2–3.5kHz`) + 폰 스피커 250Hz 롤오프 + `counseling_speech.mp3` | $RT_{60}$ 오차 `≤ ±15%`, `wet_scale ≤ 0.72`, `ceiling_hz_delta > 0`, **BS.1770 `ΔL_K ≤ +4.0 LU`**, 최종 `PI ≤ 0.20 (A+)` & **ΔPI ≥ 0.05**, 실음성 SII `≥ 0.05` 개선 |
| **C3** | **석고 가벽 · 저중역 부밍 방 (Mode B 2단계)** | `350Hz` `+8dB` 룸 공진 + 저중역(`250–900Hz`) 벽 투과 + **폰 250Hz −20 dB 롤오프** | 2단계 참조로 롤오프 상쇄 → `leakage_type === "low_mid_wall"` 정확 분류, `360Hz` EQ `≤ -4 dB`, `body_peak_db_delta > 0`, `PI ≤ 0.20`, `ΔL_K ≤ +4.0 LU` |
| **C4** | **정재파 깊은 딥 (Mode A & B 과보정 방지)** | `800Hz` 깊은 노치(`H_rel(800) ≤ -8 dB`), Mode A·B 양쪽 | `800Hz ±0.6 oct` 내 EQ 부스트 `≤ +1.0 dB`, 전 대역 `[-6.0, +3.5] dB`, `roomNormTrim` 후 대역 라우드니스 편차 `≤ ±0.5 dB` |
| **C5** | **방음 우수 vs 심각 누출 분별 + 폭주 방지** | `+1 dB`(우수) vs `+15 dB`(심각) vs `+8 dB`·Mode A 상담실 | 우수: `A+` · `minimal` · 유령 누출 0건 / 심각: 배치 팁 · **ΔPI ≥ 0.12** / 전 케이스 `ΔL_K ≤ +4.0 LU` |
| **C6** | **다축 양방향 A/B 선호 튜닝 · 보안 클램프** | 6종 가상 원장님(단축 4 + 다축 2, `(0.6,-0.6,0.6)` 포함) 3라운드 + `rescoreProfile` + 악의적 JSON 퍼징 6종 | 축별 독립 $\eta$로 3라운드 내 목표 축 오차 **`≤ 0.25`** 달성, `ΔL_K ≤ +4.0 LU` 유지, `clampCalibrationProfile` 6/6 차단 |
| **C7** | **권한·세션 보안·롤백·WS 안전성 & E2E** | Backend `pytest` + Playwright E2E | `Solo` Mode B 차단, 타 소켓 세션 하이재킹 차단, `PUT` draft 해시 검증, `DELETE` 후 롤백 부활 불가, 측정 리스/튜닝 드래프트 분리, 현장 PIN·VAD 점유 중단·15s 폰 grace E2E 통과 |

---

## 9. 단계별 구현 로드맵 (P0 → P2 개정 반영)

1. **Step 1 — 청각 안전 · 세션 수명 · 핫마이크 차단 (P0)**: `RoomCalibrator` SPL `≤ 70 dBA` 하드캡 + `T=6s` 테이퍼 스윕 + 다단 THD(5% 단일화), 측정 리스(로컬 워치독) / 튜닝 드래프트 분리, 현장 직원 PIN/2s 롱프레스 + 전체화면 측정 오버레이 + 배경 첫 2s VAD 점유 중단.
2. **Step 2 — Mode B 2단계 참조 측정 & 모바일 프로토콜 (P0)**: `LTASSProbePlayer` 제스처 언락 + 로컬 카운트다운 + 선두 처프 마커, 1m 기준 참조 + 상담실 투과 2단계 $TL(f)$ 산출, 직전/직후 동시 배경 + 동일 추정량, 폰 WS 15s grace.
3. **Step 3 — 솔버 · EQ · PreferenceTuner · 백엔드 보안 정교화 (P1)**: BS.1770 `ΔL_K ≤ +4.0 LU` 하드 제약, `H_rel(200)` 연속 테이퍼 + QP 6-band EQ, 양방향 축별 `PreferenceTuner`, `MicBroker` 통합, WS `owner` 바인딩 + `START` 레이트리밋 + `PUT` draft 해시 검증 + 단방향 롤백/revision.
4. **Step 4 — 벤치마크(A0, C1–C6) & E2E(C7) 전체 재검증**: 근접장 DRR·폰 250Hz 롤오프·세션 하이재킹·다축 `(0.6,-0.6,0.6)` 시나리오까지 100% 통과 확인.
