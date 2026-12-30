# Snapshot lessons (read-only, opt-in)

Which musical edits survived a choice between snapshots of one song? Name a **before** snapshot, the **alternatives**, the **chosen** one and, optionally, the last later revision on the chosen line (**through**). The script reads the song's Git history and reports every edit with its exact values, its track and its position relative to the song's sections. It also gives the strongest claim the history supports. It does not judge sound, guess reasons or produce rules.

```bash
python -B workflows/snapshot-lessons/snapshot_lessons.py ~/songs/example \
  --before 57c04cc --alternative alt-a --alternative alt-b --chosen alt-a --through 331d781 \
  --chosen-by musician --group rhythm=drums,bass [--track pad] [--json]
```

Exit code 0 means evidence was found. Exit code 2 means the script abstained and prints the reason. It abstains on unknown references, on `--through` that is not a later revision of the chosen snapshot, and on a chosen snapshot with the same content as before.

## Statuses

| Status | Meaning |
| --- | --- |
| `retained` | In the chosen version and present in the last later revision. A set-back-then-reapplied edit stays `retained`, and the detail names both revisions. |
| `adjusted` | Changed again later: narrowed (fewer note changes or a shorter automation span), moved partly back toward before, or changed in another way. |
| `reversed` | Set back to the before state and kept there. |
| `not_taken` | Only in an alternative that was not chosen. Not choosing it, or deleting its branch, is not evidence against it. |
| `adopted_later` | Only in an alternative, but a later revision on the chosen line has the identical change. That it was copied is an inference. |
| `shared` | The chosen version has the same change, so the choice does not separate it. |
| `unknown` | No later revision, a deleted or uncaptured track, or a track kind this script does not read. |

## Evidence labels

- `user_choice` appears only with `--chosen-by musician`. It is declared by whoever runs the command and is not verified. `--chosen-by agent` is reported as not being owner approval. The default, `unstated`, gives history-only claims.
- `history` means the claim comes from snapshot contents and ancestry.
- `automatic` marks snapshots pawmusic writes by itself (song initialisation, stem recovery).
- `inference` means the claim rests on a match or a direction the history does not record.

Revisions without a musical change are listed as ignored. Examples: a commit that only touches `memory.md`, a lock, provenance or a renamed source file. Elapsed time, renders, repeated previews and which snapshot is newest are never read. Work that continued from the chosen version is a soft signal only. Later edits outside the compared ones are listed but not counted.

MIDI edits are split into `notes` and `controllers` (pitch bend, controller, program and aftertouch events). When a track has clips, its note positions are given in source bars without a song section, because the script does not resolve clip placement.

Track snapshots (`pawmusic-scope/1`) are read as their reduced song. Tracks outside their scope are "not captured", and song-level fields are not compared.

## One question after a save

`--checkpoint [--at REF]` looks at the latest save and returns either one question or the reason to stay quiet. It needs four things:

1. Another branch splits off this line.
2. The version that was continued (the first revision after the split) has later revisions.
3. The latest save changed something musical.
4. From the continued version, one edit with a musical position is still unchanged, and another edit was undone or reworked.

It picks the kept edit nearest a section boundary, for example:

> The bass still dips before the Chorus, but the pad is back up. What was the dip doing for you?

The answers offered are three short options and "Skip", plus a free answer ("Something else"). In a host form the choices stay at four, because some hosts, Hermes among them, only show short lists as choices. The question never claims who chose the version, why, or how anything sounds. Track and section names that are not short plain names are replaced, and commit messages are never quoted. Each candidate has a stable key, so the same question is not asked twice.

### Through the pawmusic connector

When an agent saves through `studio_snapshot`, the connector runs the check and asks at most once:

- If the client declared MCP form elicitation, the host shows its own question form (for example Claude Code's dialog or Hermes' clarify panel). The answer comes back in the save result as `checkpoint_question.outcome` and `answer`.
- Picking Skip passes on that one question.
- The save is committed before the question is asked, and the result waits for the answer. The question has a budget (`PAWMUSIC_QUESTION_TIMEOUT_MS`, default 50 s) counted from the moment the save call arrives. The check and the form both end by then, so the question never keeps the call open past it. The save itself is not cut short: if committing alone uses up the budget, no question is asked. If less than a second is left after the check, the question travels in the result instead of a form.
- If the host cancels the save call (the person stops it, or the host's own time limit runs out), the commit stays and the cancelled call gets no reply. A form already open is withdrawn, and that song gets no further questions in this connection. A check still running asks nothing.
- Only the newest save of a song may ask. If another save of the same song arrives while a save's check is running, the older save asks nothing, because its question may no longer be true; the newer save runs its own check. A question already on screen when a newer save arrives stays until it is answered, skipped, dismissed or reaches its deadline, and the newer save does not open a second one while it is there. Saves of different songs do not affect each other.
- If the host declines, dismisses or does not answer before the budget ends (50 s by default, under the 60 s request timeout many MCP clients use), the save still returns and that song gets no further questions in this connection. A decline may come from the host itself, for example in a cron run, so it says nothing about the music.
- If the client has no form elicitation, or is Codex (which currently declines forms without showing them), the question travels in the result as `checkpoint_question.ask_the_person`. The agent asks it once with its own question tool, or in chat, and not when nobody is present.
- `PAWMUSIC_SNAPSHOT_QUESTIONS=off` turns questions off.

The connector remembers which questions it offered only for the life of its connection. Answers are not written anywhere. The reply is for the current conversation only.

## What it never does

It writes nothing. It reads Git objects only and never opens the working tree, index, undo journal, `.pawmusic/` or renders. It stores no lessons, makes no network call, runs no model and does not compare across songs.

## Signals still unavailable

- Who made a snapshot. Every song commit has the same pawmusic author.
- Why anything changed. Commit messages are shown, not interpreted.
- Listening: nothing was heard.
- The Studio journal records whether each action came from the user or an agent, but it lives outside the song history and is not linked to commits.
- Edits made and undone between two snapshots.

## Test

```bash
python -B workflows/snapshot-lessons/test_snapshot_lessons.py
```

This builds made-up songs through pawmusic's song API in temporary folders.
