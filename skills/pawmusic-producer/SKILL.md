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
3. Set track levels and pan, then audition insert effects and sends one at a time. Preserve dry instruments and wet returns separately. Match output loudness when comparing two versions.
4. Render through Studio, inspect any errors or truncation warnings and listen beyond the final release. Reopen the result and confirm the exact revision and active session.
5. Keep local processing as the default. Before any external worker, establish which material may leave the device, confirm the destination, dependency licences, storage duration and cost. Check upstream releases before installing or running an external generator rather than copying older workflow pins (for example, ACE Music V1 Flash `v0.5.0+` supports native `--abc` with `--score-format midi`, `acemusic score` and `acemusic separate`, and honours tempo, key and metre in its generated score). Keep credentials outside projects and logs. A configured model entry alone says nothing about installation or usage rights. Verify return format, duration and frame alignment before using an authorized result.

## Further instructions

- [Direct individual players](references/direct-the-players.md)
- [Build an ensemble balance](references/ensemble-balance.md)
- [Compare instrument bodies](references/instrument-bodies.md)
- [Choose a built-in processor](../pawmusic-mix-check/references/built-in-tools.md)
