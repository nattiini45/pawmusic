---
name: pawmusic-producer
description: Direct an arrangement in pawmusic, compare versions and check local or optional remote rendering.
version: 2.0.0
license: MIT
metadata:
  hermes:
    related_skills: [pawmusic-studio, producer-desk, pawmusic-mix-check]
---

# Produce an editable arrangement

Open the correct project in Studio and keep the shared view visible. Use the installed connector for the musician’s project. Test code in a separate checkout with synthetic fixtures.

1. Write down the intended foreground, the cue for each transition and the one property that must remain unchanged. Save a version and listen before editing.
2. Work first on the shortest passage that includes the lead-in, change and landing. Decide the role and register of each player. Verify meter, tempo, note releases and voice ranges before processing.
3. Set track levels and pan, checking per-track RMS early (built-in synths often run much hotter than sampled SFZ banks or amped strings, and track faders cap at +12 dB). Audition PawMusic's built-in Effect Machines (`get.shelf` / `shelf.add`: `drums`, `guitar`, `bass`, `keys`, `synth`, `vocal`, `vibrance`, `space`, `movement`, `master-machine`) and instrument layering before hand-wiring raw chains or asking for external plug-ins. Preserve dry instruments and wet returns separately, and match output loudness when comparing two versions.
4. Render through Studio, inspect any errors or truncation warnings and listen beyond the final release. Reopen the result and confirm the exact revision and active session.
5. Keep local processing as the default. Before any external worker, establish which material may leave the device, confirm the destination, dependency licences, storage duration and cost. Keep credentials outside projects and logs. A configured model entry alone says nothing about installation or usage rights. Verify return format, duration and frame alignment before using an authorized result.

## Further instructions

- [Direct individual players](references/direct-the-players.md)
- [Build an ensemble balance](references/ensemble-balance.md)
- [Compare instrument bodies](references/instrument-bodies.md)
- [Choose a built-in processor](../pawmusic-mix-check/references/built-in-tools.md)
