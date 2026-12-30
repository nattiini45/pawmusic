---
name: instrumental-cue
description: Use when producing a full instrumental cue locally.
version: 1.2.0
author: Argus
metadata:
  hermes:
    tags: [music, composition, audio]
    related_skills: [media-qa, blind-audition, songsee]
---
# Local instrumental production
## When to Use
Produce an owner's selected instrumental idea end to end using local synthesis and mixing, without calling a generation API.

## Local Windows rack
Start in the active pawmusic checkout with `pawmusic-studio` and `pawmusic-producer`. Work outside Git on read-only sources. Read `producer-desk` and the session ledger before choosing a treatment.

## Electric leads
- If the SG attack reads as plucky, test the duration and release, then a different stroke. Preserve a clear entrance before turning up sustain.
- If Copper reads as synthetic strings, do not automatically carry over its voicing, smooth level or frequent slides to a replacement.
- DPF VST3 can map full-up pitch wheel to a high byte of 128. Clamp the combined raw value to 16383 before centering, not each byte with `&127` (which turns full up to full down). Verify at both endpoints.
- Check the current plugin source, probe and `Tools/perform.py`. Keep a clean DI performance for matched bypass.
- Copper uses host parameters and note overlap for legato. Load the inner .vst3 with `Tools/plugin_host.py`. DPF exposes thousands of MIDI controls: filter names before printing, allow enough time for multiple cold loads and check rendered audio separately from lifecycle warnings. Do not treat successful offline rendering as live DAW validation.

## Parallel lead reverb
- Take the wet feed from one deliberate point, pre- or post-amp. Keep the direct lead out of the return. Check isolation, delay and the full tail. Account for the attached plug-in licence and host availability.
- To test an approved audition section inside a full arrangement, compare corresponding decoded frames away from audition fades. Fit one scalar gain to the stereo pair and report the residual relative to the full mix. This detects timing or balance changes that a loudness match misses. Check unaltered openings separately by exact PCM equality.
- Include silent padding after ringing tails in both LMMS source prints and session length. A bounce can zero the last 256 frames when the clip ends on the project boundary. Do not waive the reconstruction check.

## Hybrid production

- When a recording contains a newly composed extension, recover its score and cut map first. Record an independent offset for each recurrence; do not align the entire arrangement by one pickup. Use `audio-lifecycle` for provenance and `producer-desk` for polyphonic reconstruction. Test onsets, sounding chords and player identity separately. Distinct MIDI lanes need not imply distinct instruments.
- For an overlapping transition, start the arriving countertheme while the outgoing lead is still playing. Carry a shared tone through the release with bowed strings, then let the answering phrase take over. Don't route accompaniment through a lead-only effect. A continuous waveform can still sound like silence: inspect 250 ms levels on the master and individual tracks around each handoff, not only a whole-song silence detector. Print pickups separately and check decoded PCM outside the edit windows. Compare equal-length excerpts on the same gain.
- When the reference is deliberately electronic, preserve its rhythmic accents and digital timbres as composition choices. Compare the same refrain at equal loudness with different leads; use a transformed fragment of the piano itself as a rhythmic synth layer rather than swapping complete arrangements.
- The local pawmusic Electric bank has FreePats FSBS direct bridge samples (CC0). For independent double tracks, choose separate round robins and vary pick timing before distortion. Read SFZ groups with either pitch_keycenter or key. Check parameter ranges before rendering: Dragonfly Hall low_cut_hz tops out at 200 Hz in this rack.

- For a subtle handoff from an approved piano print, isolate the upper line by rendering the original MIDI with and without that line through the original sampler and preprocessing. Fit the original gain envelope and check residual before subtracting. Keep left hand and printed effects. First trade the sustained energy, then the attacks. When revoicing an owner's separated guitar, check harmonic leakage and pitch drift across the held notes; keep unrelated phrases out. Compare the rising lead against the sum of rhythm guitars, not just master loudness. Verify untouched passages by decoded sample equality.

## Workflow
- Read the brief and last audition notes. Recover the chosen passage’s actual notes and articulations; identify the intended player before extending. Preserve the old mix in a separate version.
- Separator labels are clues, not a roster. Use only a proven, authorized [audio listening route](references/audio-model-listen.md) and report uncertainty.
- Before sourcing an instrument, check the local banks and their licences in `references/sample-banks.md`. Most are CC0, but the Ixox Flute is CC BY 4.0 and needs attribution in any delivery that uses it.
- Compare aligned dry and wet prints to a fresh bounce with the [reload checker](scripts/session_reload_check.py). Include edges unless inspected and justified. Check excess tail audio.
- If a rebuild “just holds the notes”, count strokes per subdivision and measure sustain into the next strike. Re-pick the ringing center without forced gaps. Send note-offs at real releases, not between every strike. Check rendered attacks, mono sustain and odd/even stereo balance with `pawmusic-guitar`.
- Shared beats and chords do not guarantee continuity between a recording and a synth passage. Keep a foreground player and space across the handoff. Develop counterlines or revoice the theme rather than splicing ensembles.
- For local synthesis, use seeded note variations, natural decays, dynamics and small timing offsets. Automate depth layers separately. Compare the isolated room return to the featured part, not just the mix. Keep most deep bass out of the return and check mono.
- For reconstructable stems, print nonlinear processing per bus, apply the same linked master gain envelope to each and compare their lossless sum to decoded master PCM. Keep source, performance events, tempo/cue map, versioned output and receipt.
- After every change inspect the final FLAC stream, sample count, loudness, true peak, edges, section levels, gaps and whole-track spectrogram. Distinguish synthesis from recordings and verification from owner approval.
- For [faithful reconstruction](references/reconstruction-measurement.md), calibrate each measure and check each player where it plays alone. On the record’s clock compare attacks and held pitches in both directions. Numbers rank candidates; the held list and the attacks decide the voicing. Report what cannot be matched.
- Complete the authorized print, measurement and [audition packet](references/audition-packet.md). A long render is not a failure: check job state, exit code and final log. The owner judges by ear.
- Change one variable per pass. Compare the same bars against the same source, re-level after rebuilding an instrument and treat differing voicings as [separate candidates](references/variant-comparison.md), not a controlled before/after.
