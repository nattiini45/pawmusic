# Verify an ordered comparison reel

For an authorized lossless reel, keep a JSON array beside its local WAV or FLAC sources. Each row has a unique neutral `label`, a simple source filename in `source`, the full file’s lowercase `sha256` and integer frame counts `first`, `frames` and `at`. The first output position is zero. Each following position is the end of the preceding cue. Repeat a source by giving each occurrence a distinct label.

Run `python -B skills/pawmusic-mix-check/scripts/check_reel.py PLAN.json REEL.flac`. It checks matching sample formats, every selected PCM frame, order and total duration. It cannot determine whether a musical choice is good. Keep the key and private filenames out of an audience copy.
