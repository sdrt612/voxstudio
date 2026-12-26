FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libsndfile1 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY packages/contracts/python /app/packages/contracts/python
COPY packages/plugin-sdk /app/packages/plugin-sdk
COPY workers/media /app/workers/media

RUN pip install --upgrade pip \
    && pip install /app/packages/contracts/python \
    && pip install /app/packages/plugin-sdk \
    && pip install /app/workers/media

WORKDIR /app/workers/media
CMD ["celery", "-A", "vox_media_worker.app:celery_app", "worker", "--loglevel=info"]
