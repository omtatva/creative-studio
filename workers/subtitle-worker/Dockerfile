# Subtitle worker image (NOT built or pushed yet - see docs/subtitle-worker-runbook.md). Debian's ffmpeg has libass (subtitle burning);
# fonts-liberation gives an Arial-compatible bold font on Linux. Both speech models are baked in so a task never downloads them at run time.
FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-liberation fontconfig \
 && rm -rf /var/lib/apt/lists/* && fc-cache -f
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
ENV HF_HOME=/models
RUN python -c "from faster_whisper import WhisperModel; [WhisperModel(m, device='cpu', compute_type='int8') for m in ('small', 'large-v3-turbo')]"
ENV HF_HUB_OFFLINE=1 PYTHONUNBUFFERED=1
COPY subtitle_worker ./subtitle_worker
RUN useradd --create-home worker && chown -R worker /app
USER worker
CMD ["python", "-m", "subtitle_worker.cloud"]
