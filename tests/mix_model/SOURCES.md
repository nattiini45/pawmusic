# What the mix model and the second yardstick were made from

Only CC0, CC BY, public-domain and generated material. Each licence was read at
the set's own page or repository on 23 December 2026. Nothing from a
non-commercial or no-derivatives set, no MUSDB or MedleyDB, no model weights
from anyone else. The recordings are fetched by tests/mix_yardstick/fetch.py and
fetch2.py and are never committed.

The sets are split so that no singer, player, drum kit, bass or composer appears
both in the model's training and in the songs it is judged on.

## The model is trained on

| Set | Licence | By | Source |
| --- | --- | --- | --- |
| VocalSet 1.1 (12 of the 20 singers) | CC BY 4.0 | J. Wilkins, P. Seetharaman, A. Wahl, B. Pardo | https://zenodo.org/records/1442513 |
| GuitarSet, microphone (players 00 to 03) | CC BY 4.0 | Q. Xi, R. Bittner, J. Pauwels, X. Ye, J. P. Bello | https://zenodo.org/records/3371780 |
| TinySOL 6.0 | CC BY 4.0 | C.-E. Cella, D. Ghisi, V. Lostanlen, F. Lévy, J. Fineberg, Y. Maresz (recorded at Ircam) | https://zenodo.org/records/3685367 |
| Salamander Grand Piano V3 | CC BY 3.0 | Alexander Holm | https://github.com/sfzinstruments/SalamanderGrandPiano |
| Virtuosity Drums | CC0 1.0 | Versilian Studios, Karoryfer Samples | https://github.com/sfzinstruments/virtuosity_drums |
| Gogodze Phu Vol. II | CC0 1.0 | Karoryfer Samples | https://github.com/sfzinstruments/karoryfer.gogodze-phu-vol-ii |
| Growlybass, Swagbass, Pastabass | CC0 1.0 | Karoryfer Samples | https://github.com/sfzinstruments |
| Groove MIDI Dataset (drummers 1, 2, 3, 5), MIDI only | CC BY 4.0 | Google (J. Gillick, A. Roberts, J. Engel, D. Eck, D. Bamman) | https://magenta.tensorflow.org/datasets/groove |
| OpenScore String Quartets (three composers in five) | CC0 1.0 | OpenScore | https://github.com/OpenScore/StringQuartets |
| Synthesised parts, production colouring and planted faults | generated | this repository | tests/mix_yardstick/generate2.py |

## Only the songs that judge it use

The other VocalSet singers, GuitarSet players, Groove MIDI drummers and quartet
composers are held out. The following additional instruments are used only for
evaluation. Selected samples are mixed into synthetic test scenes and measured.
No instruments or recordings from these test sets are included with the model.

| Set | Licence | By | Source |
| --- | --- | --- | --- |
| VSCO 2 Community Edition | CC0 1.0 | Versilian Studios | [VSCO CE](https://github.com/sgossner/VSCO-2-CE) |
| DrumGizmo MuldjordKit v1.0 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Lars Muldjord, SFZ mapping and FLAC conversion by kinwie | [SFZ port](https://github.com/sfzinstruments/DrumGizmo.MuldjordKit/tree/fc165714974aa843125ce88597f341b31376e1d5) |
| Big Rusty Drums | CC0 1.0 | Karoryfer Samples | [Big Rusty Drums](https://github.com/sfzinstruments/karoryfer.big-rusty-drums/tree/f07ce00df34a46b6b08375be56fe116cf15782bc) |
| Fashionbass, Black and Blue Basses | CC0 1.0 | Karoryfer Samples | [Fashionbass](https://github.com/sfzinstruments/karoryfer.fashionbass/tree/0703973b300a6bacb837602be9b588ab64732a72), [Black and Blue Basses](https://github.com/sfzinstruments/karoryfer.black-and-blue-basses/tree/6e7d674cdb41be7a54dbccb15472401ad01099b9) |

See the [training and calibration notice](../../integrations/minimax-code/NOTICE.md)
and the terms for [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/),
[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) and
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).

## Looked at and left out

NSynth, Slakh2100 and AAM are published as CC BY 4.0, but their audio is played
by commercial sample libraries whose own terms the label may not cover; Slakh is
also rendered from MIDI of songs under copyright.

The CC0 and CC BY clips of FSD50K were not used: the sets above already cover
the jobs, and its licence differs from clip to clip.

## Only the third set, frozen before any result on it

Neither the model nor the rules had met any of these (fetch3.py pins each one).

| Set | Licence | By | Source |
| --- | --- | --- | --- |
| Naked Drums | CC BY 4.0 | Wilkinson Audio (SFZ port by kinwie) | https://github.com/sfzinstruments/WilkinsonAudio.NakedDrums |
| SM Drums | public domain (as its SFZ Instruments page states) | Scott McLean, Tod Stillwell, Suleiman Ali | https://github.com/sfzinstruments/SMDrums |
| Meta Electric Bass | CC0 1.0 | Meta Creative Audio | https://github.com/facebookincubator/Meta-open-sound |
| Versilian Community Sample Library (percussion, piano, recorders, saxophone) | CC0 1.0 | Versilian Studios and contributors | https://github.com/sgossner/VCSL |
| Vocadito | CC BY 4.0 | R. Bittner, K. Pasalo, J. J. Bosch, G. Meseguer Brocal, D. Rubinstein | https://zenodo.org/records/5578807 |
| Five guitar dataset | CC BY 4.0 | Eduard Vergés Franch | https://zenodo.org/records/4988354 |
| OpenScore Lieder (ten scores) | CC0 1.0 | OpenScore | https://github.com/OpenScore/Lieder |
| Synthesiser engines and drum patterns of this set | generated | this repository | tests/mix_yardstick/generate3.py |

Its strings and brass are synthesised: the recordings found for them are free to
use but carry neither CC0, CC BY nor a public-domain dedication.
