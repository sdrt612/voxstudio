FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

RUN apt-get update && apt-get install -y --no-install-recommends curl ffmpeg libsndfile1 fonts-wqy-zenhei docker-cli && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY packages/contracts/python /app/packages/contracts/python
COPY packages/plugin-sdk /app/packages/plugin-sdk
COPY workers/media /app/workers/media
COPY apps/api /app/apps/api

RUN pip install --upgrade pip \
    && pip install /app/packages/contracts/python \
    && pip install /app/packages/plugin-sdk \
    && pip install /app/workers/media \
    && pip install /app/apps/api

WORKDIR /app/apps/api
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
