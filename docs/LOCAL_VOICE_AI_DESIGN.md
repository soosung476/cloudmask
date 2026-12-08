# CloudMask 브라우저 로컬 음성 감지 AI 설계서 (Local Voice Detection AI)

> **한 줄 정의**: 기본 마이크 권한 0%·음성 미저장 원칙을 100% 유지하면서, Opt-in 활성화 시 브라우저 내부(`AudioWorklet + Web Worker + ONNX WASM SIMD`)에서 CloudMask 자체 마스커·피아노 출력을 제거하고 **문 너머 투과 말소리와 대기실 대화만 정밀 감지**해 적응형 마스킹(`0..+6dB`)을 제어하는 완전 오프라인 로컬 AI 엔진 설계서입니다.

---

## 1. 확정된 핵심 의사결정 요약 (`/grill-me` 합의안)

| 영역 | 확정된 의사결정 | 설계 근거 |
| :--- | :--- | :--- |
| **감지 범위** | **말소리 전용 적응형 마스킹 (VAD + 강도 추정)** | 기존 `LocalFftSensor`를 대체/업그레이드. 문 닫힘·에어컨·치과 기구 등 비음성 소음 오탐을 제거하고 실제 말소리에만 부드럽게 반응 |
| **타깃 음향 시나리오** | **혼합 대응 (문/벽 너머 투과 대화 + 대기실 근거리 대화)** | `200Hz–2.2kHz` 저중역 먹먹한 투과 음성과 근거리 대화를 모두 포착하면서 비음성 소음은 차단 |
| **AI 모델·런타임 전략** | **2단계 확장형 (`VoiceDetector` 플러그인 인터페이스)** | 1차: **Silero VAD v5**(`onnxruntime-web`, 단일 스레드 WASM SIMD) + CloudMask 전용 전/후처리로 빠른 검증<br>2차: CloudMask 데이터로 학습한 초경량 TinyML(50–200KB)로 무중단 교체 가능 |
| **자기 출력 간섭 제거** | **Raw 캡처(`EC/NS/AGC=false`) + Worker 선형 GCC-PHAT(0–500ms) + 2-필터 MDF(코히런스 DTD)** | 브라우저 비선형 AEC 직렬 충돌·BT HFP 강등·DTD 교착을 원천 차단하고, 유선/블루투스(`100–420ms`) 환경에서도 자기 증폭 폭주 방지 |
| **로딩·PWA·호환성** | **온디맨드 버전화 캐시(`cloudmask-ml-<hash>`) + 단일 스레드 WASM SIMD + 500ms 워치독** | 기본 OFF 사용자 0바이트 부담, `COOP/COEP` 불필요, ORT 업그레이드 ABI 안전, 실패 시 유선만 `+2 dB` 폴백(BT는 `off`) |
| **제어 법칙 & API 호환** | **기존 `fft_enabled` 토글 호환 + `HEARTBEAT` 비오디오 `sensor_mode` 가산 확장** | `1.5s` Attack / `6.0s` Release / `+6dB` Max / `1.5s` Hangover(하한 0) + 폐루프 제약(`∂target/∂boost≤0.3`) + 원격 강등 가시화 |
| **프라이버시 UX 카피** | **OS 마이크 표시등과 정합되는 투명 고지 + 환자 화면 dB 부채널 제거** | 대기실 `/kiosk`는 "마이크로 주변 소리 크기만 실시간 측정 · 녹음·변환·전송 없음" 투명 고지(실시간 `+X.XdB` 비노출); 관리자/숨김 패널에서만 상세 상태 표시 |
| **검증 전략** | **폐루프 합성 음향 벤치마크 하네스 (홀드아웃 코퍼스 + 드리프트/코덱)** | `boost → 마스커 → RIR → SBC/AAC → mic` 폐루프에서 자기 증폭·클럭 드리프트·연속 기침·EQ 급변까지 정량 검증 |

---

## 2. 음향 문제 정의 및 목표 KPI

### 2.1 기존 `LocalFftSensor`의 한계와 CloudMask 고유 난제
현재 `frontend/src/audio/LocalFftSensor.ts`는 `AnalyserNode`의 `500Hz–3500Hz` 평균 대역 파워와 단일 스칼라 `couplingDb`만으로 초과 에너지를 산출합니다. 실제 상담실·병원 환경에서는 세 가지 한계가 발생합니다.

1. **비음성 소음에 의한 오탐(False Positive)**: 문 닫힘, 의자 끌림, 치과 석션/핸드피스, 기침, 에스프레소 머신, 에어컨 풍량 변화 등이 `500Hz–3500Hz` 에너지를 급증시켜 대화가 없는데도 마스킹이 `+4~+6dB`까지 치솟습니다.
2. **CloudMask 자기 출력(Self-Audio)의 음성 유사성**: `SpaceMasker.ts`의 Layer 2는 말소리 명료도(STI) 차폐를 위해 **4개 포먼트 대역(`320/650/1150/1650Hz`)을 음절 속도(`3–7.5Hz`)로 변조**합니다.
   - iPadOS Safari나 블루투스 스피커(`100–250ms` 가변 지연) 환경에서는 브라우저 `echoCancellation: true`가 Web Audio 출력을 충분히 지우지 못할 수 있습니다.
   - 참조 신호 제거 없이 기성 VAD에 마이크 입력을 직결하면 **자기 마스커 소리를 사람 말로 오인**하거나, 반대로 마스커 잔여음에 묻힌 실제 대화를 놓칩니다.
3. **벽/문 투과 음성의 주파수 감쇄**: 상담실 문 너머로 새어 나오는 말소리는 `2kHz` 이상 자음이 `-12~-24dB` 감쇄된 `200Hz–2.2kHz` 중심의 저-SNR 먹먹한 신호입니다.

### 2.2 정량 목표 KPI

| 지표 | 목표 기준 | 비고 |
| :--- | :--- | :--- |
| **자기 증폭 폭주 (Self-Runaway)** | 60초 무대화 구간 최대 부스트 **`≤ 0.2 dB`** | 4공간 모드 × 유선(20ms) / 블루투스(180ms) 지연 |
| **비음성 소음 오탐률 (FPR)** | 프레임 FPR **`< 5%`**, 오탐 부스트 **`< 0.5 dB`** | 문소리, 의자, 에어컨, 치과 드릴, 단발 기침 |
| **문 너머 투과 대화 탐지율 (TPR)** | **`≥ 90%`** (SNR 0 ~ +6 dB 조건) | `counseling_speech.mp3` + 1.8kHz 24dB/oct LPF + 잔향 |
| **대기실 근거리 대화 탐지율 (TPR)** | **`≥ 95%`** (SNR +3 ~ +15 dB 조건) | 일반 음성 구간 |
| **추론 지연 (Frame Latency)** | 32ms 프레임당 Worker 처리 **`< 8 ms`** (평균 `< 3 ms`) | iPad / 보급형 안드로이드 태블릿 기준 |
| **장시간 CPU / 메모리 점유** | 평균 CPU **`< 5%`**, 힙 증가 **`0 MB/hr`** (GC 안정) | 8–12시간 연속 키오스크 운영 |
| **네트워크/저장소 유출** | 오디오 데이터 송신/저장 **`0 bytes`** | Worker 내 네트워크·스토리지 미사용 |

---

## 3. 전체 시스템 아키텍처 및 스레드 토폴로지

오디오 재생(마스커 + 펠트 피아노)이 **절대 끊기지 않도록** 캡처(`AudioWorklet`), 신호처리·AI 추론(`Web Worker`), 제어·UI(`Main Thread`)를 3개 실행 컨텍스트로 완전 분리합니다.

```mermaid
flowchart LR
    subgraph Main["Main Thread (CloudMaskEngine)"]
        MIC_SRC["MediaStreamAudioSourceNode\n(Opt-in Built-in Mic, Raw Constraints)"]
        REF_TAP["ceilingTrim 출력 탭\n(roomEq·roomNormTrim·masterGain·limiter 반영 최종 출력)"]
        CTRL["AdaptiveVoiceSensor\n(500ms TELEMETRY 워치독 + 파사드)"]
        FALLBACK["LocalFftSensor\n(유선 전용 +2dB 캡 폴백 / BT는 off)"]
        MASKER["SpaceMasker\nsetAdaptiveBoostDb()"]
        PIANO["PianoGenerator\n0.5x Masker-Follow"]
    end

    subgraph Worklet["AudioWorklet Thread (voice-capture.worklet.js)"]
        LPF["Anti-Alias LPF (현행 8th Butter / 개정 Polyphase FIR ≥60dB@8kHz)\n+ 16kHz Resampler"]
        SYNC["DISARMED→ARM Dual Buffer + Ping-Pong Pool (N=4)\n512 samples (32ms) × [mic, ref] + seq"]
        ZERO["Silent Gain(0) → destination\n(Safari process() 틱 보장)"]
    end

    subgraph Worker["Dedicated Web Worker (voice-ai.worker.ts)"]
        AEC["Stage 2: 8192/16384-pt 선형 GCC-PHAT (0–500ms) + ASRC 드리프트 추적\n+ 2-Filter Subband MDF/NLMS (Coherence DTD) + Residual Suppressor"]
        GATE["Gate 0: 저전력 게이트 + 160ms RAM 프리롤"]
        VAD["Stage 3: VoiceDetector\n(Phase 1: Silero VAD v5 [1,576] ONNX WASM SIMD)"]
        FUSE["Stage 4: SpeechBoostController\n(폐루프 안전제약 ∂target/∂boost≤0.3 + Hysteresis/Hangover)"]
    end

    MIC_SRC -->|"input 0"| LPF
    REF_TAP -->|"input 1"| LPF
    LPF --> SYNC
    SYNC --> ZERO
    SYNC -. "MessageChannel (ARM 후)\nPing-Pong Pool Float32Array[1024] + seq" .-> AEC
    AEC --> GATE
    GATE --> VAD
    VAD --> FUSE
    FUSE -. "10Hz telemetry + seq\n{boostDb, speechProb, excessDb, delayMs}" .-> CTRL
    CTRL --> MASKER
    CTRL --> PIANO
    CTRL -. "유선 실패 시(BT는 off)" .-> FALLBACK
```

### 핵심 설계 포인트 (브라우저 실전 주의사항 반영)
1. **단일 `AudioWorkletNode` 2-입력 동기화 (`numberOfInputs: 2`) & 클록 경계 명시**:
   - `input[0]`에 내장 마이크(`MediaStreamAudioSourceNode`), `input[1]`에 `CloudMaskEngine`의 **`ceilingTrim` 출력 탭**(`roomBus → roomEq(6) → roomNormTrim → masterGain → headroom(-2dB) → limiter(-2dB) → ceilingTrim(-1dBFS)` 직후 최종 스피커 출력 신호)을 연결합니다.
   - 두 신호가 동일한 `AudioContext` 렌더 퀀텀(128 samples)으로 들어오므로 **내장 오디오 코덱에 한해** 디지털 탭 간 타임스탬프 드리프트가 없습니다. 반면 **블루투스 DAC·외장 USB ADC는 별도 발진자(20–100ppm 오차)**로 동작해 50분 운영 시 60–300ms 드리프트와 A2DP 계단 점프가 발생하므로, Stage 2에서 ASRC/지연 계단 추적으로 보정합니다.
2. **Safari / iPadOS `process()` 틱 보장**:
   - WebKit/Safari는 출력이 `ctx.destination`에 연결되지 않은 `AudioWorkletNode`의 `process()` 호출을 중단할 수 있습니다.
   - `numberOfOutputs: 1`로 두고 출력 버퍼는 항상 `0.0`으로 채운 뒤 `GainNode(gain = 0)`을 거쳐 `ctx.destination`에 연결합니다(하울링·스피커 출력 0%).
3. **`MessageChannel` 백프레셔 & 무할당 버퍼 풀 (`DISARMED → ARM`)**:
   - Worklet은 초기 `DISARMED` 상태로 대기하고 Worker가 `READY`를 보고한 뒤 `ARM` 신호를 받아야 프레임을 송신합니다(초기화 25초 동안 포트 큐에 수 MB 원시 PCM이 적체되는 현상 원천 차단).
   - 고정 크기 버퍼 풀(`N = 4`)을 Worklet ↔ Worker 간 핑퐁 반환(Transferable recycle)하여 매 32ms 렌더 스레드 GC 할당을 제거하고, 풀 고갈 시 드롭 카운트 및 `seq` 번호로 프레임 유실을 즉시 감지해 상태를 리셋합니다.

---

## 4. 단계별 신호처리 및 AI 알고리즘 명세

### 4.1 Stage 1 — 캡처 & 16kHz 리샘플링 (`voice-capture.worklet.js`)
- **입력**: 브라우저 `AudioContext.sampleRate` (보통 `48000Hz` 또는 `44100Hz`), `128 samples/quantum`.
  - `input[1]`(참조 신호)는 현행 모노 다운믹스(`0.5*(L+R)`)이며, 스테레오 비상관 마스커 환경의 ERLE 상한 개선을 위해 2-ref 스테레오 참조 전달(`[mic512, refL512, refR512]`)을 개정 대상으로 정의합니다.
- **안티앨리어싱 LPF**:
  - **[현행 구현]**: 8차 Butterworth IIR 로우패스(`fc = 7000Hz`, 4단 캐스케이드 biquad, `Q = 0.5098 / 0.6013 / 0.9000 / 2.5629`). 단, 쌍선형 48kHz에서 `8kHz` 감쇠가 `-11.29 dB`에 그쳐 `8–9kHz` 대역이 `7–8kHz`로 폴딩(앨리어싱)되어 LTI 에코 모델을 약화시키는 한계가 있습니다.
  - **[개정 목표]**: **폴리페이즈 FIR 안티앨리어싱 리샘플러**(통과대역 `≤ 7kHz`, `8kHz` 저지대역 `≥ 60 dB`, 약 170탭 또는 `160/441` 유리비 리샘플러)로 교체하여 앨리어싱을 차단합니다.
- **프레임 패키징 & 체류 시간**:
  - 16kHz 기준 `512 samples` (`32.0 ms`) 단위 패킷 + 단조 증가 `seq` 번호를 핑퐁 버퍼 풀로 전송하고, Worklet 내부 누적 버퍼는 전송 즉시 0으로 덮어씁니다. (Worker 내 GCC-PHAT용 링 버퍼를 포함한 전체 RAM 체류 상한은 `≤ 1024ms`이며 `STOP`/`ABORT` 시 즉시 zero-fill합니다.)

---

### 4.2 Stage 2 — 자기 출력(마스커·피아노) 간섭 제거 (Worker)

#### 4.2.1 1차 캡처 제약: 브라우저 비선형 DSP 비활성화 & HFP 가드 (`[설계 개정 P0]`)
> **설계 개정 사유**: 현행 구현(`AdaptiveVoiceSensor.ts`)의 `echoCancellation: true`는 브라우저의 비선형 잔류에코억제(RES)·iOS VPIO 결합 AGC를 앞단에 직렬 배치해 후단 선형 LTI 모델($\text{mic} = h * \text{ref} + s$)과 `excessDb` 절대 레벨 일관성을 훼손합니다. 또한 마이크 내장 BT 스피커가 입력으로 잡히면 출력이 A2DP에서 HFP 모노(8/16kHz)로 강등되어 마스킹 고역이 소실됩니다.

```ts
navigator.mediaDevices.getUserMedia({
  audio: {
    echoCancellation: false,  // 후단 선형 NLMS/MDF 모델 보존 (필수)
    noiseSuppression: false,  // 벽 투과 저-SNR 말소리 삭제 방지
    autoGainControl: false,   // dB 기반 초과 에너지·커플링 일관성 유지
    channelCount: 1,
    deviceId: preferredBuiltInMicId ? { exact: preferredBuiltInMicId } : undefined,
  },
  video: false,
});
```
- **런타임 설정 검증 (`track.getSettings()`)**:
  - OS/WebKit이 `echoCancellation` 또는 `autoGainControl`을 강제 ON으로 돌려줄 경우 선형 NLMS를 비활성화하고 **`ai-degraded` 모드**(VAD 전용 + 부스트 상한 `+2.0 dB`)로 안전 동작합니다.
  - Bluetooth HFP 강등(`sampleRate ≤ 16000` 또는 BT 입력 장치 라우팅) 감지 시 내장 마이크로 재바인딩을 시도하고, 불가하면 마스킹 음질 보호를 위해 감응을 `off`로 유지합니다.

#### 4.2.2 2차 방어 A: 선형 Zero-Pad GCC-PHAT 지연 추정 (`0–500 ms`) & 클록 드리프트 추적
유선/내장 스피커(`10–40ms`)와 고지연 블루투스 스피커(`100–420ms`)의 음향 경로 지연을 자동 추적합니다.
- **선형 Zero-Pad GCC-PHAT (`[현행 8192-pt 반영 + 500ms 확장 개정]`)**:
  - **[현행 구현 (`echoSuppressor.ts`)]**: `REF_RING = 8192` (`512 ms`), `MAX_DELAY = 4800` (`300 ms`), **`GCC_N = 8192`**, `GCC_REF_LEN = FRAME(512) + MAX_DELAY(4800) = 5312`로 `mic[512]`와 `ref[5312]`를 `8192-pt` zero-pad 선형 상호상관(랩어라운드 0, 대역 제한 `200Hz–4kHz`, `PMR ≥ 7.0`)으로 계산하고, 캘리브레이션 지연 힌트(`setDelayHint`)를 수용합니다. *(구 문서의 `2048-pt` 오기 정정)*
  - **[개정 목표 (`0–500 ms` 통일)]**: `ROOM_CALIBRATION_AI_DESIGN.md` A0 테스트(`420ms` BT)와 호환되도록 탐색 범위를 `τ ∈ [0 ms, 500 ms]` (`MAX_DELAY = 8000`, `REF_RING = 16384`, `GCC_N = 16384`, `GCC_REF_LEN = 8512`)로 확장하고, 교차스펙트럼 지수평균(1–2s) + PHAT-$\beta$ (`0.7–0.8`) + 1·2위 피크비 판정을 적용합니다.
  - $$R_{\text{PHAT}-\beta}(\tau) = \mathcal{F}^{-1}\!\left(\frac{\bar{S}_{mr}(f)}{|\bar{S}_{mr}(f)|^{\beta} + \epsilon}\right), \quad f \in [200\text{ Hz},\; 4000\text{ Hz}]$$
- **비동기 클록 드리프트 및 경로 변경 대응 (`[설계 개정 P1]`)**:
  - BT DAC/USB ADC의 `20–100ppm` 클럭 오차에 대응하기 위해 `ref` 경로에 **Farrow 분수지연 ASRC + 위상 기울기 칼만 추적**을 도입하고, A2DP 버퍼 계단 점프 감지 시 즉시 재추정합니다.
  - `masterVolume` 변경, `recalibrate()`, `ondevicechange`뿐만 아니라 **Room Calibration EQ / `SpaceMasker` 오프셋 / `PianoGenerator` 리버브 / `PreferenceTuner` 변경 이벤트** 수신 시에도 즉시 지연·가중치 재수렴(`settle`)을 트리거합니다.

#### 4.2.3 2차 방어 B: 2-필터 서브밴드 MDF/NLMS (코히런스 DTD) + 잔여 억제
지연 보정된 참조 프레임 $r[n] = \text{ref}[n - \hat{\tau}]$와 마이크 프레임 $m[n]$에 대해 256-pt STFT(Hann window, 50% overlap = 128 samples = 8ms hop, 129 bins, bin 폭 `62.5Hz`)를 수행합니다.

1. **서브밴드 다중 프레임 복소 NLMS / 2-필터 MDF (`[내부 모순 정정 + P0 개정]`)**:
   - **[현행 구현]**: 각 주파수 빈 $k$에 대해 최근 **$L = 4$개 프레임(32ms 잔향 꼬리)**의 복소 가중치 $\mathbf{w}_k$를 유지합니다. *(구 문서의 "2-탭" 오기 정정)*
     $$\hat{S}_k(t) = \mathbf{w}_k^H(t)\,\mathbf{R}_k(t), \quad E_k(t) = M_k(t) - \hat{S}_k(t)$$
   - **[개정 목표 — DTD 교착 원천 차단 & RT60 연동]**:
     - 단일 필터에서 `p_speech`로 $\mu_k=0$ 동결 시 에코 경로 변화 후 영구 교착(DTD Deadlock)이 발생합니다. 이를 해결하기 위해 **전경/배경 2-필터 구조(MDF식)**를 도입해 배경 필터는 상시 적응시키고, 잔여 에너지가 배경 쪽이 유의하게 낮을 때만 전경으로 복사합니다.
     - Double-Talk 판정(DTD)은 `p_speech` 단독 의존 대신 **빈별 `mic–ref` 크기제곱 코히런스 $\gamma^2_{mr,k}(t)$** 기반으로 전환하며, $\gamma^2_{mr,k} > 0.5$인 에코 우세 빈은 음성 증거에서 제외합니다.
     - 잔향이 긴 방(`RT60 ≥ 0.5s`)에서 32ms 꼬리(잔여 잔향 ~27%, ERLE 상한 ~9 dB)의 한계를 완화하기 위해 캘리브레이션 `roomRt60Sec` 연동 꼬리 길이($L \approx \text{clamp}(\lceil 0.5\,RT_{60}/\text{hop}\rceil, 4, 24)$) 또는 75% 겹침 PBFDAF/MDF 및 2-ref 스테레오 확장을 적용합니다.
2. **잔여 스펙트럼 차감 (Residual Self-Leak Suppression)**:
   - NLMS 이후 남은 비선형 잔향/후기잔향 성분을 위해 빈별 잔여 커플링 비율 $\hat{c}_k(t) = \text{EMA}\big(|E_k(t)|^2 / (|R_k(t)|^2 + \epsilon)\big)$ (비대화 구간 갱신)으로 산출한 누설 파워 $\hat{P}_{\text{leak}, k}(t) = \hat{c}_k(t)\,|R_k(t)|^2$ 기반 소프트 위너 게인을 적용합니다:
     $$G_k(t) = \max\!\left(\beta,\; 1 - \alpha \cdot \frac{\hat{P}_{\text{leak}, k}(t)}{|E_k(t)|^2 + \epsilon}\right), \quad \alpha = 1.2,\; \beta = 0.08$$
   - 최소 바닥 게인 $\beta = 0.08$ (`-22dB`)을 유지하여 뮤지컬 노이즈로 인한 Silero VAD 오탐을 방지합니다.
3. **ISTFT 재합성 및 초과 에너지 산출**:
   - $Y_k(t) = G_k(t)\,E_k(t)$를 ISTFT(Overlap-Add)하여 16kHz 잔차 파형 `cleanFrame[512]` 복원 → Stage 3 입력.
   - 동시에 **말소리 확장 대역(`250Hz–3500Hz`)**에서 `micDb`, `refDb`, `selfLeakDb`, `floorDb`, `excessDb`, 및 선형 ERLE(dB)를 산출합니다.

---

### 4.3 Stage 3 — 2단 로컬 음성 감지 AI 및 `VoiceDetector` 인터페이스 (Worker)

#### 4.3.1 교체 가능한 추상 인터페이스 (Phase 1 → Phase 2 무중단 교체)
```ts
export interface VoiceFrameInput {
  /** 16kHz mono, length 512 (32ms), 자기 출력 억제 완료된 잔차 파형 */
  cleanPcm: Float32Array;
  /** 대역 에너지 통계 (250Hz–3500Hz) */
  excessDb: number;
  /** 250Hz–1.8kHz 저중역 대비 1.8kHz–3.5kHz 고역 에너지 비율 (벽 투과 힌트) */
  lowMidRatio: number;
}

export interface VoiceFramePrediction {
  /** 말소리 확률 [0, 1] */
  speechProb: number;
  /** 추론 수행 여부 (Gate 0 스킵 시 false) */
  inferred: boolean;
  /** 디버그/벤치마크용 추론 소요 시간 (ms) */
  inferMs: number;
}

export interface VoiceDetector {
  readonly id: "silero-vad-v5" | "custom-tinyml";
  init(assets: { modelUrl: string; wasmBaseUrl?: string }): Promise<void>;
  reset(): void;
  /** Gate-0 스킵 프레임에서도 컨텍스트와 AGC 플로어를 연속 유지 */
  skip?(input: VoiceFrameInput): void;
  detect(input: VoiceFrameInput): Promise<VoiceFramePrediction>;
  dispose(): Promise<void>;
}
```

#### 4.3.2 Gate 0: 저전력 초과 에너지 게이트 & 프리롤 (`[설계 개정 P1]`)
- **활성(Active) 조건**: `excessDb >= -1.5 dB` OR 현재 hangover 진행 중 OR 직전 `p_speech >= 0.25`. 매 `32ms` 프레임마다 `VoiceDetector.detect()` 실행.
- **절전(Idle) 조건 & LSTM 연속성 보장**:
  - 비연속 1/4 프레임 서브샘플 추론은 Silero v5 LSTM 은닉상태를 왜곡하므로 **Idle 구간에서는 추론을 생략하고 `160ms`(5프레임) RAM 링버퍼 + `skip()` AGC/컨텍스트만 유지**합니다.
  - 에너지 상승으로 기상(Wake)하는 순간 `state = 0`으로 리셋한 뒤 직전 5프레임 프리롤을 연속 주입해 LSTM을 즉시 워밍업합니다(또는 실측 CPU가 `< 3%` 이내인 기기에서는 상시 32ms 추론을 선택).

#### 4.3.3 Phase 1 구현: `SileroVadDetector` (Silero VAD v5 + ONNX Runtime Web)
- **런타임 설정 (`onnxruntime-web/wasm`)**:
  - `ort.env.wasm.numThreads = 1` (단일 스레드 — `SharedArrayBuffer` 및 `COOP/COEP` 헤더 불필요).
  - `ort.env.wasm.simd = true` (iOS Safari 16.4+, Android Chrome, Desktop 전 환경 SIMD 가속).
  - `ort.env.wasm.wasmPaths = "/ml/ort/1.31.1/"` (버전화 자체 정적 호스팅, 외부 CDN 금지).
- **입출력 텐서 규격 (Silero VAD v5 @ 16kHz — `[현행 구현 일치]`)**:
  - `input`: **`float32[1, 576]` 필수** (직전 64샘플 컨텍스트 prepend + 512샘플 `cleanPcm` — Silero v5 공식 스트리밍 규격).
  - `state`: `float32[2, 1, 128]` (프레임 간 은닉 상태 유지, `recalibrate()` 및 Gate-0 Wake 시 0 초기화).
  - `sr`: `int64[1]` = `[16000n]`
  - 출력: `output: float32[1, 1]` (`rawProb ∈ [0, 1]`), `stateN: float32[2, 1, 128]`
- **벽 투과(Muffled) 말소리 보정 전처리**:
  - `VoiceDetector` 입력 직전에 **소프트 AGC 정규화(목표 RMS `-20 dBFS`, 최대 게인 `+18 dB`, 절대 하한 `-75 dBFS`, 노이즈 플로어 `+6..+12 dB` 페이드인 게이트)**를 `cleanPcm` 복사본에만 적용합니다.
  - 단발성 충격음(문 닫힘, 박수, 기침)을 걸러내기 위해 Stage 4에서 **최소 연속 음성 지속 시간(`MIN_SPEECH_ONSET_MS = 160ms`, 5프레임)** 조건을 적용합니다.

#### 4.3.4 Phase 2 교체 로드맵: `CustomTinyMlDetector` (향후 확장)
- `VoiceDetector` 인터페이스 뒤에 그대로 교체 투입.
- 학습 데이터 구성: 한국어 상담 대화 + 공용 한국어 음성 + 벽 투과 LPF(`1.2–2.4kHz` 랜덤 컷오프) + 룸 IR + CloudMask 4공간 마스커/피아노 잔차 + 병원 비음성 소음(치과 드릴, 문, 발소리, 에어컨, 기침).
- 아키텍처: 32-bin Log-Mel(`200Hz–3.8kHz`) → 2층 Depthwise-Separable 1D Conv → Tiny GRU(32 units) → Sigmoid (`INT8` 양자화 시 `~80–150KB`, 순수 TS/WASM 커널로 ONNX 의존성 제거 가능).

---

### 4.4 Stage 4 — 적응형 부스트 제어 법칙 (`SpeechBoostController`) (`[설계 개정 P0]`)

기존 `CloudMaskEngine` 계약(`0..+6dB`, Attack `1.5s`, Release `6.0s`, 피아노 `0.5×` follow)을 유지하면서, **폐루프 자기 증폭 및 Hangover 바닥 위반을 수학적으로 차단**합니다.

#### 4.4.1 히스테리시스 & Hangover 상태 머신
- **진입 임계치 (`TH_ON`)**: `0.42` (단 `mic–ref` 에코 코히런스 게이트 통과 및 `excessDb ≥ 2dB` 조건 동시 만족)
- **유지 임계치 (`TH_OFF`)**: `0.26`
- **최소 시작 지속 (`MIN_ONSET_FRAMES`)**: `5 frames` (`160 ms`)
- **Hangover (`HANGOVER_MS`)**: `1500 ms`

#### 4.4.2 목표 부스트(`targetDb`) 산출식 & 폐루프 안정성 제약
1. **음성 신뢰 가중치 $w_s \in [0, 1]$**:
   - `IDLE`: $w_s = 0$ (`targetDb = 0 dB`).
   - `SPEAKING`:
     $$w_s = \text{clamp}\!\left(\frac{\bar{p}_s - 0.20}{0.55},\; 0.35,\; 1.0\right)$$
   - `HANGOVER`: **하한을 `0`으로 해제**해 단일 오트리거가 KPI(`≤ 0.2 dB`)를 위반하지 않도록 감쇄 허용:
     $$w_s = \text{clamp}\!\left(\frac{\bar{p}_s - 0.20}{0.55},\; 0.0,\; 1.0\right)$$
2. **에너지 기반 요구 부스트 $b_{\text{raw}}$ & 폐루프 이득 제약**:
   - `MIN_SPEECH_BOOST_DB = 1.5 dB` 하한은 검증된 **`SPEAKING` 상태에만** 적용합니다(`HANGOVER`에서는 비적용).
     $$b_{\text{raw}} = \begin{cases} \max\!\big(1.5,\; (\text{excessDb} - 2.0) \times 0.65\big) & \text{if } \text{SPEAKING} \\ \max\!\big(0.0,\; (\text{excessDb} - 2.0) \times 0.65\big) & \text{if } \text{HANGOVER} \end{cases}$$
     $$\text{targetDb} = \text{clamp}\!\big(w_s \cdot b_{\text{raw}},\; 0,\; \text{boostCap}\big)$$
   - **폐루프 안정성 불변식**: 코히런스 기반 에코 제외 + 2-필터 배경 적응으로 실효 루프 이득 $\partial\,\text{targetDb}/\partial\,\text{boostDb} \le 0.3$을 유지하며, 고착 감시(`boostDb ≥ 5.0 dB`가 `N`분 지속 & 비에코 음성 증거 부재 시 강제 감쇠 리셋)를 내장합니다.
3. **PRD 엔벨로프**:
   - 상승: $\tau_{\text{attack}} = 1.5\text{ s}$, 하강: $\tau_{\text{release}} = 6.0\text{ s}$
   - `speechPresence = clamp(w_s * clamp((excessDb + 3) / 15, 0, 1), 0, 1)`
   - 100ms(10Hz) 주기로 메인 스레드 `onBoostUpdate(smoothedBoostDb, speechPresence)` 및 단조 증가 `seq`를 송신합니다.

---

## 5. 모듈 구조, 타입 및 Worker 프로토콜

### 5.1 파일 배치 계획
```text
frontend/
├── public/
│   ├── ml/
│   │   ├── silero/
│   │   │   └── v5-<sha8>.onnx              # ~2.2 MB (버전화 자체 호스팅, SW 온디맨드 캐시)
│   │   └── ort/
│   │       └── 1.31.1/                     # 버전화 디렉터리 (ABI 불일치 영구 폴백 방지)
│   │           ├── ort-wasm-simd-threaded.wasm # ~14.8 MB (numThreads=1 단일 스레드)
│   │           └── ort-wasm-simd-threaded.mjs
│   └── worklets/
│       └── voice-capture.worklet.js        # AudioWorkletProcessor (무의존 ES module)
└── src/
    └── audio/
        ├── CloudMaskEngine.ts              # LocalFftSensor → AdaptiveVoiceSensor 교체 + reference 노드 전달
        ├── LocalFftSensor.ts               # 유선 전용 폴백(+2dB 캡)으로 보존
        └── voice/
            ├── types.ts                    # VoiceDetector, SensorEngineMode, Worker 프로토콜 타입
            ├── AdaptiveVoiceSensor.ts      # 호환 파사드 + 500ms TELEMETRY 워치독 + setDelayHint()
            ├── voice-ai.worker.ts          # Worker 엔트리포인트 (Stage 2 + 3 + 4 조율)
            ├── echoSuppressor.ts           # 선형 GCC-PHAT(8192/16384-pt) + 2-필터 MDF/NLMS + Spectral Sub
            ├── sileroVadDetector.ts        # VoiceDetector 구현체 (Silero VAD v5 [1,576])
            └── boostController.ts          # 히스테리시스 + Hangover + 1.5s/6.0s 엔벨로프
```

### 5.2 `AdaptiveVoiceSensor` 파사드 인터페이스 (`[현행 setDelayHint 반영 + 개정]`)
```ts
export type SensorEngineMode = "off" | "ai" | "ai-degraded" | "fft-fallback";

export interface AdaptiveVoiceSensorOptions {
  /** CloudMaskEngine.ceilingTrim — post-EQ·post-masterGain·post-limiter 최종 출력 탭 */
  referenceNode?: AudioNode | null;
  /** 폴백(LocalFftSensor)용 기존 referenceAnalyser */
  referenceAnalyser?: AnalyserNode | null;
  /** AI 엔진 로드/폴백/강등 상태 콜백 (숨김 패널 & 관리자 원격 상태 표시용) */
  onEngineModeChange?: (mode: SensorEngineMode, reason?: string) => void;
}
```
- `start()`, `stop()`, `recalibrate()`, `setReferenceAnalyser()`, `setDelayHint(ms: number | null)`(`[현행 구현 반영]`), `notifyVolumeChange()`, `notifyRoomProfileChange(rt60Sec?: number)`(`[개정]`) 메서드를 제공합니다.
- **메인 스레드 500ms `TELEMETRY` 워치독 (`[설계 개정 P0]`)**: Worker가 행(hang)되거나 iOS 메모리 압박으로 강제 종료되어 `TELEMETRY.seq`가 `500ms` 이상 수신되지 않으면, 메인 스레드가 즉시 `setTargetAtTime(0, now, 2.0)`으로 부스트를 `0 dB`로 내려 `+6 dB` 고착을 원천 차단한 뒤 지수 백오프 재시작 또는 안전 폴백을 수행합니다.
- **원격 상태 가시화 (`[설계 개정 P1]`)**: `HEARTBEAT` 페이로드에 비오디오 열거형 메타데이터 `{ sensor_mode, fallback_reason }`를 가산 추가하여 원격 `/app`이 `ai` / `ai-degraded` / `fft-fallback` / `off` 상태를 정확히 관측하고 서버 `plan_features`와 정합합니다.

### 5.3 Worker 메시지 프로토콜
```ts
// Main -> Worker
export type MainToWorkerMessage =
  | {
      type: "INIT";
      port: MessagePort;
      modelUrl: string;
      wasmBaseUrl: string;
      sampleRate: number;
      delayHintMs?: number;
      rt60Sec?: number;
    }
  | { type: "DELAY_HINT"; delayMs: number | null }
  | { type: "VOLUME_CHANGE" }
  | { type: "ROOM_PROFILE_CHANGED"; rt60Sec?: number }
  | { type: "RECALIBRATE" }
  | { type: "STOP" };

// Worker -> Main
export type WorkerToMainMessage =
  | { type: "READY"; detectorId: string; initMs: number }
  | {
      type: "TELEMETRY";
      seq: number;
      boostDb: number;
      speechPresence: number;
      speechProb: number;
      excessDb: number;
      delayMs: number;
      erleDb: number;
      calibrating: boolean;
    }
  | { type: "ERROR"; code: "WASM_INIT" | "MODEL_FETCH" | "INFER_FAIL"; message: string };
```
- Worker가 `READY`를 보낸 직후 메인 스레드가 Worklet에 `ARM`을 송신해 프레임 전송을 개시합니다(초기화 중 MessagePort 백프레셔 적체 방지).

---

## 6. 온디맨드 로딩, PWA 오프라인 캐싱 및 자동 폴백

### 6.1 0바이트 기본 부담 & 온디맨드 로딩
- `fft_enabled = false`(기본값)인 모든 사용자(랜딩 `/`, Solo 플랜, 감응 OFF 키오스크)는 `/ml/*`, `/worklets/*`, `onnxruntime-web` 청크를 **단 1바이트도 다운로드하지 않습니다**.
- `AdaptiveVoiceSensor.start()`가 호출되는 시점에만 `import("onnxruntime-web/wasm")` 및 Worker 생성, 모델 로딩을 수행합니다.

### 6.2 Service Worker (`frontend/public/sw.js`) 오프라인 캐싱 규칙 (`[설계 개정 P0]`)
> **설계 개정 사유**: 현행 `sw.js`의 고정 캐시명 `cloudmask-ml-v1` + 무버전 `/ml/ort/` `cacheFirst`는 차기 배포에서 `onnxruntime-web` JS 청크 버전이 오를 때 구 WASM과의 Emscripten ABI 불일치(`WASM_INIT`)로 **기설치 키오스크 전체를 영구 폴백**시키는 치명적 위험이 있습니다.

- **버전화 경로 & 매니페스트 해시 캐시명**:
  - 자산 경로를 `/ml/ort/<ortVersion>/`, `/ml/silero/v5-<sha8>.onnx`로 버전화하고, 캐시명을 `cloudmask-ml-<manifestHash>`로 동적 생성합니다.
  - `activate` 이벤트에서 이전 버전 `cloudmask-ml-*` 캐시를 자동 정리합니다.
  - ORT JS 글루 청크·Worker 번들·WASM·ONNX 모델을 동일한 버전 캐시에 묶어 부분 캐시 불일치를 차단하며, 응답 `size`/무결성(SHA-256) 검증 통과 시에만 `cache.put()` 합니다.
- **다운로드/초기화 타임아웃 분리 & 영속성**:
  - 최초 17MB 다운로드(저속 회선 5.44Mbps 미만 환경 고려, 진행률 표시·재개 가능)와 WASM 세션 초기화 타임아웃(`8000ms`)을 분리해 반복 다운로드 실패 루프를 제거합니다.
  - 설치형 PWA에서 `navigator.storage.persist()`를 요청해 iOS Safari 7일 저장소 축출을 방지합니다.

### 6.3 자동 폴백 매트릭스 (`[설계 개정 P0]`)
아래 조건 발생 시 **오디오 재생 중단 없이** 즉시 부스트를 `0 dB`로 안전 램핑한 뒤 출력 경로에 따라 폴백 또는 `off`로 전환합니다.

| 실패 시나리오 | 감지 조건 | 안전 폴백 동작 |
| :--- | :--- | :--- |
| 구형 브라우저/WebView | `AudioWorklet` / `Worker` / `WebAssembly` 미지원 | 유선: `LocalFftSensor`(+2 dB 캡) / BT(`outputLatency > 60ms`): **`off`** |
| 오프라인 최초 활성화 | 캐시 미존재 상태에서 `/ml/*` fetch 실패 | 유선: `LocalFftSensor`(+2 dB 캡) / BT: **`off`** (온라인 복귀 후 재시도) |
| WASM / ONNX 초기화 실패 | `addModule()` `8s`, init `8s` 타임아웃, `WASM_INIT` / `MODEL_FETCH` | Worker 종료 → 부스트 `0 dB` → 유선: `LocalFftSensor`(+2 dB 캡) / BT: **`off`** |
| 런타임 행/오류/과부하 | **메인 스레드 `500ms` TELEMETRY `seq` 두절**, `worker.onerror`, 연속 10회 예외, 3초 이상 `> 28ms` | 즉시 `setTargetAtTime(0, t, 2s)` + Worker 종료 → 지수 백오프 재시도 후 유선 폴백(+2 dB 캡) / BT **`off`** |
| OS 강제 AEC/AGC | `track.getSettings()`에서 `echoCancellation` 또는 `autoGainControl` 강제 `true` | `ai-degraded` 모드 (NLMS 우회, VAD 전용, 부스트 상한 `+2.0 dB`) |
| BT HFP 강등 | 입력이 BT HFP(`sampleRate ≤ 16kHz`)로 라우팅 | 내장 마이크 재바인딩 시도 → 불가 시 마스킹 보호 위해 **`off`** |
| 마이크 권한 거부 | `getUserMedia` `NotAllowedError` | 폴백 없이 `off` 상태 유지 |

> **왜 BT 환경에서 `LocalFftSensor` 폴백을 금지하는가?** `LocalFftSensor`는 지연 보정이 없어 `SpaceMasker` Layer 2 `3Hz` 변조 × BT `180ms` 지연(`0.54`주기 = `194°` 역위상)에서 마스커 피크마다 양의 초과 에너지를 산출해 자기 증폭을 재도입하기 때문입니다.

---

## 7. 프라이버시 보증 및 UI/i18n 카피 분리

### 7.1 Zero-Recording 구조적 검증 체크리스트 (`[정직한 RAM 체류 명세로 정정]`)
- [ ] `fft_enabled = false`일 때 `getUserMedia` 미호출 (브라우저 녹음 표시등 0%).
- [ ] Worklet은 `DISARMED`로 시작해 `READY` 후 `ARM` 시에만 핑퐁 버퍼 풀(`N=4`)로 송신하며, 내부 버퍼는 32ms 패킷 전송 즉시 0으로 덮어쓰기.
- [ ] Worker 내 GCC-PHAT 및 Gate-0 프리롤용 RAM 링 버퍼 총 체류 시간은 **`≤ 1024ms`**로 상한 고정되며, `STOP`/`ABORT`/오류 시 즉시 `.fill(0)`으로 소거. *(구 문서의 수학적 불가능 주장 `< 64ms` 정정)*
- [ ] `voice-ai.worker.ts` 내부에서 `fetch`(최초 로컬 `/ml/*` 로드 제외), `WebSocket`, `IndexedDB`, `localStorage`, `MediaRecorder` 일절 미호출.
- [ ] `HEARTBEAT` 페이로드는 오디오/확률/dB 수치를 일절 보내지 않으며 `{ is_playing, audio_state, fft_active, sensor_mode, fallback_reason }` 상태 메타데이터만 전송.

### 7.2 환자 안심 우선 카피 분리 (`ko.json` / `en.json`) (`[설계 개정 P1]`)
감응 모드 ON 시 iOS 주황 점·Android 마이크 아이콘이 상시 노출되므로, "마이크"를 숨겨 은폐 오해를 사는 대신 **투명하면서도 비공포적인 문구**를 사용하고 실시간 dB 부채널 노출을 차단합니다.

| 노출 위치 | 한국어 카피 (`ko.json`) | 영문 카피 (`en.json`) | 의도 |
| :--- | :--- | :--- | :--- |
| **키오스크 안심 배지 (`/kiosk`, 감응 ON)** | `마이크로 주변 소리 크기만 기기 내 실시간 측정 · 녹음·변환·전송 없음 (기기 마이크 표시등이 켜질 수 있음)` | `Real-time room level sensing via mic · No recording, transcription, or upload (device mic indicator may appear)` | OS 마이크 표시등과 100% 정합, 은폐 오해 차단 + QR 상세 처리방침 연결 |
| **키오스크 메인 상태바 (`/kiosk`)** | 정성 상태 아이콘만 표시(지연·양자화 적용, 실시간 `+X.XdB` 수치 비노출) | Qualitative active indicator only (no live dB readout) | 상담실 고성/울음 강도 부채널 누출 차단 |
| **키오스크 숨김 제어 패널 (PIN 인증)** | `로컬 AI 음성 감응 (동작 중 / 경량 / 폴백)` + 실시간 `+X.XdB` | `Local AI Speech Sensor (Active / Degraded / Fallback)` + live dB | 현장 직원/원장님 점검 전용 |
| **관리자 원격 리모컨 (`/app`)** | `로컬 AI 감응` · 상태(`ai`/`ai-degraded`/`fft-fallback`/`off`) 표시 | `Local AI Response` · live `sensor_mode` badge | Clinic 유료 가치 및 조용한 강등 즉시 가시화 |

---

## 8. 합성 음향 벤치마크 및 검증 계획 (`[폐루프 개정]`)

### 8.1 벤치마크 시나리오 매트릭스 (`frontend/tests/voice_ai_benchmark/`)
개루프(사전 렌더) 주입은 부스트가 마스커로 되돌아가는 양성 피드백을 관측할 수 없으므로 **폐루프 시뮬레이터(`boost → SpaceMasker/Piano → 실측 RIR → SBC/AAC 코덱 → mic`)**로 검증합니다.

| # | 테스트 시나리오 | 합성 입력 구성 | 합격 기준 |
| :---: | :--- | :--- | :--- |
| **T1** | **폐루프 자기 출력 무폭주 (유선)** | 폐루프 `ref` = SpaceMasker 4모드 + 피아노, `mic` = `ref` 지연 `20ms` + 실측 RIR(`RT60 0.5s`) + 배경소음 | 60초간 최대 `boostDb ≤ 0.2 dB`, ERLE 리포트 |
| **T2** | **폐루프 자기 출력 무폭주 (블루투스·드리프트)** | 폐루프 `ref`, 지연 `180ms`/`420ms` + **±100ppm 클럭 드리프트** + **20ms 지연 계단 점프** + SBC/AAC 코덱 | 지연 오차 `≤ 5ms`, 60초간 최대 `boostDb ≤ 0.3 dB`, 8시간 soak 안정 |
| **T3** | **문 너머 투과 상담 대화 (홀드아웃 코퍼스)** | 튜닝과 분리된 홀드아웃 한국어 음성 + `1.8kHz 24dB/oct LPF` + RIR + 자기 출력 (SMR `−15 ~ +6 dB` 스윕) | SMR `0 ~ +6 dB` TPR **`≥ 90%`**, onset 지연 리포트 |
| **T4** | **대기실 근거리 대화** | 홀드아웃 전대역 음성 + 자기 출력 혼합 (SNR `+3 ~ +15 dB`) | 음성 구간 TPR **`≥ 95%`**, `boostDb ≥ +3.5 dB` 도달 |
| **T5** | **비음성 소음 거부 (충격/연속 기침/기계)** | 문 닫힘(80ms), 의자 끌림, 에어컨, 치과 드릴(`2.5–4kHz`), **연속 기침(`200–350ms`, `MIN_ONSET` 초과)** + 자기 출력 | 프레임 FPR **`< 5%`**, 최대 오탐 `boostDb < 0.5 dB` |
| **T6** | **볼륨·EQ·리버브 급변 안정성** | 재생 중 `masterVolume` `50% → 85%`, Calibration EQ/PreferenceTuner 전환 (무대화) | 스파이크 `≤ 0.5 dB`, 3초 내 `0 dB` 복귀, DTD 교착 0건 |
| **T7** | **오프라인/워치독/폴백 회귀 E2E** | `/ml/*` 404 차단, Worker 강제 행(`500ms` 워치독), BT 환경 폴백 `off` 전환 확인 | 부스트 0 복귀, 콘솔 에러 없음, 오디오 무중단 |

---

## 9. 구현 단계(Phase) 계획

1. **Step 1 — 코어 DSP 안정화 (P0)**: `getUserMedia` raw 제약 + `getSettings()`/`HFP` 가드, 2-필터 MDF + 코히런스 DTD, `SpeechBoostController` Hangover 하한 제거 + 폐루프 제약, `0–500ms` GCC 확장.
2. **Step 2 — 워치독 · 버퍼 풀 · SW 캐시 버저닝 (P0)**: 메인 스레드 `500ms` `TELEMETRY` 워치독, BT 폴백 `off` 차단, Worklet `DISARMED→ARM` + 핑퐁 버퍼 풀, `sw.js` 버전화 경로 + `cloudmask-ml-<manifestHash>`.
3. **Step 3 — 클록 드리프트 · 프리롤 · FIR (P1)**: Farrow ASRC 드리프트 추적, Gate-0 `160ms` 프리롤, 폴리페이즈 FIR 안티앨리어싱, `HEARTBEAT` `sensor_mode` 추가.
4. **Step 4 — 폐루프 벤치마크(T1–T7) & 프라이버시 UI 반영**: 홀드아웃 코퍼스 폐루프 검증 및 투명 마이크 카피·dB 부채널 제거 적용.
