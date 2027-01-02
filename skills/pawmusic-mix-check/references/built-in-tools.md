# Choose a built-in processor

Review the [engine catalogue](../../../engine/tools.json) for the current names and ranges. Test the bypassed path first, then switch on one tool. If the issue is momentary use localized automation. If it follows every attack compare envelope control with a change to the source performance. Verify output gain and watch for latency at parallel joins.

## Effect Machines (shelf)

Start with PawMusic's built-in Effect Machines (`studio_action` `get.shelf` and `shelf.add`, or `tools.edit` with `op: "machine"`) before hand-wiring multi-stage chains or requesting external VST3/SFZ installs. Each machine drives ordinary `paw:*` tools underneath so individual stages stay editable:

- `drums`: `hard-hits`, `big-low-hits`, `tight-and-dry`, `squashed-flat`, `clipped-and-dirty`, `pumping-room`, `close-and-even`, `live-room`, `big-hall`, `old-cassette`, `dusty-record`, `small-radio`
- `guitar`: `clean-dry`/`roomy`/`wide`, `crunch-dry`/`roomy`/`wide`, `lead-dry`/`roomy`/`wide`, `ambient-dry`/`roomy`/`wide`
- `bass`: `bright-scooped-fingers`, `vintage-thump`, `forward-fingers`, `glassy-clean`, `natural-clean`, `nasal-honk`, `clanky-drive`, `warm-valve-drive`, `rock-grind`, `tight-short-sub`, `deep-dub`, `buzzy-sub`
- `keys`: `upright`, `bright`, `soft`, `close`, `concert`, `vintage`, `shimmer`, `barky`, `phased`
- `synth`: `warm`, `wide`, `dark`, `clean`, `grit`, `echo`, `wobble`, `drift`, `acid`, `swirl`
- `vocal`: `clear-and-close`, `soft-and-gentle`, `open-and-airy`, `bright-and-up-front`, `wide-double`, `bouncing-echo`, `warm-and-close`, `warm-with-grit`, `dark-hall`, `telephone-line`, `old-radio`, `megaphone`
- `vibrance`: `punch`, `shine`, `warm`
- `space`: `room`, `room-tight`, `room-live`, `hall`, `hall-long`, `plate`, `plate-dark`, `chamber`, `chamber-wet`, `echo`, `echo-slap`, `echo-quarter`
- `movement`: `chorus`, `chorus-soft`, `chorus-deep`, `phaser`, `phaser-fast`, `flanger`, `flanger-jet`, `tremolo`, `tremolo-chop`, `auto-pan`, `auto-pan-fast`, `doubler`
- `master-machine` (master only): `clean`, `bright`, `wide`, `warm`, `vintage`, `punch`, `weight`, `dense`

Note on render speed: cross-track keys (`duck` / `paw:room` / keyed `paw:comp`) linking tracks that carry tool latency (such as `paw:amp`) and active return `sends` force a single-pass whole-graph render instead of per-track caching. During fast iteration, prefer EQ carving or gain automation on latency-bearing tracks with sends.

## Agent catalogue

The following entries use the exact identifiers and descriptions from the [mixing tools](../../../integrations/minimax-code/miniapp/node/mix_tools.py).

```text
- `paw:trim`: Turns the channel up or down, or ducks it. It can lower it while another one plays.
- `paw:eq`: Shapes tone with bands that can follow the level.
- `paw:comp`: Evens loud and quiet, or ducks under another track.
- `paw:multiband`: Compresses up to six frequency ranges apart.
- `paw:gate`: Lowers what is under a threshold.
- `paw:strip`: EQ and dynamics in one channel.
- `paw:drive`: Harmonics for warmth, edge or dirt. For a guitar or bass amp sound use amp or bassamp; for a tape machine's colour use tape.
- `paw:reverb`: Puts the sound in a room you can shape. For a given cabinet or room response use cabinet; for repeats heard apart use delay.
- `paw:delay`: Repeats the sound in time, as echoes. For space without separate repeats use reverb; to thicken use chorus.
- `paw:limit`: Keeps the peaks under a ceiling.
- `paw:room`: Lowers this only where it covers a lead. It acts in the ranges and moments where this channel covers a lead heard on its key, such as backing under a voice. To duck the whole channel use trim or comp with a key.
- `paw:clip`: Shaves peaks before the limiter, for loudness. It gives loudness with less pumping. To only hold a ceiling use limit.
- `paw:tape`: A tape machine's colour and wear. Soft saturation, a low bump, less top, hiss or pitch wander if wanted. For plain harmonics use drive; for a worn radio or cassette sound use media.
- `paw:dither`: Last step on the master before fewer bits. It is not a tool to mix with.
- `paw:low`: Shapes the low end of a bass, bus or master. Level, punch, tail, harmonics for small speakers, mono below a frequency. For one booming note use an eq band.
- `paw:width`: Makes a sound wider or narrower. Overall or by range; it keeps the bass in the middle and gives a mono sound sides. For left and right delay or polarity use strip.
- `paw:smooth`: Tames harsh or ringing spots while they stick out. It can also pull the tone toward a target. For sharp s and t in a voice use deess; for a fixed change of tone use eq.
- `paw:deess`: Turns down sharp s, sh and t sounds in a voice. They are judged against the voice around them. For harshness that is not a consonant use smooth or a moving eq band.
- `paw:transient`: Raises or lowers each hit and its ring. It works at any level, on things such as drum punch or room tail. To even out loud and quiet use comp.
- `paw:align`: Lines up two recordings of one source. Polarity, a tiny delay, a turn of phase, as for two microphones on one amp. For an echo you hear use delay.
- `paw:breath`: Lowers breaths and pops in a voice. It leaves consonants alone. For noise between phrases use gate.
- `paw:chorus`: Chorus, flanger, phaser or doubler. To thicken or move a sound, in time with the song if asked. For repeats heard apart use delay.
- `paw:ringmod`: Tremolo or ring modulation. Volume moving in time, or metallic tones. For pumping that follows another track use trim or comp with a key.
- `paw:chop`: Stutters and chopped repeats in song time. Gates, reverses and pitched steps too. For an even echo use delay.
- `paw:filter`: A filter that is played, for wahs and sweeps. Swept by hand, by the level of this or another track, or in time. To correct tone use eq.
- `paw:cabinet`: Speaker cabinet or room from an impulse response. Also your own file. Where an amp is needed too use amp or bassamp; for an adjustable space use reverb.
- `paw:media`: Radio, cassette, record or telephone sound. With wear. For warmth without the damage use tape.
- `paw:vocoder`: Lets this track's voice shape another track. A synth or another track: vocoder, formant, talkbox and robot voices. It is meant for a voice.
- `paw:string_detail`: Adds pick and fret noise to a plucked part. Pick contact, fret movement and string reflection, for a string part that sounds too clean. It makes no notes of its own.
- `paw:amp`: Guitar amp and speaker for a dry or clean guitar. Good for: voice 'clean glass' (sparkling arpeggios, start gain 4), 'clean warm' (soft strumming, 2.5), 'crunch mid' (rhythm that cuts through, 4), 'crunch open' (loose rock strumming, 3), 'high thick' (heavy chords and long leads, 5), 'high tight' (fast muted riffs, 5). Not for: a sound that already went through an amp or cabinet, acoustic guitar, keys that should stay clean (for a little dirt use paw:drive). Gain does not make strings ring longer than the part plays them.
- `paw:bassamp`: Bass amp and speaker for a dry or clean bass. Good for: voice 'round' (warm fingered lines under a mix, start gain 5), 'grit' (picked or driving bass that must be heard on small speakers, 6). Not for: a synth sub, a bass that is already amped, or 'grit' where the bass carries the low end alone.
```
