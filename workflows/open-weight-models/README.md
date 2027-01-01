# Instrumental exercise and optional local trials

The eight-bar interval exercise is original material for pawmusic. It tests note starts, varying durations, octave changes and rests at 96 BPM. Exercise.abc is the source. Exercise.mid and exercise-proof.json are generated using the project's own MIDI commands. The proof covers MIDI conversion and validation only. No model output or listening result is claimed.

From the repository root with its Python dependencies installed, run

    python -B workflows/open-weight-models/exercise.py
    python -B tests/workflow.py
    python -B workflows/open-weight-models/render.py

These commands run offline. The last one lists the selected trials. Each pair shares a prompt and a seed. Use exercise.py --write after intentionally editing the fixture and review the new checksum list.

## Separate operator-supplied runtimes

Neither the exercise nor Studio setup installs a generator, fetches weights, accepts licences or starts a paid service. The optional CLI adapters target the revisions listed in models.json. The labels A and Y choose independent tools.

- **A** uses ACE Music V1 Flash (`models.json` pins `v0.5.0`, which supports native `--abc` / `--score-format midi|abc|musicxml`, `acemusic score`, `acemusic separate`, and score tempo/key/metre adherence). Check the [releases page](https://github.com/ACE-Music/ACE-Music-V1-Flash/releases) or `acemusic update` for newer releases before provisioning a runtime. Its [model terms](https://huggingface.co/ACE-Music/ACE-Music-V1-Flash/blob/main/LICENSE) include commercial and service restrictions distinct from the program licence.
- **Y** uses [YuE2 FTW](https://huggingface.co/goldhub/YuE2-RS-FTW-4.6B) under CC BY-NC-SA 4.0 and the [VAE](https://huggingface.co/goldhub/YuE2-VAE-RS-x3) under CC BY-NC 4.0. Keep them out of commercial work without separate rights.

Only run a trusted, locally provisioned installation that you are entitled to use. Check executable provenance independently. setup.py checks the local layout and the two Y data hashes. It cannot certify the external application or the A weights. External programs may have their own network and service behaviour.

Set PAWMUSIC_AUDITION_DIR to the designated runtime folder and PAWMUSIC_OUT_DIR to a separate empty output folder. Inspect the trial list and review the applicable licences. Only then can an operator explicitly select a family and request local execution with the --run-local flag. For example, render.py --model A A01 lists one trial. Running with --run-local executes an external tool and may incur costs. Use the notebook for offline validation in a user-provided checkout.
