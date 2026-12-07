# CloudMask 브라우저 로컬 음성 감지 AI 설계서 (Local Voice Detection AI)

> **한 줄 정의**: 기본 마이크 권한 0%·음성 미저장 원칙을 100% 유지하면서, Opt-in 활성화 시 브라우저 내부(`AudioWorklet + Web Worker + ONNX WASM SIMD`)에서 CloudMask 자체 마스커·피아노 출력을 제거하고 **문 너머 투과 말소리와 대기실 대화만 정밀 감지**해 적응형 마스킹(`0..+6dB`)을 제어하는 완전 오프라인 로컬 AI 엔진 설계서입니다.

---

## 1. 확정된 핵심 의사결정 요약 (`/grill-me` 합의안)

| 영역 | 확정된 의사결정 | 설계 근거 |
| :--- | :--- | :--- |
| **감지 범위** | **말소리 전용 적응형 마스킹 (VAD + 강도 추정)** | 기존 `LocalFftSensor`를 대체/업그레이드. 문 닫힘·에어컨·치과 기구 등 비음성 소음 오탐을 제거하고 실제 말소리에만 부드럽게 반응 |
| **타깃 음향 시나리오** | **혼합 대응 (문/벽 너머 투과 대화 + 대기실 근거리 대화)** | `200Hz–2.2kHz` 저중역 먹먹한 투과 음성과 근거리 대화를 모두 포착하면서 비음성 소음은 차단 |
| **AI 모델·런타임 전략** | **2단계 확장형 (`VoiceDetector` 플러그인 인터페이스)** | 1차: **Silero VAD v5**(`onnxruntime-web`, 단일 스레드 WASM SIMD) + CloudMask 전용 전/후처리로 빠른 검증<br>2차: CloudMask 데이터로 학습한 초경량 TinyML(50–200KB)로 무중단 교체 가능 |
| **자기 출력 간섭 제거** | **2중 방어 (브라우저 AEC + Worker 내 지연 추정·서브밴드 억제)** | `SpaceMasker` Layer 2의 음절 변조 노이즈(`3–7.5Hz`) 및 블루투스 스피커(`100–250ms` 지연) 환경에서도 자기 증폭 폭주 원천 방지 |
| **로딩·PWA·호환성** | **온디맨드 지연 로딩 + 단일 스레드 WASM SIMD + 자동 폴백** | 기본 OFF 사용자(랜딩/Solo)에게 0바이트 부담, `COOP/COEP` 불필요(토스페이먼츠/iPad Safari 호환), 실패 시 기존 `LocalFftSensor` 자동 폴백 |
| **제어 법칙 & API 호환** | **기존 단일 `fft_enabled` 토글 및 백엔드 스키마 100% 호환** | DB·REST·WS 변경 없이 `onBoostUpdate(boostDb, speechPresence)` 계약 유지 (`1.5s` Attack / `6.0s` Release / `+6dB` Max, `1.5s` hangover) |
| **프라이버시 UX 카피** | **환자 안심 우선 카피 분리** | 대기실 `/kiosk`는 "AI·음성 인식" 등 오해 소지 단어를 배제하고 "로컬 음향 감응 · 녹음·변환·전송 없음" 톤 유지; 관리자 `/app`과 숨김 패널에서만 기술 상태(AI/FFT) 표시 |
| **검증 전략** | **오프라인 합성 음향 벤치마크 하네스** | 기존 `counseling_speech.mp3` + 벽 투과 필터 + 4공간 마스커 + 유선/블루투스 지연 + 비음성 소음 조합으로 정량 검증 |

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
        MIC_SRC["MediaStreamAudioSourceNode\n(Opt-in Mic)"]
        REF_TAP["ceilingTrim 출력 탭\n(실제 스피커 직전 신호)"]
        CTRL["AdaptiveVoiceSensor\n(기존 LocalFftSensor 호환 파사드)"]
        FALLBACK["LocalFftSensor\n(자동 폴백 엔진)"]
        MASKER["SpaceMasker\nsetAdaptiveBoostDb()"]
        PIANO["PianoGenerator\n0.5x Masker-Follow"]
    end

    subgraph Worklet["AudioWorklet Thread (voice-capture.worklet.js)"]
        LPF["Anti-Alias LPF (8th-order, 7kHz)\n+ 16kHz Mono Resampler"]
        SYNC["Sample-Synced Dual Buffer\n512 samples (32ms) × [mic, ref]"]
        ZERO["Silent Gain(0) → destination\n(Safari process() 틱 보장)"]
    end

    subgraph Worker["Dedicated Web Worker (voice-ai.worker.ts)"]
        AEC["Stage 2: GCC-PHAT 지연 추정(0–300ms)\n+ Subband NLMS / Spectral Subtraction"]
        GATE["Gate 0: 저전력 초과 에너지 게이트"]
        VAD["Stage 3: VoiceDetector\n(Phase 1: Silero VAD v5 ONNX WASM SIMD)"]
        FUSE["Stage 4: SpeechBoostController\n(p_speech × excessDb + Hysteresis/Hangover)"]
    end

    MIC_SRC -->|"input 0"| LPF
    REF_TAP -->|"input 1"| LPF
    LPF --> SYNC
    SYNC --> ZERO
    SYNC -. "MessageChannel\nTransferable Float32Array[1024]\n(mic512 + ref512)" .-> AEC
    AEC --> GATE
    GATE --> VAD
    VAD --> FUSE
    FUSE -. "10Hz telemetry\n{boostDb, speechProb, excessDb, delayMs}" .-> CTRL
    CTRL --> MASKER
    CTRL --> PIANO
    CTRL -. "초기화/런타임 실패 시" .-> FALLBACK
```

### 핵심 설계 포인트 (브라우저 실전 주의사항 반영)
1. **단일 `AudioWorkletNode` 2-입력 동기화 (`numberOfInputs: 2`)**:
   - `input[0]`에 마이크(`MediaStreamAudioSourceNode`), `input[1]`에 `CloudMaskEngine`의 `ceilingTrim` 출력(마스터 볼륨·리미터가 모두 반영된 최종 스피커 출력 신호)을 동시에 연결합니다.
   - 두 신호가 동일한 `AudioContext` 하드웨어 클록의 동일 렌더 퀀텀(128 samples)으로 들어오므로, 타임스탬프 드리프트 없이 정확한 지연 추정이 가능합니다.
2. **Safari / iPadOS `process()` 틱 보장**:
   - WebKit/Safari는 출력이 `ctx.destination`에 연결되지 않은 `AudioWorkletNode`의 `process()` 호출을 중단할 수 있습니다.
   - `numberOfOutputs: 1`로 두고 출력 버퍼는 항상 `0.0`으로 채운 뒤 `GainNode(gain = 0)`을 거쳐 `ctx.destination`에 연결합니다(하울링·스피커 출력 0%, 모든 브라우저에서 안정적 틱 보장).
3. **`MessageChannel` 직결 (AudioWorklet ↔ Web Worker)**:
   - `AudioWorkletProcessor`와 `Web Worker` 사이에 전용 `MessageChannel` 포트를 직접 연결하여, 32ms마다 발생하는 오디오 프레임 전송이 **메인 스레드를 전혀 거치지 않게** 합니다. 메인 스레드는 100ms(10Hz) 주기의 경량 스칼라 결과(`boostDb`, `speechPresence`)만 수신합니다.

---

## 4. 단계별 신호처리 및 AI 알고리즘 명세

### 4.1 Stage 1 — 캡처 & 16kHz 리샘플링 (`voice-capture.worklet.js`)
- **입력**: 브라우저 `AudioContext.sampleRate` (보통 `48000Hz` 또는 `44100Hz`), `128 samples/quantum`.
  - `input[1]`(참조 신호)가 스테레오인 경우 `0.5 * (L + R)`로 모노 합산.
- **안티앨리어싱 LPF**: `16kHz` 나이퀴스트(`8kHz`) 보호를 위해 8차 Butterworth IIR 로우패스(`fc = 7000Hz`, 2차 biquad 4단 캐스케이드, 단별 `Q = 0.5098 / 0.6013 / 0.9000 / 2.5629`, 약 `−48 dB/oct`)를 `mic`와 `ref` 각각에 동일 계수로 적용(두 채널의 위상 지연 일치).
- **리샘플링**:
  - `sampleRate === 48000`인 경우 정수 3:1 데시메이션(연산량 최소).
  - 그 외(`44100`, `96000` 등)는 위상 누적기(phase accumulator) 기반 선형 보간으로 `16000Hz` 변환.
- **프레임 패키징**:
  - 16kHz 기준 `512 samples` (`32.0 ms`)가 쌓이면 단일 `Float32Array(1024)`(`[0..511]=mic`, `[512..1023]=ref`)를 Transferable로 Worker에 전송.
  - 내부 누적 버퍼는 즉시 0으로 덮어써 **32ms 이상의 원시 오디오가 RAM에 남지 않도록** 보장.

---

### 4.2 Stage 2 — 자기 출력(마스커·피아노) 간섭 제거 (Worker)

#### 4.2.1 1차 방어: 브라우저 `getUserMedia` 제약조건
```ts
navigator.mediaDevices.getUserMedia({
  audio: {
    echoCancellation: true,   // 내장/유선 스피커 1차 에코 제거
    noiseSuppression: false,  // 벽 투과 저-SNR 말소리가 소음으로 삭제되는 것 방지
    autoGainControl: false,   // dB 기반 초과 에너지·커플링 추적 일관성 유지
    channelCount: 1,
  },
  video: false,
});
```

#### 4.2.2 2차 방어 A: GCC-PHAT 기반 음향 지연 추정 (`0–300 ms`)
블루투스 스피커(`100–250ms`)와 유선/내장 스피커(`10–40ms`)의 음향 경로 지연을 자동 추적합니다.
- **참조 링 버퍼**: 최근 `16 frames` (`512 ms`, 8192 samples @ 16kHz)의 `ref` 신호를 유지.
- **지연 탐색 범위**: `τ ∈ [0 ms, 300 ms]` (`0 .. 4800 samples`).
- **추정 알고리즘**:
  - 초기 캘리브레이션 구간(`1.5초`) 및 이후 `2.0초` 주기(단, `refDb > -65 dBFS`이고 직전 `p_speech < 0.25`인 비대화 구간에서만 갱신)에 2048-pt FFT(128ms 창)를 이용해 GCC-PHAT 상호상관 계산:
    $$R_{\text{PHAT}}(\tau) = \mathcal{F}^{-1}\!\left(\frac{X_{\text{mic}}(f)\, X_{\text{ref}}^*(f)}{|X_{\text{mic}}(f)\, X_{\text{ref}}^*(f)| + \epsilon}\right)$$
  - 피크 첨예도(Peak-to-Mean Ratio, $\text{PMR} \ge 4.0$)가 충분할 때만 추정 지연 $\hat{\tau}$을 스무딩 업데이트.
  - `masterVolume` 변경이나 `recalibrate()`, `navigator.mediaDevices.ondevicechange`(블루투스 스피커 재연결 등) 발생 시 지연 신뢰도를 낮춰 1.5초 내 재추정.

#### 4.2.3 2차 방어 B: 주파수 영역 서브밴드 적응형 억제 (Subband NLMS + Residual Spectral Subtraction)
지연 보정된 참조 프레임 $r[n] = \text{ref}[n - \hat{\tau}]$와 마이크 프레임 $m[n]$에 대해 256-pt STFT(Hann window, 50% overlap = 128 samples = 8ms hop, 129 bins, bin 폭 `62.5Hz`)를 수행합니다.

1. **서브밴드 2-탭 복소 NLMS (잔향·스피커 음색 보정)**:
   - 각 주파수 빈 $k$에 대해 최근 $L = 4$개 프레임(32ms 잔향 꼬리)의 복소 가중치 $\mathbf{w}_k$를 유지:
     $$\hat{S}_k(t) = \mathbf{w}_k^H(t)\,\mathbf{R}_k(t), \quad E_k(t) = M_k(t) - \hat{S}_k(t)$$
   - **Double-Talk 보호(DTD)**: 현재 음성 감지 확률 $p_{\text{speech}} > 0.35$이거나 초과 에너지가 클 때는 학습률 $\mu_k$를 0으로 동결하여, 실제 사람 말소리가 필터에 학습·제거되는 현상을 방지:
     $$\mathbf{w}_k(t+1) = \mathbf{w}_k(t) + \frac{\mu_{\text{eff}}}{\|\mathbf{R}_k(t)\|^2 + \delta}\,\mathbf{R}_k(t)\,E_k^*(t)$$
2. **잔여 스펙트럼 차감 (Residual Self-Leak Suppression)**:
   - NLMS 이후 남은 비선형 잔향/블루투스 지터 성분을 위해, 빈별 커플링 파워 추정치 $\hat{P}_{\text{leak}, k}(t)$를 기반으로 소프트 위너 게인(Wiener-like gain) 적용:
     $$G_k(t) = \max\!\left(\beta,\; 1 - \alpha \cdot \frac{\hat{P}_{\text{leak}, k}(t)}{|E_k(t)|^2 + \epsilon}\right), \quad \alpha = 1.2,\; \beta = 0.08$$
   - 최소 바닥 게인 $\beta = 0.08$ (`-22dB`)을 유지하여 뮤지컬 노이즈(musical noise)로 인한 Silero VAD 오탐을 방지.
3. **ISTFT 재합성 및 초과 에너지 산출**:
   - $Y_k(t) = G_k(t)\,E_k(t)$를 ISTFT(Overlap-Add)하여 16kHz 잔차 파형 `cleanFrame[512]` 복원 → Stage 3 입력.
   - 동시에 **말소리 확장 대역(`250Hz–3500Hz`, 기존 `500Hz`에서 하한을 `250Hz`로 확장하여 벽 투과 F1/기본주파수 포착)**에서 `micDb`, `refDb`, `selfLeakDb`, `floorDb`, `excessDb` 계산(기존 `LocalFftSensor`의 최소통계 floor 추적 계승).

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
  detect(input: VoiceFrameInput): Promise<VoiceFramePrediction>;
  dispose(): Promise<void>;
}
```

#### 4.3.2 Gate 0: 저전력 초과 에너지 게이트
8–12시간 연속 키오스크 운영 시 불필요한 ONNX 추론을 줄여 태블릿 CPU·발열을 최소화합니다.
- **활성(Active) 조건**: `excessDb >= -1.5 dB` OR 현재 hangover 진행 중 OR 직전 `p_speech >= 0.25`.
  - 매 `32ms` 프레임마다 `VoiceDetector.detect()` 실행.
- **절전(Idle) 조건**: 조용한 대기실(`excessDb < -1.5 dB` && 비활성 상태).
  - 매 `4프레임(128ms)`마다 1회만 경량 체크(recurrent state 유지용), 나머지 프레임은 추론 스킵(`speechProb` 지수 감쇄) → 대기 시 평균 CPU **`< 1.5%`**.
  - 에너지가 상승하는 즉시 다음 `32ms` 프레임부터 풀 레이트로 복귀(지연 증가 0ms).

#### 4.3.3 Phase 1 구현: `SileroVadDetector` (Silero VAD v5 + ONNX Runtime Web)
- **런타임 설정 (`onnxruntime-web`)**:
  - `ort.env.wasm.numThreads = 1` (단일 스레드 — `SharedArrayBuffer` 및 `COOP/COEP` 헤더 불필요).
  - `ort.env.wasm.simd = true` (iOS Safari 16.4+, Android Chrome, Desktop 전 환경 SIMD 가속).
  - `ort.env.wasm.wasmPaths = "/ml/ort/"` (외부 CDN 접속 금지, 자체 정적 호스팅).
- **입출력 텐서 규격 (Silero VAD v5 @ 16kHz)**:
  - `input`: `float32[1, 512]` (32ms `cleanPcm`, 권장 컨텍스트 64샘플 선행 prepend 시 `[1, 576]` — Silero v5 공식 스펙 준수)
  - `state`: `float32[2, 1, 128]` (프레임 간 은닉 상태 유지, `recalibrate()` 시 0 초기화)
  - `sr`: `int64[1]` = `[16000n]`
  - 출력: `output: float32[1, 1]` (`rawProb ∈ [0, 1]`), `stateN: float32[2, 1, 128]`
- **벽 투과(Muffled) 말소리 보정 전처리**:
  - 문 너머 말소리는 절대 진폭이 매우 작아(`-45 ~ -30 dBFS`) Silero 입력이 과도하게 작으면 확률이 떨어집니다.
  - `VoiceDetector` 입력 직전에 **소프트 AGC 정규화(목표 RMS `-20 dBFS`, 최대 게인 `+18 dB`, 노이즈 플로어 이하 증폭 금지)**를 `cleanPcm` 복사본에만 적용합니다. (실제 `excessDb` 계산에는 원본 레벨 유지 → 볼륨 왜곡 없음)
  - 단발성 충격음(문 닫힘, 박수, 기침 1회)을 걸러내기 위해 Stage 4에서 **최소 연속 음성 지속 시간(`MIN_SPEECH_ONSET_MS = 160ms`, 5프레임)** 조건을 적용합니다.

#### 4.3.4 Phase 2 교체 로드맵: `CustomTinyMlDetector` (향후 확장)
- `VoiceDetector` 인터페이스 뒤에 그대로 교체 투입.
- 학습 데이터 구성: 한국어 상담 대화 + 공용 한국어 음성 + 벽 투과 LPF(`1.2–2.4kHz` 랜덤 컷오프) + 룸 IR + CloudMask 4공간 마스커/피아노 잔차 + 병원 비음성 소음(치과 드릴, 문, 발소리, 에어컨, 기침).
- 아키텍처: 32-bin Log-Mel(`200Hz–3.8kHz`) → 2층 Depthwise-Separable 1D Conv → Tiny GRU(32 units) → Sigmoid (`INT8` 양자화 시 `~80–150KB`, 순수 TS/WASM 커널로 ONNX 의존성 제거 가능).

---

### 4.4 Stage 4 — 적응형 부스트 제어 법칙 (`SpeechBoostController`)

기존 `CloudMaskEngine` 계약(`0..+6dB`, Attack `1.5s`, Release `6.0s`, 피아노 `0.5×` follow)을 100% 유지하면서, AI 확률과 잔차 에너지를 결합합니다.

#### 4.4.1 히스테리시스 & Hangover 상태 머신
- **진입 임계치 (`TH_ON`)**: `0.42` (벽 투과 저-SNR 음성 포착을 위해 기본 0.50보다 약간 낮춤; 단 `lowMidRatio`가 높고 `excessDb ≥ 2dB`일 때 유효)
- **유지 임계치 (`TH_OFF`)**: `0.26`
- **최소 시작 지속 (`MIN_ONSET_FRAMES`)**: `5 frames` (`160 ms`) — 문 닫힘·기침 등 짧은 충격음 원천 차단
- **Hangover (`HANGOVER_MS`)**: `1500 ms` — 화자 호흡·단어 사이 짧은 침묵에서 마스커가 출렁이지 않도록 음성 상태 유지

#### 4.4.2 목표 부스트(`targetDb`) 산출식
1. **음성 신뢰 가중치 $w_s \in [0, 1]$**:
   - 상태가 `IDLE`이면 $w_s = 0$ (비음성 소음으로 `excessDb`가 +15dB 치솟아도 **`targetDb = 0 dB`**).
   - 상태가 `SPEAKING` 또는 `HANGOVER`이면 지수 평활된 확률 $\bar{p}_s$로 연속 가중:
     $$w_s = \text{clamp}\!\left(\frac{\bar{p}_s - 0.20}{0.55},\; 0.35,\; 1.0\right)$$
2. **에너지 기반 요구 부스트 $b_{\text{energy}}$**:
   - 문 너머 작지만 명료한 말소리도 보호할 수 있도록, 음성 확정 상태(`SPEAKING`)에서는 최소 바닥 부스트(`MIN_SPEECH_BOOST_DB = 1.5 dB`)를 보장하고 초과 dB에 비례해 `+6 dB`까지 확장:
     $$b_{\text{raw}} = \max\!\big(1.5,\; (\text{excessDb} - 2.0) \times 0.65\big)$$
     $$\text{targetDb} = \text{clamp}\!\big(w_s \cdot b_{\text{raw}},\; 0,\; 6.0\big)$$
3. **PRD 엔벨로프 (기존과 동일)**:
   - 상승: $\tau_{\text{attack}} = 1.5\text{ s}$, 하강: $\tau_{\text{release}} = 6.0\text{ s}$
   - `speechPresence = clamp(w_s * clamp((excessDb + 3) / 15, 0, 1), 0, 1)`
   - 100ms(10Hz) 주기로 메인 스레드 `onBoostUpdate(smoothedBoostDb, speechPresence)` 호출.

---

## 5. 모듈 구조, 타입 및 Worker 프로토콜

### 5.1 파일 배치 계획
```text
frontend/
├── public/
│   ├── ml/
│   │   ├── silero_vad_v5.onnx              # ~2.2 MB (자체 호스팅, SW 온디맨드 캐시)
│   │   └── ort/
│   │       ├── ort-wasm-simd-threaded.wasm # ~14.8 MB (단일 스레드 모드 사용, `npm run sync:ml`로 복사)
│   │       └── ort-wasm-simd-threaded.mjs
│   └── worklets/
│       └── voice-capture.worklet.js        # AudioWorkletProcessor (무의존 ES module)
└── src/
    └── audio/
        ├── CloudMaskEngine.ts              # LocalFftSensor → AdaptiveVoiceSensor 교체 + reference 노드 전달
        ├── LocalFftSensor.ts               # 자동 폴백용으로 보존 (수정 최소화)
        └── voice/
            ├── types.ts                    # VoiceDetector, SensorEngineMode, Worker 프로토콜 타입
            ├── AdaptiveVoiceSensor.ts      # 기존 LocalFftSensor public API 100% 호환 파사드
            ├── voice-ai.worker.ts          # Worker 엔트리포인트 (Stage 2 + 3 + 4 조율)
            ├── echoSuppressor.ts           # GCC-PHAT 지연 추정 + 256-pt STFT Subband NLMS + Spectral Sub
            ├── sileroVadDetector.ts        # VoiceDetector 구현체 (Silero VAD v5)
            └── boostController.ts          # 히스테리시스 + Hangover + 1.5s/6.0s 엔벨로프
```

### 5.2 `AdaptiveVoiceSensor` 파사드 인터페이스 (기존 호환 + 확장)
```ts
export type SensorEngineMode = "off" | "ai" | "fft-fallback";

export interface AdaptiveVoiceSensorOptions {
  /** CloudMaskEngine.ceilingTrim — 실제 스피커로 나가는 마스터 신호 탭 */
  referenceNode?: AudioNode | null;
  /** 폴백(LocalFftSensor)용 기존 referenceAnalyser */
  referenceAnalyser?: AnalyserNode | null;
  /** AI 엔진 로드/폴백 상태 콜백 (숨김 패널 & 관리자 상태 표시용) */
  onEngineModeChange?: (mode: SensorEngineMode, reason?: string) => void;
}
```
- `start()`, `stop()`, `recalibrate()`, `setReferenceAnalyser()`, `isActive`, `boostDb`, `isCalibrating` 시그니처를 기존 `LocalFftSensor`와 100% 동일하게 유지합니다.
- 백엔드 DB(`zones.fft_enabled`), REST API, WebSocket(`COMMAND_UPDATE_ZONE`, `HEARTBEAT`) 스키마 변경은 **0건**입니다.

### 5.3 Worker 메시지 프로토콜
```ts
// Main -> Worker
export type MainToWorkerMessage =
  | { type: "INIT"; port: MessagePort; modelUrl: string; wasmBaseUrl: string; sampleRate: number }
  | { type: "RECALIBRATE" }
  | { type: "STOP" };

// Worker -> Main
export type WorkerToMainMessage =
  | { type: "READY"; detectorId: string; initMs: number }
  | {
      type: "TELEMETRY";
      boostDb: number;
      speechPresence: number;
      speechProb: number;
      excessDb: number;
      delayMs: number;
      calibrating: boolean;
    }
  | { type: "ERROR"; code: "WASM_INIT" | "MODEL_FETCH" | "INFER_FAIL"; message: string };
```

---

## 6. 온디맨드 로딩, PWA 오프라인 캐싱 및 자동 폴백

### 6.1 0바이트 기본 부담 & 온디맨드 로딩
- `fft_enabled = false`(기본값)인 모든 사용자(랜딩 `/`, Solo 플랜, 감응 OFF 키오스크)는 `/ml/*`, `/worklets/*`, `onnxruntime-web` 청크를 **단 1바이트도 다운로드하지 않습니다**.
- `AdaptiveVoiceSensor.start()`가 호출되는 시점에만 `import("onnxruntime-web")` 및 Worker 생성, `/ml/silero_vad_v5.onnx` 로딩을 수행합니다.

### 6.2 Service Worker (`frontend/public/sw.js`) 오프라인 캐싱 규칙
- 전용 캐시 추가: `const ML_CACHE = "cloudmask-ml-v1";` (`KNOWN_CACHES`에 포함, `install` 시점 **프리캐시 제외**).
- `fetch` 핸들러에 경로 규칙 추가:
  ```js
  if (url.pathname.startsWith("/ml/") || url.pathname.startsWith("/worklets/")) {
    event.respondWith(cacheFirst(request, ML_CACHE));
    return;
  }
  ```
- **동작 흐름**: 병원에서 처음 한 번 감응 토글을 켜면 모델·WASM(실측 약 17MB = WASM 14.8MB + ONNX 2.2MB)이 `cloudmask-ml-v1`에 영구 저장되며, 이후 Wi-Fi가 완전히 끊겨도 100% 오프라인으로 로컬 AI가 부팅·동작합니다.

### 6.3 자동 폴백 매트릭스 (`ai` → `fft-fallback`)
아래 조건 중 하나라도 발생하면 **오디오 재생 중단 없이** 즉시 `LocalFftSensor`로 전환하고 `onEngineModeChange("fft-fallback", reason)`을 통지합니다.

| 실패 시나리오 | 감지 조건 | 폴백 동작 |
| :--- | :--- | :--- |
| 구형 브라우저/WebView | `AudioWorklet` 또는 `Worker` 또는 `WebAssembly` 미지원 | 즉시 `LocalFftSensor.start()` |
| 오프라인 최초 활성화 | 캐시 미존재 상태에서 `/ml/*.onnx` fetch 실패 | 즉시 `LocalFftSensor` 폴백 (온라인 복귀 후 다음 재시작 시 AI 자동 시도) |
| WASM / ONNX 초기화 실패 | `addModule()` `8000ms` 타임아웃, `INIT` 후 `25000ms` READY 타임아웃(최초 ~17MB 다운로드 고려) 또는 `ERROR(WASM_INIT)` / `ERROR(MODEL_FETCH)`(404 등은 즉시) | Worker 종료 → `LocalFftSensor` 폴백 |
| 런타임 연속 오류 / 과부하 | 연속 10회 추론 예외 또는 32ms 프레임 처리가 3초 이상 `> 28ms` 지속 | Worker 종료 → `LocalFftSensor` 폴백 (기기 발열/글리치 보호) |
| 마이크 권한 거부 | `getUserMedia` `NotAllowedError` | 폴백 없이 `off` 상태 유지 (기존 `fftDenied` 안내 동일) |

---

## 7. 프라이버시 보증 및 UI/i18n 카피 분리

### 7.1 Zero-Recording 구조적 검증 체크리스트
- [ ] `fft_enabled = false`일 때 `getUserMedia` 미호출 (브라우저 녹음 표시등 0%).
- [ ] `AudioWorklet` → `Worker` 버퍼는 32ms 프레임 처리 즉시 덮어쓰기(최대 체류 시간 `< 64ms`).
- [ ] `voice-ai.worker.ts` 내부에서 `fetch`(최초 로컬 `/ml/*` 로드 제외), `WebSocket`, `IndexedDB`, `localStorage`, `MediaRecorder` 일절 미호출.
- [ ] `HEARTBEAT` 웹소켓 페이로드는 기존과 동일하게 `{ is_playing, audio_state, fft_active }` 불리언만 전송(음성 확률·dB 수치조차 서버로 미전송).

### 7.2 환자 안심 우선 카피 분리 (`ko.json` / `en.json`)
정신과·상담실 대기실 환자가 "AI가 내 말을 듣고 받아쓰기(STT)한다"고 오해하지 않도록 **환자 노출 화면과 관리자 화면의 용어를 명확히 분리**합니다.

| 노출 위치 | 한국어 카피 (`ko.json`) | 영문 카피 (`en.json`) | 의도 |
| :--- | :--- | :--- | :--- |
| **키오스크 안심 배지 (`/kiosk`, 감응 ON)** | `대화 프라이버시 음향 보호 중 · 로컬 음향 감응만 동작 · 녹음·변환·전송 없음` | `Speech Privacy Active · Local Sound Response Only · No Recording or Transcription` | "AI·음성 인식" 단어 배제, "변환(STT) 없음" 명시로 불안 원천 차단 |
| **키오스크 메인 상태바 (`/kiosk`)** | `ADAPT +X.XdB` (기존 `FFT +X.XdB` 개선) | `ADAPT +X.XdB` | 기술 용어 노출 최소화 |
| **키오스크 숨김 제어 패널 (3초 길게 누름)** | `로컬 AI 음성 감응 (동작 중)` / 폴백 시 `로컬 FFT 감응 (폴백)` | `Local AI Speech Sensor (Active)` / `Local FFT Sensor (Fallback)` | 현장 직원/원장님 점검용 |
| **관리자 원격 리모컨 (`/app`)** | `로컬 AI 감응` · 설명: `말소리만 감지해 자동 증폭 (녹음·전송 없음)` | `Local AI Response` · `Boosts on speech only (no recording/upload)` | Clinic 유료 플랜 가치 명확화 |

---

## 8. 합성 음향 벤치마크 및 검증 계획

실제 마이크 테스트에 의존하지 않고, **결정론적(deterministic) 합성 음향 테스트 하네스**로 신호처리·AI 파이프라인을 정량 검증합니다.

### 8.1 벤치마크 시나리오 매트릭스 (`frontend/tests/voice_ai_benchmark/`)
Node/Playwright(Chromium headless) 환경에서 `echoSuppressor + SileroVadDetector + SpeechBoostController` 전체 Worker 파이프라인에 16kHz PCM 쌍 `(mic, ref)`을 직접 주입합니다.

| # | 테스트 시나리오 | 합성 입력 구성 | 합격 기준 |
| :---: | :--- | :--- | :--- |
| **T1** | **자기 출력 무폭주 (유선)** | `ref` = SpaceMasker 4모드 + 피아노, `mic` = `ref` 지연 `20ms` + 룸 감쇄(`-10dB`) + 배경소음 | 60초간 최대 `boostDb ≤ 0.2 dB` |
| **T2** | **자기 출력 무폭주 (블루투스)** | `ref` = SpaceMasker(Cloud/Canyon) + 피아노, `mic` = `ref` 지연 `180ms` + `±3ms` 지터 | 지연 오차 `≤ 5ms`, 60초간 최대 `boostDb ≤ 0.3 dB` |
| **T3** | **문 너머 투과 상담 대화** | `counseling_speech.mp3` + `1.8kHz 24dB/oct LPF` + 잔향 + `T1/T2` 자기 출력 혼합 (SNR `+3dB`) | 음성 구간 TPR **`≥ 90%`**, `boostDb ≥ +2.0 dB` 도달 |
| **T4** | **대기실 근거리 대화** | `counseling_speech.mp3` (전대역) + 자기 출력 혼합 (SNR `+6dB`) | 음성 구간 TPR **`≥ 95%`**, `boostDb ≥ +3.5 dB` 도달 |
| **T5** | **비음성 소음 거부 (충격/기계)** | 문 닫힘(80ms 임펄스), 의자 끌림(밴드패스 노이즈), 에어컨(저주파+광대역), 치과 드릴(`2.5–4kHz` 고음), 단발 기침(120ms) + 자기 출력 | 프레임 FPR **`< 5%`**, 최대 오탐 `boostDb < 0.5 dB` |
| **T6** | **볼륨 급변 안정성** | 재생 중 `masterVolume` `50% → 85%` 계단 변경 (무대화) | 스파이크 `≤ 0.5 dB`, 3초 내 `0 dB` 복귀 |
| **T7** | **오프라인/폴백 회귀 E2E** | Playwright에서 `/ml/*.onnx` 404 차단 시 `fft-fallback` 자동 전환 & 오디오 무중단 확인 | 콘솔 에러 없음, `isActive === true`, `engineMode === "fft-fallback"` |

---

## 9. 구현 단계(Phase) 계획

리뷰 및 확정 후 아래 4단계 순서로 안전하게 구현합니다.

1. **Step 1 — 오디오 에셋 & Worker 코어 구축**:
   - `onnxruntime-web` 의존성 추가 및 `/public/ml/` 정적 에셋(Silero VAD v5 + WASM SIMD) 배치.
   - `echoSuppressor.ts`(GCC-PHAT + Subband NLMS + Spectral Subtraction), `sileroVadDetector.ts`, `boostController.ts`, `voice-ai.worker.ts` 구현.
2. **Step 2 — 합성 음향 벤치마크(T1–T6) 통과 & 파라미터 튜닝**:
   - `counseling_speech.mp3` 및 합성 소음으로 T1–T6 실행 → 임계값(`TH_ON/OFF`, `α/β`, `MIN_ONSET`) 수치 검증.
3. **Step 3 — `AudioWorklet` + `AdaptiveVoiceSensor` + `CloudMaskEngine` + `sw.js` 통합**:
   - `voice-capture.worklet.js`, `AdaptiveVoiceSensor.ts` 작성 및 `CloudMaskEngine.ts` 연결.
   - `sw.js` `cloudmask-ml-v1` 온디맨드 캐시 규칙 추가 및 자동 폴백 연결.
4. **Step 4 — 프라이버시 UI/i18n 카피 반영 & Playwright E2E 검증**:
   - `ko.json`/`en.json`, `KioskLiveDisplays.tsx`, `kiosk/page.tsx`, `RemoteTab.tsx` 업데이트.
   - 기존 E2E 스위트 + T7 오프라인/폴백 테스트 전체 통과 확인.
