# Check the delivered audio

Decode the final file and compare sample rate, channels and duration with the approved render. Check for a truncated first attack, extra silence, clipping and dropped channels. For a lossless packaging step compare integer PCM at the same bit depth. Compare container hashes separately. Dither, resampling, gain and encoding can change decoded samples and belong in the delivery record. Confirm the correct take by listening.

When comparing against an external reference render, trim or offset any leading pickup silence so bar 1 aligns across both files before running contour or spectral measurements. If an automated listening review has a per-file size limit on long lossless masters, slice the master into overlapping 60-second 16-bit/48 kHz WAV chunks rather than downgrading to lossy audio.
