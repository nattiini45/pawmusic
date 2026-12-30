# Mix judgement yardstick

Songs with a known good balance, the range of other balances that are just as good,
and faults planted in them. It scores any version of `tools.suggest` on what the
audio actually does afterwards. It was written and frozen before the rules it judges.

```
python tests/mix_yardstick/fetch.py                       # openly licensed recordings, once
python tests/mix_yardstick/run.py --tool new --split tune
python tests/mix_yardstick/run.py --tool present --baseline-repo ../reference --split held --out present.json
```

`--tool`: `new` (this tree), `present` (the rules in the trusted local checkout given by `--baseline-repo`, which runs its Python code), and three planted fakes,
`allfine` (never finds anything), `fixed` (same gain on every track) and `equal`
(every track at one loudness). `--split`: `tune` (48 songs), `held` (100 songs, only
ever reported), `other` (songs built differently, see `other.py`).

## The songs

`generate.py`: eight styles, 62 to 160 bpm, 5 to 40 tracks, sparse to dense, 4/4 and
some 3/4, missing voice, drums or bass, names in four languages, numbered, file-like
and sometimes wrong, sections that differ, half of the songs without section marks.
Sources are synthesised or openly licensed recordings (`fetch.py` lists them; no
non-commercial set, nothing of a user's). 30% of songs have nothing wrong.

Planted faults: a track 4 to 8 dB outside its range, a voice or lead 8 to 12 dB down
in one chorus, a bass 9 to 12 dB up below 110 Hz, a resonance, harshness, S bursts, a
wide low end, pumping.

## The scores (`score.py`)

- **Range.** Per track and section, the reference loudness ± the track's tolerance
  (2.5 to 5 LU). One gain for the whole song is fitted first, so overall level never
  counts. A song's **distance** is the mean excess over tracks, in LU.
- **Clearly nearer:** distance down by at least 40% and at least 0.1 LU. Counted over
  songs with a level, section or masking fault.
- **Named:** the claim names the right track, the right kind and direction, the right
  section, and for tone faults a frequency within half an octave.
- **False alarm:** a claim matching no fault. A level claim that is true of the audio
  (the track really is outside its range that way) is not one.
- **Harm:** how far a healthy track is pushed further out; for tone, the largest
  third-octave change a tool made to a healthy track.
- **No moves:** songs with nothing wrong that get no operation at all.

Numbers from a generator written by the same hand as the rules are an upper bound;
the `other` songs are there to show the gap.

**The reference balance is a table written by hand** (`generate.py`). A good score
shows that the tool matches that table, not that people would mix the song that way.

## Third set

`generate3.py` (seeds 40000 to 40099, `--split third`) builds 100 songs on sources
neither the rules nor the model have met (`fetch3.py`), frozen in `frozen3.json`
before any tool heard them. One score on it counts.

## Real songs

`real.py` scores the tool on 18 real finished mixes (`real.json`: songs, licences,
attribution and sources; the audio is not committed). The released balance is the
reference. It has its own table and no bar. It judges the two jobs apart: the check of
a balanced mix (originals left alone, planted faults) and the first balance that is
asked for (from stems at one loudness, and with `--raw` as recorded). No model is
trained on these songs. The check's limits were set on the nine AlbumDB ones, so only
the other nine are a test of them.
