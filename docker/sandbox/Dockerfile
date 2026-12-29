FROM python:3.12-slim-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HOME=/workspace

RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg \
        sox \
        libsox-fmt-all \
        libsndfile1 \
        curl \
        bash \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
        numpy \
        scipy \
        soundfile \
        pydub \
        pyloudnorm \
        pyyaml \
        httpx

RUN groupadd -g 10001 voxsbx \
    && useradd -u 10001 -g 10001 -d /workspace -s /bin/bash -M voxsbx \
    && mkdir -p /workspace /run/vox \
    && chown -R 10001:10001 /workspace /run/vox

COPY vox_cli.py /usr/local/bin/vox
RUN chmod 0755 /usr/local/bin/vox

USER 10001:10001
WORKDIR /workspace

CMD ["sleep", "infinity"]
