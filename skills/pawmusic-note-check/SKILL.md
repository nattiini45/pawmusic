---
name: pawmusic-note-check
description: Use Note Check to compare a MIDI transcription with an authorized local recording.
version: 2.0.0
license: MIT
metadata:
  hermes:
    related_skills: [pawmusic-studio, producer-desk, pawmusic-guitar]
---

# Check a transcription

Open the target song and MIDI track in Studio. Save a version. Choose the exact recording used for the transcription and a passage containing both attacks and releases. Keep recordings and suggestion clips in the project.

1. Inspect Note Check’s installation status. It uses an optional Basic Pitch model and ONNX Runtime. Confirm the displayed download size before requesting either. Without them use listening and manual review.
2. Choose the closest listener. Guitar spans MIDI 40–88, bass 23–67, keys 28–100 and melody 40–96. Avoid treating unrelated instruments in a dense mix as evidence for one track. If possible compare an isolated take with the mix.
3. Confirm the time offset against several separated transients. For drift or a changed tempo, align the appropriate section before evaluating pitches. Run the check and record the selected source and track version.
4. Audition each contested note using the recording, current notes and proposed notes in the same time window. Listen across octave jumps, repeated notes, ornaments and buried attacks. A model can mistake a harmonic or a different instrument for the intended note. Keep uncertain results open.
5. Apply only the agreed proposals to the matching version. If the track changed, rerun the comparison. Audition the previous and edited version in context, then verify timing and note lengths at each edit boundary.

The [asset notes](../../ASSETS.md) describe the synthetic training and validation material. The measured rates on those exercises are specific to those inputs. They cannot establish accuracy for a different arrangement.
