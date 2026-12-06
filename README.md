# CloudMask

심리상담센터 · 병원(정신과·피부과·치과) 대기실 및 상담실을 위한 **생성형 피아노 공간 음향 마스킹 SaaS** 모노레포입니다.

## 주요 기능
- **랜딩 10초 3단 비교 체험기 (`/`)**: 문 너머 상담 대화 소리를 기준으로 `마스킹 꺼짐 → 일반 피아노 BGM → CloudMask 엔진` 차이를 10초 안에 비교
- **하이브리드 생성 오디오 엔진 (`frontend/src/audio/`)**: `500Hz–4kHz` 말소리 대역 실시간 DSP 4공간 마스킹(`구름·협곡·깊은바다·파란하늘`) + Markov 기반 비반복 펠트 피아노 + 기본 마이크 권한 0% (선택 토글 로컬 FFT 감응)
- **보이는 프라이버시 안심 디스플레이 (`/kiosk`)**: 로그인 없는 6자리 코드/QR 페어링, 오프라인 PWA 캐싱, Wake Lock, 병원 로고·안심 배지 표시, 라이트/다크 자동 연동 및 고정
- **원장님 스마트폰 원격 리모컨 (`/app`)**: FastAPI WebSocket 실시간 다구역 제어, 영업시간 자동 스케줄, 병원 브랜딩 커스텀, 14일 무료체험 및 토스페이먼츠(테스트) 정기결제

## 로컬 실행

### 1. 백엔드 (FastAPI)
```bash
cd backend
.venv/bin/uvicorn app.main:app --reload --port 8000
```

### 2. 프론트엔드 (Next.js)
```bash
cd frontend
npm run dev
```

### 3. Docker Compose (PostgreSQL 16 포함)
```bash
docker compose up --build
```

## 테스트
```bash
cd backend && PYTHONPATH=. .venv/bin/pytest -v
```
