FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    UPLOAD_DIR=/app/uploads

WORKDIR /app

# Unprivileged runtime user
RUN groupadd --system --gid 10001 cloudmask \
    && useradd --system --uid 10001 --gid cloudmask --home-dir /app --shell /usr/sbin/nologin cloudmask

# Install dependencies first for better layer caching
COPY pyproject.toml ./
COPY app ./app
RUN pip install .

COPY alembic.ini ./
COPY alembic ./alembic

# Writable uploads dir (mounted as a volume in docker-compose)
RUN mkdir -p /app/uploads && chown -R cloudmask:cloudmask /app/uploads

USER cloudmask

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=4).status == 200 else 1)"

# Apply Alembic migrations (stamps legacy create_all databases first) before serving.
CMD ["sh", "-c", "python -m app.migrate && exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers"]
