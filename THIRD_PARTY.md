# Third-party material and distribution boundaries

Original software and documentation use the [MIT licence](LICENSE). Keep the licences and notices of every third-party component with it. For sample-level credits, modifications and sources see the [Studio notice](licences/studio/NOTICE.md). Source headers and individual licence files govern their respective components.

| Component | Role and provenance |
| --- | --- |
| [LMMS 1.2.2](https://github.com/LMMS/lmms/releases/tag/v1.2.2) | Downloaded Windows mixer and offline renderer. [Core GPL-2.0-or-later](https://github.com/LMMS/lmms/blob/v1.2.2/src/core/main.cpp#L9-L12). Plug-ins and content have separate notices. The upstream installer stays external. Fresh installs omit the factory samples, presets and projects. The Studio mixer works with printed stems. |
| [sfizz 1.2.3](https://github.com/sfztools/sfizz/releases/tag/1.2.3) | Downloaded SFZ playback library. [BSD-2-Clause](https://github.com/sfztools/sfizz/blob/1.2.3/LICENSE). Keep dependency notices from its distribution. |
| [FreePats](https://freepats.zenvoid.org/) | Upright Piano KW, Spanish Classical Guitar and FSBS electric guitar direct. Copper builds its bank from the direct samples. See the bank notices, including `Copper/Licenses/FreePats.txt`. |
| [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) | Selected orchestral samples and maps; `VSCO-CE/LICENSE` (CC0). Not the full library. |
| [Meta Open Sound](https://github.com/facebookincubator/Meta-open-sound) | Meta Nylon Guitar: 348 recordings, six strings, one fingered and two picked touches; `Guitar/Meta-Nylon-Guitar/LICENSE` (CC0 1.0). Cedar builds its bank from them. |
| [FreePats Finger Bass YR and Picked Bass YR](https://freepats.zenvoid.org/) | Yamaha RBX samples by Andrea Biasior, version 2019-09-30; `Bass/FreePats-ElectricBass-YR/LICENSE.txt` (CC0 1.0). Walnut builds its bank from them. |
| [VCSL](https://github.com/sgossner/VCSL) | Baroque tenor recorder, sustains; `Willow/Source/Recorder/provenance.json` records the commit and every file (CC0 1.0). One of Willow's bodies. |
| VSCO 2 CE flute and strings | Flute without vibrato for Willow (`Willow/Source/Flute`, `Willow/Source/LICENSE`), section strings for Maple (`VSCO-CE/Strings`); CC0 1.0. |
| [Shinyguitar](https://github.com/sfzinstruments/karoryfer.shinyguitar/tree/57243cca85277dbcc120ce17c6178032f93c80f3) | Karoryfer Lecolds, archtop, magnetic pickup only (CC0 1.0). Breaker uses recorded notes only. Per-file digests in `plugins/Breaker/samples.json`; retain the upstream LICENSE with the local bank. |
| [Swagbass](https://github.com/sfzinstruments/karoryfer.swagbass/tree/9d10fcae71af1975988ddecd5af1c95d372c7355) | Karoryfer Lecolds, Ibanez BTB-400QM, neck pickup only (CC0 1.0). Axle uses recorded notes only. Per-file digests in `plugins/Axle/samples.json`; retain the upstream LICENSE with the local bank. |
| [SFX Kit](https://github.com/wyzowl/sfx-kit/tree/92780e7ab0cdfb557497a988089c47f46e8c7412) | Wyzowl, CC0 1.0 sound effects. Optional external data only; the local catalogue helper checks the LF-normalized manifest and individual WAV hashes. |
| [Ixox Flute](https://github.com/sfzinstruments/Ixox.Flute/tree/0cc54468bb0d2d9b32921958585caad65ba8df21) | Xavier Hosxe; SFZ/FLAC conversion by kinwie. [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The source pack carries the [credited selection](licences/studio/NOTICE.md) and full licence text. |
| [DPF](https://github.com/DISTRHO/DPF) | Instrument framework. Keep its LICENSE and LICENSING.md, including the format-specific guidance. |
| [Airwindows Cabs](https://github.com/airwindows/airwindows) | Cabinet source used by the Copper bank builder. Notice below. |
| [Dragonfly 3.2.10](https://github.com/michaelwillis/dragonfly-reverb/releases/tag/3.2.10) | Downloaded [Room](https://github.com/michaelwillis/dragonfly-reverb/blob/3.2.10/plugins/dragonfly-room-reverb/Plugin.cpp#L5-L7) and [Hall](https://github.com/michaelwillis/dragonfly-reverb/blob/3.2.10/plugins/dragonfly-hall-reverb/Plugin.cpp#L6-L8) VST3 effects. Both headers specify GPL-3.0-or-later. |
| [Valhalla Supermassive](https://valhalladsp.com/shop/reverb/valhalla-supermassive/) | Proprietary external effect. Users supply their own installation. The setup and distribution contain no copy or downloader. |
| [UI SDK 0.1.0-beta.26](https://github.com/vercel-labs/ui) | Vercel, Inc. Browser build of `@ui-sdk/web`, which includes `@ui-sdk/core`, copied unchanged into the Studio plug-in at `integrations/minimax-code/miniapp/client/vendor/ui-sdk/browser/`. Apache-2.0; the licence text, tarball digests and per-file digests sit beside it. Upstream ships no NOTICE file. The plug-in's MIT licence does not extend to it. |
| [VST 3 SDK 3.8.1](https://github.com/steinbergmedia/vst3sdk/tree/v3.8.1_build_84) | Steinberg's interface headers and `coreiids.cpp`, copied unchanged into `Tools/pawhost/vst3/` for pawmusic's own plug-in host. MIT; the licence text sits beside them and in `Tools/pawhost/iids.cpp`. VST is a registered trademark of Steinberg Media Technologies GmbH; the licence does not grant it. |
| [ziglang 0.17.1](https://pypi.org/project/ziglang/0.17.1/) | Zig's C++ compiler as a pinned package, used to build the plug-in host and the built-in effects on the machine that runs them. MIT; the runtime libraries it links in (libc++, mingw-w64) carry their own notices inside the package. What it builds is not redistributed, except `engine/classic-fx.wasm` (below). |
| Python packages | [Pinned versions](requirements.txt) include [wasmtime 51.0.0](https://github.com/bytecodealliance/wasmtime-py) (Apache-2.0 WITH LLVM-exception) to run the sound core. Package metadata and notices are installed with the environment. |
| [FFmpeg](https://ffmpeg.org/) | Installed by the user and run as a separate program; not in Git, not downloaded by setup, not redistributed. The `MP3Compressor` effect uses its [LAME](https://lame.sourceforge.io/) encoder (`libmp3lame`, LGPL) and `PitchShift` its [Rubber Band](https://breakfastquay.com/rubberband/) filter (`rubberband`, GPL-2.0-or-later). A build with Rubber Band is [GPL as a whole](https://ffmpeg.org/legal.html). |
| [libm 0.2.15](https://github.com/rust-lang/compiler-builtins/tree/master/libm) | Maths functions compiled into `engine/paw-core.wasm`, so Live and renders compute the same values. MIT; the Rust project's notice and musl's notice apply. |
| [wasi-libc](https://github.com/WebAssembly/wasi-libc) and [libc++](https://libcxx.llvm.org/), as ziglang 0.17.1 ships them | C and C++ runtime code compiled into `engine/classic-fx.wasm`, the older effects as Studio's Live mix runs them. wasi-libc is Apache-2.0 WITH LLVM-exception, Apache-2.0 or MIT, with parts from musl (MIT) and others under their own notices; libc++ is Apache-2.0 WITH LLVM-exception. |

## Scope and optional model integrations

Any MIT grant for pawmusic applies only to original material covered by that grant. It cannot grant rights in third-party source, binaries, assets, model weights, training material or recordings. This inventory makes no compatibility or redistribution determination. Verify the terms for the actual versions, intended use and delivery method before distributing anything.

[studio.lock.json](studio.lock.json) records the Windows downloads. The Studio plugin contains the front end, connector and catalogue. Model entries are integration settings. The package contains no third-party model weights. Its one weights file, `miniapp/node/mix_model.npz`, is pawmusic's own small mix model; what it was trained on, with the attributions those sets ask for, is in [tests/mix_model/SOURCES.md](tests/mix_model/SOURCES.md) and the package's `NOTICE.md`. The following terms are for the named upstreams. Where pawmusic accepts an external command or an unpinned install, check the exact revision selected by the operator.

| Integration | Source and installation boundary |
| --- | --- |
| Spleeter | Separately installed [2.4.2](https://pypi.org/project/spleeter/2.4.2/) and local official five-stem checkpoint. The [authors, page 3](https://joss.theoj.org/papers/10.21105/joss.02154.pdf#page=3) describe code and pretrained models as [MIT](https://github.com/deezer/spleeter/blob/master/LICENSE). The operator supplies the checkpoint. |
| SonicMaster | External command, unpinned. [Code](https://github.com/AMAAI-Lab/SonicMaster) and [checkpoint](https://huggingface.co/amaai-lab/SonicMaster) carry Apache-2.0. [FLAN-T5 Large](https://huggingface.co/google/flan-t5-large) carries Apache-2.0 separately. Its [VAE dependency](https://github.com/AMAAI-Lab/SonicMaster/blob/main/inference_fullsong.py#L139) comes from gated [Stable Audio Open 1.0](https://huggingface.co/stabilityai/stable-audio-open-1.0). Review and accept the [Stability AI Community License](https://huggingface.co/stabilityai/stable-audio-open-1.0/blob/main/LICENSE.md) separately, including commercial registration, revenue and distribution conditions. |
| Basic Pitch | Optional worker install, unpinned. [Spotify Basic Pitch](https://github.com/spotify/basic-pitch/blob/main/LICENSE) is Apache-2.0. [0.4.0](https://pypi.org/project/basic-pitch/0.4.0/) is a reference release. Verify the ICASSP 2022 model and backend installed with your chosen package. |
| whisper.cpp | Optional, for the words of a sung take. Downloaded only after a person or their agent confirms the size: official build [b5907](https://github.com/ggml-org/whisper.cpp/releases/tag/b5907) (one build-file commit short of 1.9.6) for Windows x64 or Linux x64, checked by SHA-256 ([Tools/words.py](Tools/words.py)). [MIT](https://github.com/ggml-org/whisper.cpp/blob/b5907/LICENSE), copyright The ggml authors. The Windows build also needs Microsoft's Visual C++ runtime, which is not downloaded. It is run as a separate program; nothing it reads leaves the computer. |
| Whisper models | Optional, same confirmation and check. `ggml-small-q5_1.bin` or `ggml-large-v3-turbo-q5_0.bin` from [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp) at revision `5359861c739e955e79d9a303bcbc70fb988958b1`; that model card says MIT. They are conversions of OpenAI's Whisper, whose [code and weights are MIT](https://github.com/openai/whisper#license) (the Hugging Face card of openai/whisper-small says Apache-2.0). |
| Note check | Optional, downloaded only after a person or their agent confirms the size: the [ONNX Runtime 1.32.0](https://pypi.org/project/onnxruntime/1.32.0/) wheel for Windows x64 or Linux x64 with Python 3.12 ([MIT](https://github.com/microsoft/onnxruntime/blob/v1.32.0/LICENSE), copyright Microsoft Corporation) and the ICASSP 2022 model of [Spotify Basic Pitch](https://github.com/spotify/basic-pitch/tree/fa5997af0a8210982619003269994a1be25eddf3) ([Apache-2.0](https://github.com/spotify/basic-pitch/blob/fa5997af0a8210982619003269994a1be25eddf3/LICENSE), copyright 2022 Spotify AB), both checked by SHA-256 ([Tools/note_check.py](Tools/note_check.py)). The Windows build also needs Microsoft's Visual C++ runtime, which is not downloaded. `Tools/note_check_model.npz` is pawmusic's own, trained only on sounds that [Tools/note_check_train.py](Tools/note_check_train.py) synthesises. Nothing it reads leaves the computer. |
| ACE-Step 1.5 | Optional worker checkout and model downloads. The [code](https://github.com/ACE-Music/ACE-Step-1.5), [Base](https://huggingface.co/ACE-Music/acestep-v15-base), [XL Base](https://huggingface.co/ACE-Music/acestep-v15-xl-base), [0.6B LM](https://huggingface.co/ACE-Music/acestep-5Hz-lm-0.6B) and [1.7B LM](https://huggingface.co/ACE-Music/Ace-Step1.5/tree/main/acestep-5Hz-lm-1.7B) identify MIT. The catalogue does not freeze these downloads. |
| ACE Music V1 Flash | Manual Studio setup. The separate model workflow records [v0.5.0 code](https://github.com/ACE-Music/ACE-Music-V1-Flash/blob/v0.5.0/LICENSE) under Apache-2.0. The [weight licence](https://huggingface.co/ACE-Music/ACE-Music-V1-Flash/blob/main/LICENSE) has commercial and service restrictions. Review section 4 independently of revenue thresholds. |
| YuE2 | The catalogue describes [3B GGUF](https://huggingface.co/Serveurperso/YuE2-GGUF), CC BY-NC 4.0. The model workflow instead references [FTW 4.6B](https://huggingface.co/goldhub/YuE2-RS-FTW-4.6B), CC BY-NC-SA 4.0, and [VAE x3](https://huggingface.co/goldhub/YuE2-VAE-RS-x3), CC BY-NC 4.0. Keep these out of commercial workflows absent separate rights. |
| Moonbeam and NotaGen | Optional owner-configured commands. The [Moonbeam MIDI model](https://huggingface.co/guozixunnicolas/moonbeam-midi-foundation-model) identifies Apache-2.0. [NotaGen code](https://github.com/danielchen26/notagen/blob/main/LICENSE) and [model card](https://huggingface.co/ElectricAlexis/NotaGen) identify MIT. The actual command, runtime and weights are unpinned. |

The [model manifest](workflows/open-weight-models/models.json) identifies optional external inputs. Its hashes describe expected files. The [exercise](workflows/open-weight-models/README.md) verifies a newly authored instrumental fixture and its MIDI conversion only.

## Portable studio release

[Windows setup](STUDIO.md) downloads upstream packages and DPF directly. Five Studio packs are defined by [studio.lock.json](studio.lock.json). Each contains a `Notices` directory. The instruments and sound revisions carry framework, compiler runtime and input notices beside their plug-ins.

- `banks` and `acoustic`: the CC0 FreePats, VSCO 2 CE, Meta and VCSL selections above. Source folders retain their licence texts; see [source commits and upstream downloads](sources.json).
- `sources`: Shinyguitar and Swagbass pickup recordings (CC0; flattened filenames); **Ixox Flute by Xavier Hosxe, SFZ/FLAC conversion by kinwie**, [source](https://github.com/sfzinstruments/Ixox.Flute/tree/0cc54468bb0d2d9b32921958585caad65ba8df21), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Text line endings normalized to LF; media unchanged. Keep `Sources/Ixox/README.md` and `LICENSE`. No Ixox data embedded in the plugins.
- `instruments` and `sound-3` use CC0 inputs or procedural tables. Their [notices](licences/studio/NOTICE.md) include DPF, Airwindows and runtime credits. The CC BY flute is provided separately in `sources`.

See [reproducible assets](ASSETS.md) for the numerical models, executable WebAssembly components, credits and generated illustrations.

## Airwindows

MIT License

Copyright (c) 2018 Chris Johnson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## DPF

Copyright (C) 2012-2025 Filipe Coelho <falktx@falktx.com>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
