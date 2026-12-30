# Notice for the pawmusic Studio plug-in package

This package is distributed under the MIT licence in `LICENSE`. That licence covers the source
code in this package: the page, the Node server, the MCP server, the Python bridge and the skill.

The icon in `icon.png` and texture in `miniapp/client/grain.png` are original generated
artwork under the same MIT licence. The drawing code lives in `Tools/studio_art.mjs`
in the source repository.

Separate terms apply to the following materials.

- **UI SDK in `miniapp/client/vendor/ui-sdk/`.** The browser build of `@ui-sdk/web` and
  `@ui-sdk/core` 0.1.0-beta.26, unchanged, Copyright 2026 Vercel, Inc., under the Apache License,
  Version 2.0 (Apache-2.0). Its licence text is `miniapp/client/vendor/ui-sdk/LICENSE`. Upstream ships no
  NOTICE file.
- **Third-party components, sample banks, instruments, model weights and recordings** named in
  the repository's `THIRD_PARTY.md`. Those keep their own terms. This includes whisper.cpp (MIT)
  and a Whisper model (MIT), which the engine downloads only when someone asks for the words of a
  take and confirms the size; neither is part of this package.

## The mix model

`miniapp/node/mix_model.npz` is pawmusic's own small model for a track's job and for tone faults. No
model or weights from anyone else went into it. It was trained on generated material and on these
openly licensed recordings and scores, which were measured, mixed and degraded for training and are
not part of this package:

- VocalSet 1.1 by J. Wilkins, P. Seetharaman, A. Wahl and B. Pardo,
  <https://zenodo.org/records/1442513>, CC BY 4.0.
- GuitarSet by Q. Xi, R. Bittner, J. Pauwels, X. Ye and J. P. Bello,
  <https://zenodo.org/records/3371780>, CC BY 4.0.
- TinySOL 6.0 by C.-E. Cella, D. Ghisi, V. Lostanlen, F. Lévy, J. Fineberg and Y. Maresz (recorded at
  Ircam), <https://zenodo.org/records/3685367>, CC BY 4.0.
- Salamander Grand Piano V3 by Alexander Holm,
  <https://github.com/sfzinstruments/SalamanderGrandPiano>, CC BY 3.0.
- Groove MIDI Dataset by J. Gillick, A. Roberts, J. Engel, D. Eck and D. Bamman (Google),
  <https://magenta.tensorflow.org/datasets/groove>, CC BY 4.0.
- Virtuosity Drums (Versilian Studios, Karoryfer Samples); Gogodze Phu Vol. II, Growlybass, Swagbass
  and Pastabass (Karoryfer Samples); OpenScore String Quartets: CC0 1.0.

The limits by which the mix check names a level fault were read off nine songs of AlbumDB by Thomas
McKenzie, Eloi Moliner Juanpere and Alec Wright (album "Extraordinary" by Tom McKenzie),
<https://zenodo.org/records/19683001>, CC BY 4.0. No audio of them is part of this package.

CC BY 4.0: <https://creativecommons.org/licenses/by/4.0/>. CC BY 3.0:
<https://creativecommons.org/licenses/by/3.0/>.

The engine and this plug-in are maintained in the same repository. Installing the plug-in
alone does not install the checkout, engine or sample library.
