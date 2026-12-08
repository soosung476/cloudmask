# CloudMask 상담실 맞춤 음향 캘리브레이션 AI 설계서 (Room Calibration AI)

> **한 줄 정의**: 기본 마이크 권한 0%·음성 미저장 원칙을 100% 유지하면서, 영업 전 빈 공간에서 20~35초 1회 계측(단일 기기 자동 진단 또는 폰·키오스크 듀얼 벽 투과 실측)만으로 **스피커 왜곡·방 잔향($RT_{60}$)·벽/문 투과 스펙트럼**을 분석하고, ANSI S3.5(STI) 제약 최적화 + 선택적 20초 A/B 선호 튜닝으로 **상담실마다 고유한 마스커 EQ·피아노 잔향·안전 볼륨 프로필**을 생성·적용하는 하이브리드 음향 캘리브레이션 엔진 설계서입니다.

---

## 1. 확정된 핵심 의사결정 요약 (`/grill-me` 합의안)

| 영역 | 확정된 의사결정 | 설계 근거 |
| :--- | :--- | :--- |
| **현장 계측 시나리오** | **2단 계측 (Mode A 단일 기기 20초 기본 + Mode B 폰·키오스크 듀얼 벽 투과 실측 선택)** | 1인 원장님도 20초 만에 빠르게 세팅 가능하면서, 이미 WS 페어링된 폰(`/app`)과 태블릿(`/kiosk`)을 활용해 실제 문/벽 투과 손실과 추정 STI까지 정밀 실측 |
| **AI · 최적화 전략** | **하이브리드 2단계 확장형 (`CalibrationSolver` 플러그인 인터페이스)** | 1차: 물리 DSP + ANSI S3.5(STI) 제약 최적화 + 선택적 20초 A/B 선호 튜닝(2~3회 탭)으로 실제 학습 데이터 없이 즉시 검증<br>2차: 합성 RIR·벽체 학습 경량 ONNX 공간 추론기를 기존 `/public/ml/ort/` WASM 위에 무중단 교체 |
| **DSP 개입 깊이** | **풀 어쿠스틱 적응 (4공간 모드·스케줄 전환 시 공통 유지)** | 마스터 6밴드 룸 보정 EQ + `SpaceMasker` 투과 대역 오프셋(`ceilingHz`/`tiltDb`/`bodyPeakDb`/`textureRelDb`) + `PianoGenerator` 실측 $RT_{60}$ 연동 리버브 감쇄 + 추천 슬라이더·스피커 안전 볼륨 상한 |
| **UX 진입점 & 실행 동선** | **관리자 `/app` 원격 리모컨 주도 + 키오스크 숨김 직원 패널 보조** | 평상시 원격 제어 동선과 일치하며 Mode B 시 폰(`/app`)이 상담실 안 음성 모의신호 재생기 역할 겸함. 최초 마이크 권한 미허용 시 `/kiosk`에 1탭 직원 승인 배너 표시 |
| **프라이버시 UX & 결과 노출** | **이중 노출 분리 (`/app` 상세 리포트 vs `/kiosk` 안심 미니 배지)** | `/app`에는 보호 등급(`A+/A/B/C`)·추정 차폐율·잔향/스피커 진단·Before/After 청음 비교·스피커 배치 팁 제공. `/kiosk`에는 *"공간 맞춤 음향 적용 · 녹음 없음"*만 표시해 환자 불안 원천 차단 |
| **요금제 권한 배치** | **계층형 차등 (`Solo` 기본 보정 / `Clinic`·`trial` 정밀 보정 + 듀얼 실측)** | `Solo`(1존)도 Mode A + A/B 튜닝으로 즉각적 가치 체감(리텐션 확보), `Clinic`·`trial`은 멀티존 개별 보정 + Mode B 듀얼 벽 투과 실측 + 상세 STI 리포트로 자연스러운 업셀 |
| **데이터 저장 & 프라이버시** | **존별 최신 프로필 + 직전 백업(롤백용)만 DB 저장, 원음·외부 학습 수집 0%** | 순수 수치 JSON(`< 4KB`)만 `Zone`에 보관해 오프라인 PWA 동기화·기기 교체 복원·1탭 롤백/초기화 지원, 오디오 원음 및 외부 집계 일절 없음 |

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
| **말소리 명료도 저하 (STI)** | 목표 최종 **`STI ≤ 0.20` (`A+` 경계 `0.18`)**, 심각 누출 방 **ΔSTI ≥ 0.12** | 15밴드 SII+잔향 MTF 계산, **대기실 쾌적 상한 `+4.0 dB` 준수** |
| **스피커·룸 피크 평탄화** | `160Hz–4kHz` 1/3옥타브 피크 **`≥ 4 dB` 감쇄**, 딥 과보정 방지 | 부스트 상한 **`+3.5 dB`**, 딥(`<-6 dB`) 인접 `±0.6 oct` **`≤ +1.0 dB`** |
| **잔향 시간($RT_{60}$) 추정 정확도** | `0.25s–1.8s` 합성 RIR 구간 상대 오차 **`≤ ±15%`** | Lundeby 노이즈 플로어 절단 Schroeder 적분 |
| **스피커 왜곡(THD) 보호** | `THD > 5%` 또는 `min(H(160), H(200)) < -10 dB` → `safeMaxVolume ∈ [72, 80]` | 측정·적용 중 디지털 클리핑 **0건** |
| **현장 소요 시간 & 연산 지연** | Mode A **`≤ 20초`**, Mode B **`≤ 35초`**, Worker 연산 **`< 400ms`** (워밍업 중앙값 `< 40ms`) | iPad / 보급형 안드로이드 태블릿 기준 |
| **프라이버시 & 번들 비용** | 오디오 송신/저장 **`0 bytes`**, 완료 즉시 `track.stop()` | 미사용 사용자(랜딩/평상시) 추가 다운로드 **`0 bytes`** |

---

## 3. 전체 시스템 아키텍처 및 세션 상태 머신

### 3.1 컴포넌트 및 스레드 토폴로지

```mermaid
flowchart LR
    subgraph Admin["관리자 스마트폰 / PC (/app)"]
        WIZ["CalibrationWizard UI\n(Mode A/B 선택 · 진행률 · 리포트)"]
        LTASS["LTASSProbePlayer\n(Mode B 전용: 비언어 음성 모의신호)"]
        AB["PreferenceTuner UI\n(20초 A/B 선호 튜닝 · Before/After)"]
    end

    subgraph Server["FastAPI 백엔드 (WS + PostgreSQL)"]
        RELAY["ws_manager\nCalibrationSession 릴레이\n(TTL 120s, 수치 JSON만 전달)"]
        DB["PostgreSQL zones\ncalibration_profile / backup"]
    end

    subgraph Kiosk["대기실 공용 태블릿 (/kiosk PWA)"]
        BANNER["1탭 직원 승인 배너\n(마이크 권한 미허용 시)"]
        ORCH["RoomCalibrator\n(엔진 일시정지 · 세션 제어)"]
        PROBE["EssProbeGenerator\n(100Hz–6kHz ESS 스윕)"]
        WKLT["voice-capture.worklet.js\n(16kHz Raw Mic + Ref 동기 캡처)"]
        WORKER["room-calibration.worker.ts\n(Farina RIR · RT60 · THD · STI Solver)"]
        ENG["CloudMaskEngine\n(RoomEq + SpaceMasker + PianoGenerator)"]
    end

    WIZ <-->|"WSS /ws/remote\nCALIBRATION_*"| RELAY
    AB -->|"CALIBRATION_PREVIEW"| RELAY
    RELAY <-->|"WSS /ws/kiosk\nCALIBRATION_*"| ORCH
    WIZ -->|"PUT /zones/{id}/calibration"| DB
    DB -->|"STATE_SYNC"| ENG

    LTASS -. "공기 중 벽/문 투과 음파\n(Mode B 전용)" .-> WKLT
    ORCH --> BANNER
    ORCH --> PROBE
    PROBE -->|"Ref 탭"| WKLT
    WKLT -. "MessageChannel\nFloat32Array[1024]" .-> WORKER
    WORKER -. "스칼라 프로필 JSON (<4KB)" .-> ORCH
    ORCH --> ENG
```

### 3.2 캘리브레이션 세션 상태 머신

캘리브레이션 중에는 일반 마스킹·피아노 재생과 `AdaptiveVoiceSensor`(VAD)를 일시 정지하며, 완료·취소·오류·연결 끊김 어떤 경로로 끝나더라도 **반드시 마이크 스트림 종료(`track.stop()`) → Worker 버퍼 0 덮어쓰기 → 이전 재생 상태 복원**을 `finally`로 보장합니다.

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> AWAITING_MIC: CALIBRATION_START (원격/숨김패널)
    AWAITING_MIC --> MEASURING_AMBIENT: 마이크 권한 승인 (이미 허용 시 즉시 통과)
    AWAITING_MIC --> CANCELLED: 거부 / 30초 타임아웃
    MEASURING_AMBIENT --> MEASURING_SWEEP: 배경소음 5초 완료
    MEASURING_SWEEP --> SOLVING: Mode A 완료 (ESS 2회 + 잔향꼬리)
    MEASURING_SWEEP --> AWAITING_ROOM_PLACEMENT: Mode B 선택 시
    AWAITING_ROOM_PLACEMENT --> MEASURING_LEAKAGE: 원장님 상담실 입장 후 '재생 시작' 탭
    MEASURING_LEAKAGE --> SOLVING: 폰 LTASS 6초 투과 계측 완료
    SOLVING --> PREVIEW_AB_TUNING: Worker STI 최적화 완료 (<400ms)
    PREVIEW_AB_TUNING --> APPLIED: 원장님 '적용하기' (PUT /calibration)
    PREVIEW_AB_TUNING --> CANCELLED: 취소 (기존 존 상태 100% 복원)
    MEASURING_AMBIENT --> ERROR: 과도한 소음/마이크 단절
    MEASURING_SWEEP --> ERROR: 스피커 무출력/클리핑 실패
    MEASURING_LEAKAGE --> ERROR: 세션 120s TTL 만료/소켓 단절
    APPLIED --> IDLE
    CANCELLED --> IDLE
    ERROR --> IDLE
```

---

## 4. 단계별 신호처리 및 AI 최적화 알고리즘 명세

### 4.1 Stage 1 — 원시 캡처 및 안전 음량 프로브 (`RoomCalibrator` + `voice-capture.worklet.js`)

1. **브라우저 DSP 비활성화 (필수)**:
   - 기존 `AdaptiveVoiceSensor`는 에코 억제를 위해 `echoCancellation: true`를 쓰지만, **룸 캘리브레이션은 자기 스피커가 방을 거쳐 돌아온 응답 $H(f)$ 자체를 측정**해야 하므로 모든 브라우저 가공을 끕니다.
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
2. **기존 Worklet 100% 재사용**:
   - [`frontend/public/worklets/voice-capture.worklet.js`](../frontend/public/worklets/voice-capture.worklet.js)의 `cloudmask-voice-capture` 프로세서를 그대로 연결합니다(`input[0]=mic`, `input[1]=probeRef`, 8차 Butterworth `7kHz` LPF + 16kHz 샘플 동기 리샘플링).
   - Worker 내부 측정 링 버퍼는 활성 스윕 구간(최대 `4.5s` = 72,000 floats ≈ `288 KB`)만 RAM에 유지하고, 특징 추출이 끝나는 즉시 `.fill(0)`으로 덮어씁니다.
3. **자동 음량 안전 가드 (Auto-Level Pilot, 0.8초)**:
   - 측정 시작 전 `-24 dBFS` 핑크 노이즈 파일럿을 `0.8s` 짧게 재생해 수음 레벨을 점검합니다.
   - `micPeak > -3 dBFS`(하울링/초근접 위험) → `-6 dB` 감쇄 후 재시도.
   - `micRms < -52 dBFS`(스피커 볼륨 너무 작음) → 최대 `-15 dBFS`까지 `+6 dB` 상향(여전히 무응답이면 *"스피커 전원/볼륨을 확인해 주세요"* 안내).

---

### 4.2 Stage 2 — Mode A: 단일 기기 룸·스피커 자동 진단 (약 20초)

#### Step A1 — 1/3옥타브 배경소음 플로어 $N_{\text{amb}}(f_b)$ (5초)
- 스피커 완전 무음 상태에서 16kHz PCM을 `2048-pt` Hann FFT(50% 오버랩, bin 폭 `7.8125Hz`)로 분석해 ANSI S3.5 핵심 **15개 1/3옥타브 밴드**(`160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000 Hz`) 파워를 계산합니다.
- 측정 도중 일시적인 문 닫힘·기침의 오염을 막기 위해 프레임별 파워의 평균 대신 **하위 20퍼센타일(robust floor)**을 $P_{\text{amb}}(f_b)$로 채택합니다.
- 5초 구간 내 프레임 간 변동 표준편차가 `> 9 dB`이면 *"주변이 잠시 시끄러워 재측정이 필요합니다"* 경고를 띄우고 1회 재측정을 제안합니다.

#### Step A2 — Farina Exponential Sine Sweep(ESS) & RIR 추출 (약 10초)
- **프로브 신호**: `100Hz → 6000Hz` 지수 사인 스윕($T = 3.0\text{ s}$, 앞뒤 `150ms` 코사인 페이드, 불쾌한 클릭·고주파 치찰음 없음)을 `1.2s` 무음 잔향 꼬리 간격으로 **2회 연속** 재생(`총 8.4초`).
  $$s(t) = w(t)\cdot A \sin\!\left(\frac{\omega_1 T}{\ln(\omega_2/\omega_1)}\left(e^{\frac{t}{T}\ln(\omega_2/\omega_1)} - 1\right)\right)$$
- **지연 정렬 & 동기 평균**: [`echoSuppressor.ts`](../frontend/src/audio/voice/echoSuppressor.ts)의 [`ComplexFft`](../frontend/src/audio/voice/echoSuppressor.ts#L114) 기반 GCC-PHAT로 각 스윕의 음향 지연 $\hat{\tau}_1, \hat{\tau}_2 \in [0, 350\text{ ms}]$를 추정한 뒤 2회 응답을 정렬·평균합니다(SNR `+3 dB` 개선 + 블루투스 지터 제거).
- **Farina 역필터 컨볼루션 ($N = 131072$ FFT @ 16kHz)**:
  - 시간 역전·지수 감쇄(`-6 dB/oct`) 역필터 $s^{-1}(t)$를 컨볼루션하면:
    - $\tau = 0$ 지점에 **선형 룸 임펄스 응답 $h_1(t)$**가 깔끔하게 분리되고,
    - 음의 시간 축 $\Delta t_k = T \frac{\ln k}{\ln(f_2/f_1)}$ ($k=2$: `-0.508s`, $k=3$: `-0.805s`) 지점에 **2차·3차 스피커 고조파 왜곡 임펄스 $h_2(t), h_3(t)$**가 분리됩니다.
- **추출되는 음향 지문 (순수 스칼라)**:
  1. **상대 주파수 응답 $H_{\text{rel}}(f_b)$ (15개 1/3옥타브 밴드, dB)**:
     - $h_1(t)$의 초기+확산 응답(`0..250ms`)을 FFT한 뒤 1/3옥타브 에너지 평균으로 평활화하고, 말소리 핵심 대역(`250Hz–2.5kHz`) 평균을 `0 dB`로 정규화합니다.
     - **효과**: 소비자용 아이패드/태블릿 마이크의 미보정 절대 감도 오차를 제거하고, 공간·스피커의 상대적 부밍·공진·롤오프만 정확히 포착합니다.
  2. **대역별 잔향 시간 $RT_{60}(f)$ 및 $EDT$**:
     - $h_1(t)$를 3개 옥타브 밴드(`500Hz`, `1kHz`, `2kHz`) 2차 버터워스 필터로 분리한 뒤, **Lundeby 노이즈 플로어 교차점**까지만 Schroeder 역적분하여 $T_{20}$ 외삽으로 $RT_{60}$을 계산합니다.
     - 대표 방 잔향: $RT_{60,\text{room}} = 0.25\,RT_{60}(500) + 0.50\,RT_{60}(1000) + 0.25\,RT_{60}(2000)$.
  3. **음향 지연 & 블루투스 판별**: $\hat{\tau} \ge 75\text{ ms}$이면 `is_bluetooth = true` 플래그 및 `echoSuppressor` 초기 지연 힌트 기록.
  4. **스피커 등급 & 안전 최대 볼륨(`safeMaxVolume`)**:
     - $\text{THD}(\%) = 100 \cdot \sqrt{(E_{h_2} + E_{h_3}) / E_{h_1}}$와 저역 롤오프($H_{\text{rel}}(200\text{Hz})$)를 결합:
       - `small_portable`: $H_{\text{rel}}(200\text{Hz}) < -10\text{ dB}$ 또는 $\text{THD} > 6\%$ → `safeMaxVolume`을 `72–80`으로 제한.
       - `standard_bt`: 일반 블루투스/데스크톱 스피커 → `safeMaxVolume = 85–90`.
       - `full_range`: 평탄한 외장 스피커 → `safeMaxVolume = 95`.

---

### 4.3 Stage 3 — Mode B: 듀얼 기기 벽/문 투과 실측 (선택 +15초, `Clinic` / `trial`)

실제 사람 대화 녹음 없이 **그 상담실 문과 벽의 실제 투과 특성**을 측정합니다.

1. **원장님 폰(`/app`) 프로브 재생 (`LTASSProbePlayer`)**:
   - 위저드 안내: *"상담실 안 내담자 의자에 폰을 두고 평소 대화 크기(폰 볼륨 약 75%)로 맞춘 뒤 문을 닫아주세요."*
   - 원장님이 `투과 측정 시작`을 누르면 `5초` 카운트다운(문 닫고 이동할 여유 시간) 후 폰 Web Audio가 **6초간 비언어 한국어 음성 스펙트럼 모의신호**를 로컬 합성·재생합니다(오디오 파일 다운로드 0 bytes).
   - 신호 구성: ANSI S3.5 장기 평균 음성 스펙트럼(LTASS) 성형 노이즈 + `4.0Hz` 음절 변조 포락선(`m = 0.5`, 실제 말소리의 시간-주파수 특성 재현, 언어 내용 없음).
2. **대기실 키오스크(`/kiosk`) 투과 수음 & 분석**:
   - 서버 `CALIBRATION_PLAY_PROBE` 수신 직후 7.5초 창(`0.5s` 여유 + `6.0s` 신호 + `1.0s` 여유) 동안 15개 1/3옥타브 밴드 파워를 수집하고, 안정 중앙 구간(`1.0s–5.5s`)의 75퍼센타일 파워 $P_{\text{rx}}(f_b)$를 산출합니다.
   - 직전 배경소음 $P_{\text{amb}}(f_b)$와 비교해 대역별 투과 신호 에너지 $P_{\text{leak}}(f_b) = \max(0,\, P_{\text{rx}}(f_b) - P_{\text{amb}}(f_b))$ 및 투과 SNR 계산:
     $$\text{SNR}_{\text{leak}}(f_b) = 10\log_{10}\!\left(\frac{P_{\text{leak}}(f_b)}{P_{\text{amb}}(f_b) + \epsilon}\right)$$
3. **누출 패턴 분류 (`leakage_type`)**:
   - `minimal`: 전 대역 가중 평균 $\text{SNR}_{\text{leak}} < +2.5\text{ dB}$ (방음이 이미 우수 → 과도한 마스킹 방지).
   - `low_mid_wall`: `250–800Hz` 평균 SNR이 `1.25–3.15kHz`보다 `≥ 4.5 dB` 높음 (석고 가벽·두꺼운 목문형).
   - `high_mid_gap`: `1.25–3.15kHz` 평균 SNR이 `250–800Hz`보다 `≥ 3.0 dB` 높음 (유리 파티션·문틈·환기구형).
   - `broadband`: 전 대역 균일 누출 (얇은 파티션·오픈 복도형).

---

### 4.4 Stage 4 — `CalibrationSolver` 인터페이스 & Phase 1 STI 제약 최적화

기존 [`LOCAL_VOICE_AI_DESIGN.md`](./LOCAL_VOICE_AI_DESIGN.md)의 `VoiceDetector` 패턴과 동일하게, 2차 ONNX 모델로 무중단 교체할 수 있는 추상 인터페이스를 정의합니다.

```ts
export interface RoomMeasurement {
  mode: "single" | "dual";
  /** 15개 1/3옥타브 밴드 (160Hz..4kHz) 상대 배경소음 dB */
  ambientRelDb: Float32Array;
  /** 15개 밴드 스피커+공간 상대 주파수 응답 H_rel (dB, 250–2500Hz 평균 = 0) */
  roomResponseRelDb: Float32Array;
  /** 대역별 실측 잔향 RT60 (초): [500Hz, 1kHz, 2kHz] */
  rt60BandsSec: [number, number, number];
  /** 대표 잔향 시간 (초) */
  roomRt60Sec: number;
  /** GCC-PHAT 추정 음향 지연 (ms) */
  delayMs: number;
  /** Farina 2/3차 고조파 기반 왜곡률 (%) */
  thdPercent: number;
  /** Mode B 전용: 15개 밴드 벽/문 투과 초과 SNR (dB). Mode A에서는 null */
  leakageSnrDb: Float32Array | null;
  /** 측정 당시 키오스크 마스터 볼륨 (0–100) 및 마스킹 기준선 */
  referenceMasterVolume: number;
}

export interface CalibrationSolver {
  readonly id: "dsp-sti-v1" | "onnx-room-v2";
  init?(assets?: { modelUrl?: string; wasmBaseUrl?: string }): Promise<void>;
  solve(measurement: RoomMeasurement, clinicCategory?: string): Promise<RoomCalibrationProfile>;
}
```

#### Phase 1 구현체: `DspStiCalibrationSolver` (`"dsp-sti-v1"`)

1. **6밴드 룸 보정 EQ 산출 (Cut-First, 과보정 금지)**:
   - 중심 주파수: `f_c = [200, 360, 650, 1150, 2000, 3200] Hz` (Peaking Biquad, $Q = [1.0, 1.2, 1.2, 1.3, 1.3, 1.1]$).
   - 각 밴드 $j$의 국부 응답 편차 $\Delta_j = H_{\text{rel}}(f_{c,j})$에 대해 역보상을 계산하되, **물리적 안전 비대칭 클램핑**을 적용합니다:
     $$g_j = \begin{cases} \max(-6.0,\; -0.80\,\Delta_j) & \text{if } \Delta_j > 0 \text{ (룸 피크/부밍 감쇄 우선)} \\ \min(+3.5,\; -0.45\,\Delta_j) & \text{if } \Delta_j \le 0 \text{ (정재파 딥 과보정 방지)} \end{cases}$$
   - **소형 스피커 보호 규칙**: $H_{\text{rel}}(200\text{Hz}) < -10\text{ dB}$이면 $g_0(200\text{Hz}) = \min(g_0, 0)$으로 저역 부스트를 동결하고, `360Hz` 부스트도 `+1.5 dB`로 캡합니다.
   - **고역 자극 보호**: `3200Hz` 밴드는 최대 `+1.5 dB`를 절대 넘지 않도록 제한(8시간 치찰음 피로 방지).

2. **ANSI S3.5 기반 SII / 추정 STI 목적함수 최적화**:
   - 15개 1/3옥타브 밴드(`160Hz–4kHz`)의 음성 명료도 중요도 가중치 $I_b$ ($\sum I_b = 1$, ANSI S3.5 표준, `500Hz–2.5kHz`에 약 78% 집중)를 사용합니다.
   - Mode A에서는 공간 유형·잔향·클리닉 업종(`counseling` / `psychiatry` / `dermatology` / `dental`)으로부터 보수적 표준 벽 투과 사전분포 $\hat{S}_{\text{leak}, b}$를 생성하고, Mode B에서는 실측 `leakageSnrDb`를 직접 투입합니다.
   - 후보 파라미터 $\phi = (\text{mode}, \text{maskingLevel}, \text{ceilingHzDelta}, \text{tiltDbDelta}, \text{bodyPeakDbDelta}, \text{textureRelDbDelta})$에 대해:
     - 보정 EQ + 마스커 오프셋 + 실측 $H_{\text{rel}}(f_b)$를 통과한 예측 마스커 스펙트럼 $M_b(\phi)$ 계산(기존 `SpaceMasker.ts`의 `biquadMagSq`·`pinkPsd` 해석식을 순수 TS 모듈로 공유).
     - 대역별 실효 말소리-대-마스커 비 $\text{SNR}_{\text{eff}, b}(\phi) = S_{\text{leak}, b} - 10\log_{10}(10^{M_b(\phi)/10} + 10^{N_{\text{amb}, b}/10})$와 방 잔향에 의한 변조 감쇄 $m_b(RT_{60})$를 결합해 추정 명료도 $\widehat{\text{STI}}(\phi) \in [0, 1]$ 계산.
     - 경량 좌표 하강(Coordinate Descent, `< 15ms` in Worker)으로 아래 목적함수를 최소화합니다:
       $$\mathcal{L}(\phi) = \max\!\big(0,\; \widehat{\text{STI}}(\phi) - 0.18\big)^2 \cdot 12.0 + 0.15\,\widehat{\text{STI}}(\phi) + 0.08\,\text{Sharpness}(\phi) + 0.04\,\|\phi_{\text{delta}}\|^2$$
   - 오프셋 안전 범위:
     - `ceilingHzDelta ∈ [-350, +450] Hz` (실제 적용 시 최종 `ceilingHz ∈ [1700, 2900] Hz` 보장)
     - `tiltDbDelta ∈ [-1.5, +1.5] dB`
     - `bodyPeakDbDelta ∈ [-1.5, +2.0] dB`
     - `textureRelDbDelta ∈ [-2.0, +2.0] dB`

3. **`PianoGenerator` 실측 잔향 연동 스케일링**:
   - 기준 일반 방 잔향 $RT_{60,\text{ref}} = 0.45\text{ s}$ 초과 시 울림 중복을 막기 위해 합성 리버브 자동 감쇄:
     $$\text{wetScale} = \text{clamp}\!\big(1 - 0.55\,(RT_{60,\text{room}} - 0.45),\; 0.45,\; 1.0\big)$$
     $$\text{rt60Scale} = \text{clamp}\!\left(\sqrt{\max\big(0.25,\; 1 - 0.45\,(RT_{60,\text{room}} - 0.45)\big)},\; 0.55,\; 1.0\right)$$

4. **프라이버시 보호 등급 & 배치 개선 팁 규칙**:
   - `A+`: $\widehat{\text{STI}}_{\text{after}} \le 0.18$ ("대화 내용 식별 불가 수준")
   - `A`: $0.18 < \widehat{\text{STI}}_{\text{after}} \le 0.28$ ("실용적 대화 프라이버시 확보")
   - `B`: $0.28 < \widehat{\text{STI}}_{\text{after}} \le 0.42$ ("일부 단어 유출 가능 — 배치 개선 권장")
   - `C`: $\widehat{\text{STI}}_{\text{after}} > 0.42$ ("물리적 문틈/스피커 거리 보완 필요")
   - 자동 생성 팁(최대 3개, 진단 기반 결정론적 매핑): 예) `high_mid_gap` → *"상담실 문 앞 1~2m 이내에 스피커를 배치하면 문틈 고음 누출 차폐가 크게 향상됩니다"*, `small_portable` → *"스피커 저역 한계가 감지되었습니다. 벽면 가까이 두면 자연스러운 저음 보강에 도움이 됩니다"*, `roomRt60 > 0.85s` → *"공간 울림이 커 피아노 잔향을 자동으로 줄였습니다"*.

---

### 4.5 Stage 5 — 선택적 20초 A/B 주관 선호 튜닝 (`PreferenceTuner`)

물리 측정 직후 원장님이 현장에서 실제 보정된 소리를 들으며 **최대 3라운드(라운드당 5~7초)** 1탭 피드백으로 3개 심리음향 잠재축 $\mathbf{u} = (u_{\text{mask}}, u_{\text{warm}}, u_{\text{piano}}) \in [-1, +1]^3$을 수렴시킵니다.

| 원장님 1탭 피드백 | 잠재축 업데이트 ($\eta_t \in \{0.55, 0.35, 0.20\}$) | 실제 오디오 매핑 |
| :--- | :--- | :--- |
| **딱 좋아요 (확정)** | 튜닝 종료 → 최종 프로필 확정 | 현재 상태 유지 |
| **말소리가 아직 조금 들려요** | $u_{\text{mask}} \mathrel{+}= \eta_t$ | `masking_level` $+6\eta_t$, `textureRelDbDelta` $+1.2\eta_t$, `ceilingHzDelta` $+180\eta_t$ |
| **소리가 웅웅거려요 (답답함)** | $u_{\text{warm}} \mathrel{-}= \eta_t$ | `200/360Hz` EQ $-1.8\eta_t\text{ dB}$, `bodyPeakDbDelta` $-1.0\eta_t$, `tiltDbDelta` $+0.8\eta_t$ |
| **소리가 조금 날카로워요** | $u_{\text{warm}} \mathrel{+}= \eta_t$ | `2000/3200Hz` EQ $-1.8\eta_t\text{ dB}$, `ceilingHzDelta` $-250\eta_t$ |
| **피아노를 좀 더 잔잔하게 / 선명하게** | $u_{\text{piano}} \mathrel{\mp}= \eta_t$ | `piano_density` $\mp 12\eta_t$, `wetScale` 미세 조정 |

- 모든 스텝 결과는 Stage 4의 안전 클램핑(EQ `[-6, +3.5] dB`, `safeMaxVolume`)을 재적용한 뒤 `CALIBRATION_PREVIEW` WS 이벤트로 키오스크에 **`0.5초` 크로스페이드 즉시 반영**됩니다.
- **Before/After 즉시 비교 버튼**: *"보정 전(기본) ↔ 보정 후(맞춤)"* 토글 시 키오스크의 `roomEq`·`maskerOffsets`·`pianoReverb`를 `0.4초` 페이드로 전환 청음할 수 있습니다.

---

### 4.6 Stage 6 — Phase 2 확장 로드맵: `OnnxRoomSolver` (`"onnx-room-v2"`)

- `CalibrationSolver` 인터페이스 뒤에 무중단 교체 가능하며, 이미 배포된 [`frontend/public/ml/ort/`](../frontend/public/ml/ort/) 단일 스레드 WASM SIMD 런타임을 재사용합니다(`COOP/COEP` 헤더 불필요).
- **합성 학습 데이터 파이프라인 (실제 녹음 0건)**:
  - `Pyroomacoustics` RIR (면적 6–80㎡, 유리/석고/타일/카펫 흡음 조합) × 측정된 소형/블루투스 스피커 IR × 벽체 투과 곡선(STC 25–45) × 한국어 음성.
  - 입력: 15밴드 `roomResponseRelDb` + 15밴드 `ambientRelDb` + `rt60BandsSec` + `thdPercent` + `delayMs` (35차원) → 경량 MLP/1D-CNN (`INT8` ONNX `< 120KB`) → 공간 유형 분류(6클래스) + Mode A용 벽 투과 사전분포 $\hat{S}_{\text{leak}}$ + 최적 파라미터 초기값 추론.

---

### 4.7 기존 로컬 음성 감지 AI (`AdaptiveVoiceSensor`)와의 시너지

- 보정 프로필이 적용되거나 ON/OFF 전환될 때 `fft_enabled`가 활성 상태라면 [`CloudMaskEngine`](../frontend/src/audio/CloudMaskEngine.ts)가 즉시 `fftSensor.recalibrate()`를 호출해 바뀐 스피커-공간 커플링으로 인한 오탐 부스트를 원천 차단합니다.
- 캘리브레이션에서 실측한 음향 지연 `delayMs`를 `echoSuppressor`의 초기 지연 힌트로 전달해 블루투스 스피커 환경의 초기 수렴 시간을 `1.5s → 0.5s`로 단축합니다.

---

## 5. 오디오 엔진 통합 명세 (`frontend/src/audio/`)

### 5.1 신호 그래프 통합 위치 (헤드룸 & AEC 일관성 보장)

```mermaid
flowchart LR
    M["SpaceMasker\n(+ RoomMaskerOffsets)"] --> RB["roomBus"]
    P["PianoGenerator\n(+ wetScale / rt60Scale)"] --> RB
    RB --> EQ["6-Band RoomCalibrationEq\n(Peaking Biquad × 6)"]
    EQ --> RT["roomNormTrim\n(250Hz–4kHz RMS 정규화)"]
    RT --> MG["masterGain"]
    MG --> HR["headroom (-2dB)"]
    HR --> LIM["limiter (-2dB thr)"]
    LIM --> CT["ceilingTrim (-1dBFS)"]
    CT --> ANA["analyser → destination"]
    CT -. "Post-EQ Reference Tap" .-> VAD["AdaptiveVoiceSensor\n(EchoSuppressor)"]
```

- **왜 `roomBus → roomEq → roomNormTrim → masterGain` 위치인가?**
  1. `SpaceMasker`와 `PianoGenerator` 모두 동일한 스피커·방 공진 보정을 함께 받습니다.
  2. `roomNormTrim`이 `biquadMagSq` 해석 적분으로 6밴드 EQ의 `250Hz–4kHz` RMS 변화를 상쇄해 **리미터 헤드룸(`-1dBFS`)과 슬라이더 볼륨감을 완벽히 유지**합니다.
  3. `ceilingTrim`이 이미 EQ가 반영된 최종 스피커 출력을 탭하므로 `AdaptiveVoiceSensor`의 자기 출력 제거(NLMS)가 추가 보정 없이 100% 정합성을 유지합니다.
  4. 보정 OFF / Before-After 토글 시 6개 `BiquadFilterNode.gain`을 `0 dB`로 `setTargetAtTime(0, now, 0.12)` 램핑하여 **클릭·무음 0%**로 전환합니다.

### 5.2 모듈별 변경 계획

| 파일 | 변경 내용 |
| :--- | :--- |
| `frontend/src/audio/biquadMath.ts` (신규, 추출) | [`SpaceMasker.ts`](../frontend/src/audio/SpaceMasker.ts#L284-L394)의 RBJ `biquadCoefficients`, `biquadMagSq`, `pinkPsd`, `integrateLog`를 순수 무의존 모듈로 분리해 `SpaceMasker`·`CloudMaskEngine`·`CalibrationSolver`가 공유 |
| [`SpaceMasker.ts`](../frontend/src/audio/SpaceMasker.ts) | `setRoomOffsets(offsets \| null, rampSec = 0.6)` 추가. `SPACE_DSP[mode]`에 오프셋 합성(`blue_sky`는 `0.25×` 스케일) 후 `computeCalibration` 재계산 및 `bedFilters`/`textureTrim` 부드러운 램핑 |
| [`PianoGenerator.ts`](../frontend/src/audio/PianoGenerator.ts) | `setRoomReverbScale(wetScale, rt60Scale, rampSec = 0.8)` 추가. `wetGain`/`dryGain` 즉시 램핑, `rt60Scale`은 `0.05` 단위 양자화 키(`${mode}:${q}`)로 `contextReverbCache`에 캐싱 후 `switchReverb` 클릭 없는 크로스페이드 |
| [`CloudMaskEngine.ts`](../frontend/src/audio/CloudMaskEngine.ts) | `roomEq` 6밴드 + `roomNormTrim` 체인 삽입, `applyCalibration(profile \| null, rampSec)`·`setCalibrationPreview(profile \| null)` 추가, 캘리브레이션 중 일시정지/복원 헬퍼 및 완료 시 `fftSensor.recalibrate()` 연동 |
| `frontend/src/audio/calibration/` (신규, 온디맨드 동적 import) | `types.ts`, `probeGenerator.ts`(ESS + LTASS), `roomAnalyzer.ts`(Farina 역필터·1/3옥타브·Schroeder/Lundeby $RT_{60}$·THD), `stiSolver.ts`(`DspStiCalibrationSolver`), `preferenceTuner.ts`(A/B 튜닝), `room-calibration.worker.ts`, `RoomCalibrator.ts` |

---

## 6. 데이터베이스 스키마, REST API & WebSocket 프로토콜

### 6.1 DB 스키마 변경 (Alembic `0003_zone_calibration.py`)

신규 테이블 없이 [`backend/app/models/entities.py`](../backend/app/models/entities.py#L97-L117)의 `Zone` 모델에 3개 컬럼만 추가합니다(PostgreSQL & SQLite 테스트 환경 100% 호환).

```python
class Zone(Base):
    # ... 기존 컬럼 유지 ...
    calibration_enabled: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    calibration_profile: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    calibration_backup: Mapped[dict | None] = mapped_column(JSON, nullable=True)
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
  "piano_reverb": {
    "wet_scale": 0.72,
    "rt60_scale": 0.82
  },
  "preference_axes": {
    "masking": 0.2,
    "warmth": 0.35,
    "piano": 0.0
  },
  "recommended": {
    "space_mode": "canyon",
    "masking_level": 72,
    "piano_density": 50,
    "master_volume": 68
  },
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

- **엄격한 서버 측 경계 검증**: `eq_bands` 길이 정확히 6개, `freq ∈ [100, 5000]`, `q ∈ [0.5, 4.0]`, `gain_db ∈ [-6.0, 4.0]`, 직렬화 크기 `≤ 8 KB`, `tips`는 허용된 코드 열거형만 통과(XSS/임의 데이터 주입 원천 차단).

### 6.3 요금제 권한 매트릭스 ([`backend/app/services/plans.py`](../backend/app/services/plans.py))

| 플래그 (`PlanConfig` / `features`) | `trial` (14일) | `solo` (월 29,000원) | `clinic` (월 79,000원) | `expired` |
| :--- | :---: | :---: | :---: | :---: |
| `room_calibration_basic` (Mode A 단일 기기 + A/B 튜닝 + 롤백) | ✅ | ✅ (1존) | ✅ (최대 5존) | ❌ (기존 적용값 유지) |
| `room_calibration_dual` (Mode B 듀얼 벽 투과 실측 + 상세 STI 리포트) | ✅ | ❌ | ✅ | ❌ |

- `serialize_zone(zone, tier)` 처리:
  - `calibration_enabled`, `calibration_profile`, `has_calibration_backup: bool`을 `ZoneOut`에 포함.
  - `solo`에서 `calibration_profile` 조회 시 `diagnostics`는 기본 항목(`room_rt60_sec`, `speaker_class`, `safe_max_volume`, `is_bluetooth`)만 제공하고, Mode B 저장/시작 요청 시 `403 plan_forbidden` 반환.
  - `kiosk` 수신용 `STATE_SYNC` 및 `/kiosks/me/bootstrap`에는 DSP 실행에 필요한 프로필이 포함되어 **오프라인 PWA 재부팅 시에도 맞춤 EQ와 잔향 보정이 100% 유지**됩니다.

### 6.4 REST API 엔드포인트 (`/api/v1`)

| Method & Path | 설명 | 권한 |
| :--- | :--- | :--- |
| `PUT /zones/{zone_id}/calibration` | 캘리브레이션 프로필 저장(기존 값은 `calibration_backup`으로 자동 보관) + `calibration_enabled = true` + 선택적 추천 슬라이더 반영 → `STATE_SYNC` 브로드캐스트 | JWT + `basic` (Mode B는 `dual`) |
| `PATCH /zones/{zone_id}/calibration/toggle` | `{ enabled: boolean }` — 보정 1탭 ON/OFF 전환 → `STATE_SYNC` | JWT |
| `POST /zones/{zone_id}/calibration/rollback` | `calibration_profile` ↔ `calibration_backup` 스왑 복원 → `STATE_SYNC` | JWT + `basic` |
| `DELETE /zones/{zone_id}/calibration` | 보정 프로필 초기화(`enabled = false`, `profile = null`) → `STATE_SYNC` | JWT |

### 6.5 실시간 WebSocket 릴레이 프로토콜 (`/ws/remote` ↔ `/ws/kiosk`)

[`backend/app/ws/manager.py`](../backend/app/ws/manager.py)에 존당 최대 1개의 인메모리 `CalibrationSession(session_id, clinic_id, zone_id, device_id, mode, expires_at)`를 관리합니다(TTL `120초`, 소켓 단절 시 자동 취소 브로드캐스트).

```mermaid
sequenceDiagram
    participant P as 원장님 폰 (/app)
    participant API as FastAPI WS Broker
    participant T as 대기실 태블릿 (/kiosk)

    P->>API: CALIBRATION_START {zone_id, mode: "dual"}
    API->>API: 플랜 권한 검증 + session_id 발급 (TTL 120s)
    API-->>T: CALIBRATION_START {zone_id, session_id, mode: "dual"}
    Note over T: 마이크 권한 미허용 시 1탭 직원 배너 표시
    T-->>API: CALIBRATION_STATUS {stage: "measuring_ambient", progress: 15}
    API-->>P: CALIBRATION_STATUS (진행률 UI 갱신)
    T-->>API: CALIBRATION_STATUS {stage: "measuring_sweep", progress: 45}
    API-->>P: CALIBRATION_STATUS
    T-->>API: CALIBRATION_STATUS {stage: "awaiting_room_placement", progress: 65}
    API-->>P: CALIBRATION_STATUS ("상담실 안에 폰을 두고 문을 닫아주세요")
    P->>API: CALIBRATION_LEAKAGE_READY {zone_id, session_id}
    API-->>T: CALIBRATION_START_LEAKAGE {zone_id, session_id}
    T-->>API: CALIBRATION_STATUS {stage: "measuring_leakage", progress: 75}
    API-->>P: CALIBRATION_PLAY_PROBE {zone_id, session_id, duration_ms: 6000}
    Note over P: 폰에서 6초 LTASS 모의신호 재생 (녹음 없음)
    Note over T: 투과 수음 완료 → 즉시 track.stop() → Worker STI 최적화 (<400ms)
    T-->>API: CALIBRATION_RESULT {zone_id, session_id, draft_profile}
    API-->>P: CALIBRATION_RESULT (상세 리포트 + A/B 튜닝 화면 진입)
    P->>API: CALIBRATION_PREVIEW {zone_id, session_id, profile | null}
    API-->>T: CALIBRATION_PREVIEW (0.5초 크로스페이드 실시간 청음)
    P->>API: PUT /api/v1/zones/{zone_id}/calibration (확정 저장)
    API-->>T: STATE_SYNC (calibration_enabled: true + 최종 프로필 영구 반영)
```

---

## 7. 프라이버시 보증, UI/UX 및 i18n 카피 분리

### 7.1 Zero-Recording 구조적 검증 체크리스트
- [ ] 평상시 영업 중(`IDLE` / `APPLIED`) 캘리브레이션 모듈은 `getUserMedia`를 절대 호출하지 않음(마이크 권한 0% 유지).
- [ ] `RoomCalibrator`는 모든 종료 경로(완료·취소·오류·탭 숨김·WS 단절·120초 타임아웃)의 `finally`에서 `stream.getTracks().forEach(t => t.stop())` 실행.
- [ ] `room-calibration.worker.ts`는 각 스윕/투과 창 분석 직후 PCM 버퍼를 `.fill(0)`으로 즉시 소거하며, 네트워크·스토리지 API를 일절 호출하지 않음.
- [ ] `CALIBRATION_RESULT` 및 `PUT /calibration` 페이로드는 오직 스칼라 수치(`RoomCalibrationProfile`, `< 4KB`)만 전송, 오디오 데이터 0 bytes.
- [ ] 외부 서버 학습·익명 통계 집계 0% (해당 존의 DB 레코드에만 보관, `DELETE /calibration` 시 즉시 삭제).

### 7.2 환자 안심 우선 카피 분리 (`ko.json` / `en.json`)

| 노출 위치 | 한국어 카피 (`ko.json`) | 영문 카피 (`en.json`) | 의도 |
| :--- | :--- | :--- | :--- |
| **대기실 `/kiosk` 안심 배지 (보정 적용, 감응 OFF)** | `대화 프라이버시 음향 보호 중 · 공간 맞춤 음향 적용 · 녹음 없음` | `Speech Privacy Active · Room-Tuned Sound · No Recording` | "AI·측정·등급" 용어 배제, 자연스러운 안심감 전달 |
| **대기실 `/kiosk` 안심 배지 (보정 적용, 감응 ON)** | `대화 프라이버시 음향 보호 중 · 공간 맞춤 · 로컬 음향 감응 · 녹음·변환·전송 없음` | `Speech Privacy Active · Room-Tuned · Local Sound Response · No Recording or Transcription` | 기존 프라이버시 봉인 문구와 일관 유지 |
| **대기실 `/kiosk` 1탭 직원 승인 배너** | `공간 음향 최적화 요청 · 빈 공간에서 시작을 눌러주세요 (완료 즉시 마이크 자동 종료)` | `Room Sound Calibration Requested · Tap Start in an Empty Room (Mic Closes Automatically)` | 원격 요청 시 명확한 직원 동의·즉시 종료 고지 |
| **관리자 `/app` 존 카드 배지** | `공간 맞춤 적용됨 (A+)` / Solo: `공간 맞춤 적용됨` | `Room Calibrated (A+)` / Solo: `Room Calibrated` | 관리자에게 보정 상태와 신뢰 등급 즉시 가시화 |
| **관리자 `/app` A/B 튜닝 안내** | `보정된 소리를 5초 들어보시고 느낌을 선택해 주세요` | `Listen for 5 seconds and pick how it feels` | 음향 전문 용어 없이 직관적 언어 사용 |

---

## 8. 합성 음향 벤치마크 및 검증 계획 (`frontend/tests/calibration_benchmark/`)

실제 마이크·현장에 의존하지 않고, [`voice_ai_benchmark`](../frontend/tests/voice_ai_benchmark/)와 동일한 결정론적 합성 음향 하네스로 `RoomAnalyzer + DspStiCalibrationSolver + PreferenceTuner` 전체 파이프라인을 정량 검증합니다.

| # | 시나리오 | 합성 입력 구성 | 합격 기준 |
| :---: | :--- | :--- | :--- |
| **A0** | **DSP · 계측 정합성 & 가드** | LTASS 스펙트럼, Mode B 리드인(`0/0.25/0.5/1.5s`), `refDual` 리드 무음(`0/100/300ms`), `420ms` BT, 무신호 노이즈, `NaN` 오프셋, 무음 배경 | LTASS 15밴드 오차 `≤ ±1 dB`, 리드인 변동 `≤ 1.5 dB`, `refDual` 지연 오차 `0 ms`, 무신호 PMR 거부(`isValid === false`), `NaN`→유한 출력, 무음 `isSteady === false` |
| **C1** | **소형 블루투스 스피커 왜곡** | `220Hz` 24dB/oct HPF + `2.2kHz` `+7dB` 공진 피크 + `160ms` 지연 + `5%` 소프트 클리핑 + THD 스윕(`4.5/5.5/7%`) | `2.2kHz` 잔여 피크 `≥ 3.5 dB` 감쇄(`2000Hz EQ ≤ -4 dB`), `200Hz ≤ 0 dB`, `is_bluetooth`, `delayMs` 오차 `≤ 3ms`, `small_portable`(저역 롤오프), THD 증가 시 `safe_max_volume` 단조 감쇄(`≤ 80`) |
| **C2** | **유리 파티션 · 긴 잔향 복도 (Mode B)** | 합성 RIR $RT_{60} = 1.1\text{s}$ + 문틈 고역 투과(`1.2–3.5kHz`) + 실제 `counseling_speech.mp3` + 실측 음향 커플링 | $RT_{60}$ 오차 `≤ ±15%`, `wet_scale ≤ 0.72`, `ceiling_hz_delta > 0`, **라우드니스 초과 `≤ +4.0 dB` 유지**, 최종 `STI ≤ 0.20 (A+)` & **ΔSTI ≥ 0.05**, 실음성 SII `≥ 0.05` 개선, 워밍업 연산 중앙값 `< 40ms` |
| **C3** | **석고 가벽 · 저중역 부밍 방 (Mode B)** | `350Hz` `+8dB` 룸 공진 + 저중역(`250–900Hz`) 벽 투과 음성 | `360Hz` EQ `≤ -4 dB` 감쇄, `body_peak_db_delta > 0`, `leakage_type === "low_mid_wall"`, 최종 `STI ≤ 0.20`, 라우드니스 `≤ +4.0 dB` |
| **C4** | **정재파 깊은 딥 (Mode A & B 과보정 방지)** | `800Hz` 깊은 노치(`H_rel(800) ≤ -8 dB` 사전 조건 확인), Mode A·B 양쪽 | `800Hz ±0.6 oct` 내 EQ 부스트 `≤ +1.0 dB`, 전 대역 `[-6.0, +3.5] dB`, `roomNormTrim` 후 `250Hz–4kHz` RMS 편차 `≤ ±0.5 dB` |
| **C5** | **방음 우수 vs 심각 누출 분별 + 폭주 방지** | `+1 dB`(우수) vs `+15 dB`(심각) vs `+8 dB`·Mode A 상담실 | 우수: `A+` · `minimal` · 과도 부스트 없음 / 심각: 배치 팁 · **ΔSTI ≥ 0.12** / 전 케이스 라우드니스 `≤ +4.0 dB` (95/95 폭주 0건) |
| **C6** | **다축 A/B 선호 튜닝 · 실시간 등급 갱신 · 보안 클램프** | 6종 가상 원장님(단축 4 + 다축 2) 3라운드 + 경계선 치과 `harsh` 탭 `rescoreProfile` + 악의적 JSON 퍼징 6종 | 3라운드 내 목표 축 오차 `≤ 0.25`, 튜닝 시 `estimated_sti_after`/`privacy_grade` 즉시 재계산, 역순 EQ·위조 enum·등급 불일치 등 `clampCalibrationProfile` 6/6 차단 |
| **C7** | **권한·롤백·WS 안전성 & E2E** | Backend `pytest` + Playwright E2E | `Solo` Mode B 차단(`plan_forbidden`), `expired` 신규 측정 차단, 롤백·초기화 정상, WS 단절 시 120s TTL·마이크 즉시 해제·이전 재생 복원, 오프라인 PWA 재부팅 후 EQ 유지 |

---

## 9. 단계별 구현 로드맵

설계서 리뷰 확정 후 아래 5단계 순서로 구현 및 검증합니다.

1. **Step 1 — 순수 음향 DSP & STI 최적화 코어 + 합성 벤치마크 (C1–C6)**:
   - `biquadMath.ts` 공통 추출 + `probeGenerator.ts`, `roomAnalyzer.ts`, `stiSolver.ts`, `preferenceTuner.ts` 작성.
   - `frontend/tests/calibration_benchmark/`로 C1–C6 정량 통과 확인.
2. **Step 2 — `CloudMaskEngine` 풀 어쿠스틱 통합**:
   - `SpaceMasker.setRoomOffsets()`, `PianoGenerator.setRoomReverbScale()`, `CloudMaskEngine` 6밴드 `roomEq` + `roomNormTrim` + Before/After 클릭 없는 크로스페이드 + `RoomCalibrator` & `room-calibration.worker.ts` 연결.
3. **Step 3 — 백엔드 스키마·권한·REST·WS 세션 릴레이**:
   - Alembic `0003_zone_calibration.py`, `plans.py` 계층형 권한(`room_calibration_basic/dual`), `dto.py`/`serializers.py`, REST 4종(`PUT/PATCH/POST rollback/DELETE`), `ws/manager.py` 세션 릴레이 + `pytest` 스위트 통과.
4. **Step 4 — 프론트엔드 원격 마법사·리포트·키오스크 UI & i18n**:
   - `/app` 존 카드 내 캘리브레이션 마법사(Mode A/B), `LTASSProbePlayer`, 20초 A/B 선호 튜닝, Before/After 청음 토글, 상세 리포트(등급·팁·롤백).
   - `/kiosk` 1탭 직원 승인 배너, 숨김 패널 단독 실행, 안심 배지 업데이트 및 `ko.json`/`en.json` 반영.
5. **Step 5 — 통합 E2E 검증 (C7) & 최종 안정화**:
   - 기존 백엔드 `pytest` + 프론트엔드 `e2e_smoke.py` + `voice_ai_benchmark` 회귀 없음 확인 및 C7 신규 E2E 통과.
