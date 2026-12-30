# Assets in pawmusic

[assets.json](assets.json) lists the eight binary files tracked here with their exact sizes, SHA-256 digests, build recipes and credits. The [MIT licence](LICENSE) covers original code, the original exercise, generated graphics and synthetic test data. Upstream code, recordings, datasets and runtime components keep their own terms. See [third-party credits](THIRD_PARTY.md) and the [plug-in notice](integrations/minimax-code/NOTICE.md).

## Checking the source

Use a fresh checkout. Install the [pinned Python dependencies](requirements.txt) with Python 3.12. The reference build uses Linux x86-64, Rust 1.99.0 and the `wasm32-unknown-unknown` target, ziglang 0.17.1 and Node 22 or newer. Run from the repository root.

```sh
python -B tests/asset_provenance.py
python -B engine/build.py --check
python -B Tools/classic/build_wasm.py --check
node Tools/studio_art.mjs
python -B workflows/open-weight-models/exercise.py
python -B tests/core_precision.py
python -B tests/portable_release.py
```

- **Sound core.** [The Rust sources](engine/core/) build `engine/paw-core.wasm` and its interface records. Use the locked libm version. The byte comparison uses the reference host. Host-dependent compiler paths in diagnostic data can change a build on another OS. Preserve the committed sound checks and investigate any difference before updating an artifact.
- **Classic effects.** [The classic builder](Tools/classic/build_wasm.py) compiles `engine/classic-fx.wasm`. Keep the [Rust, libm, Zig, WASI and C++ notices](licences/wasm/) with the two WebAssembly files.
- **Artwork.** [The drawing program](Tools/studio_art.mjs) generates the plug-in icon and client grain texture from geometry and a repeatable noise sequence. It uses no photograph or third-party image. Its default mode checks the files. Use `--write` only to generate them in a development copy.
- **Exercise.** [Exercise.abc](workflows/open-weight-models/Exercise.abc) is an original eight-bar instrumental exercise. [The proof](workflows/open-weight-models/exercise-proof.json) covers the conversion to MIDI, timing and note checks through `Tools/paw.py`. It makes no claim about external model audio.
- **Precision reference.** `tests/precision_reference.npz` holds 11 synthetic signal tests, each sampled every 97th frame plus one peak value. All 22 arrays and the archive were reproduced using the corresponding double-precision implementation. Its SHA-256 was `d4d14b4f617a7368743019cd8439a057b9015ce35fb2a1f89ebad5d8e41bb137`. That earlier executable is outside this distribution. [The regression test](tests/core_precision.py) compares current output against the fixed reference. Generating new expectations from the implementation being tested would invalidate the comparison.

## Note Check

[The training program](Tools/note_check_train.py) synthesizes all parts from seeded oscillators, transients, filtered noise and envelopes. No recordings, third-party compositions or user projects enter the training set. It generates 90 examples for each of guitar, bass, keys and melody. The separate evaluation uses seeds 30000 to 30029 for each instrument. Half of those examples contain the isolated part and half include other synthesized instruments.

The detector measures each example with signal processing and the external [Spotify Basic Pitch](https://github.com/spotify/basic-pitch/blob/fa5997af0a8210982619003269994a1be25eddf3/LICENSE) ONNX model, under Apache-2.0. [Note Check](Tools/note_check.py) pins the model and [ONNX Runtime](https://github.com/microsoft/onnxruntime/blob/main/LICENSE) 1.32.0, under MIT. The optional installer asks for confirmation of the byte count. The repository contains our four fitted gradient-boosted tree ensembles, thresholds and evaluation statistics. The ONNX model and runtime are separate downloads.

After installing that optional runtime, run the real detector on 12 generated notes. Use an unused output path.

```sh
python -B Tools/note_check_probe.py --out note-check-report.json
```

For an independent rebuild start with a clean Studio environment on Linux x86_64 with CPython 3.12 and glibc 2.28 or newer. Use the [training wheel hashes](locks/note-training-linux.txt), one BLAS/OpenMP thread and an empty work folder. The optional training packages are unnecessary for normal Note Check use. The program cross-validates the thresholds, fits 250 trees per instrument and compares the exported scores with the fitted estimator. It prints wall time separately from the model data. Different numerical libraries or CPUs may affect decisions near a threshold. Check both the arrays and the measured verdicts.

```sh
python -m pip install --only-binary=:all: --require-hashes -r locks/note-training-linux.txt
export OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1
python -B Tools/note_check_train.py work/fresh-features --workers 1 --out work/rebuilt-forest.npz
```

## Mix analysis

[The mix model](integrations/minimax-code/miniapp/node/mix_model.py) uses two feed-forward networks on numerical measurements of individual tracks. The plug-in ships 18 arrays, including weights, normalizers and calibration data. The [training code](tests/mix_model/train.py) generates seeded examples from the training split only. [Input credits](tests/mix_model/SOURCES.md) separate training from evaluation. The [plug-in notice](integrations/minimax-code/NOTICE.md) records attribution, transformations and the separate AlbumDB level calibration. The [evaluation catalogue](tests/mix_yardstick/real.json) records titles, attribution and licence links for external evaluation tracks.

For a training run, first supply authorized local copies of the documented input sets in the layout expected by `tests/mix_yardstick/`. Use an empty output folder. The training recipe uses 28,000 generated examples, 500 per chunk, and 40 epochs. It uses seed 1 for the track-role model and seed 2 for the tone model.

```sh
python -B tests/mix_model/train.py make --out work/mix-training --count 28000 --jobs 4
python -B tests/mix_model/train.py fit --data work/mix-training --out work/mix-rebuilt.npz --epochs 40
```

The input recordings and scores are outside this source distribution. Exact training reproduction requires those inputs. The offline source checks inspect all arrays and run inference on synthetic signals. [Mix judgement](tests/mix_judgement.py) tests the analysis rules on generated inputs. Neither check downloads audio.

## Windows Studio

[studio.lock.json](studio.lock.json) pins archive names, sizes, digests and sound revisions. [SHA256SUMS](SHA256SUMS) lists the five pawmusic ZIP files. [sources.json](sources.json) records the source revisions. The [Studio credits](licences/studio/NOTICE.md) identify sample creators, CC BY changes, code and runtime notices. Each pack includes the notices for its contents.

The Windows installer downloads LMMS, sfizz, Dragonfly and DPF separately from their publishers. It extracts only pinned members and checks them against the local locks. No user plug-in, external model, access key, song folder or private download service is required for the portable setup. See [installation and verification](STUDIO.md).
