"""Feedo subtitle worker: script-timed subtitles (SRT), 1080x1080 resize and burned-in subtitles for one episode video.

Original code for Feedo. Pipeline: audio -> speech recognition (faster-whisper) -> align the episode SCRIPT's words to the recognised words ->
cues -> .srt / .ass -> ffmpeg. The original video file is never modified; every output is a new file.
"""
