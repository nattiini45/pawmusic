//! `paw:amp` and `paw:bassamp`: guitar and bass amps with their cabinets. The
//! circuit and every voicing are in `amp_dsp.rs`.
//!
//! The knobs move on every sample. A change of voice starts the new circuit
//! beside the old one, lets it settle unheard for 20 ms and then crosses over
//! in another 20 ms; both have the same delay, so nothing shifts.

use super::amp_dsp::*;
use super::drive::over::{latency, Lane, F2};
use crate::math::round;
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool};

const VOICE: usize = 0;
const GAIN: usize = 1;
const BASS: usize = 2;
const MIDDLE: usize = 3;
const TREBLE: usize = 4;
const PRESENCE: usize = 5;
const CABINET: usize = 6;

const FACTOR: usize = 4;
const SETTLE: usize = 960;
const CROSS: usize = 960;

struct Kind {
    voices: &'static [&'static Voicing],
}

const GUITAR: Kind = Kind { voices: &[&CLEAN_GLASS, &CLEAN_WARM, &CRUNCH_WARM, &CRUNCH_OPEN, &HIGH_THICK, &HIGH_TIGHT] };
const BASS_KIND: Kind = Kind { voices: &[&BASS_ROUND, &BASS_GRIT] };

const GUITAR_VOICES: &[&str] = &["clean glass", "clean warm", "crunch mid", "crunch open", "high thick", "high tight"];
const BASS_VOICES: &[&str] = &["round", "grit"];
const CRUNCH_MID: usize = 2;

const fn knob(name: &'static str, label: &'static str, help: &'static str) -> Control {
    Control::linear(name, label, "", 0.0, 10.0, 5.0, 0.1, help)
}

const fn cabinet() -> Control {
    Control::switch("cabinet", "Cabinet", true, "The speaker and box; off to put a cabinet of your own after the amp.")
}

const GUITAR_CONTROLS: &[Control] = &[
    Control::choice("voice", "Voice", GUITAR_VOICES, CRUNCH_MID, "Clean glass is bright and open, clean warm rounder; crunch mid cuts through from a closed box, crunch open is brighter and gives more; high thick is full distortion for heavy chords and long lead lines, high tight keeps the lows short for fast muted riffs."),
    knob("gain", "Gain", "How hard the stages are driven; more is more distortion and sustain."),
    knob("bass", "Bass", "The lows of the amp's tone network, which pulls on the other two."),
    knob("middle", "Middle", "The mids of the tone network; low is scooped, high is forward."),
    knob("treble", "Treble", "The highs of the tone network."),
    knob("presence", "Presence", "Bite added in the power stage."),
    cabinet(),
];

const BASS_CONTROLS: &[Control] = &[
    Control::choice("voice", "Voice", BASS_VOICES, 0, "Round is warm and full from a fifteen-inch speaker; grit distorts above a low end that stays clean, from ten-inch speakers."),
    knob("gain", "Gain", "How hard the stages are driven; more is more growl."),
    knob("bass", "Bass", "A shelf under 90 Hz; 5 is flat."),
    knob("middle", "Middle", "A wide bell at 550 Hz; 5 is flat."),
    knob("treble", "Treble", "A shelf above 2.8 kHz; 5 is flat."),
    knob("presence", "Presence", "Bite added in the power stage."),
    cabinet(),
];

fn knobs(mut value: impl FnMut(usize) -> f64) -> Knobs {
    Knobs { gain: value(GAIN), bass: value(BASS), middle: value(MIDDLE), treble: value(TREBLE), presence: value(PRESENCE) }
}

struct AmpTool {
    kind: &'static Kind,
    amps: [Amp; 2],
    /// The slot that is heard, and the voice in it.
    live: usize,
    playing: usize,
    /// The voice on its way in and the samples it has run.
    coming: Option<(usize, usize)>,
    want: usize,
    set: Knobs,
    cabinet: bool,
    /// Nothing heard since the last reset: what is asked for applies at once.
    fresh: bool,
}

impl AmpTool {
    fn voice(&mut self, slot: usize, voice: usize) {
        let amp = &mut self.amps[slot];
        amp.revoice(*self.kind.voices[voice]);
        amp.set(self.set);
        amp.cabinet(self.cabinet, true);
    }
}

impl Tool for AmpTool {
    fn latency(&self) -> usize {
        latency(FACTOR)
    }
    fn reset(&mut self) {
        #[cfg(test)]
        if crate::tools::reverb::space::planted::planted(crate::tools::reverb::space::planted::Fault::Leftover) {
            return;
        }
        self.amps[self.live].reset();
        self.coming = None;
        self.fresh = true;
    }
    fn update(&mut self, p: &Params) {
        self.want = (round(p.get(VOICE)).max(0.0) as usize).min(self.kind.voices.len() - 1);
        self.cabinet = p.get(CABINET) >= 0.5;
    }
    fn process(&mut self, io: &mut Io) {
        let end = knobs(|c| io.params.get(c));
        let moving = !self.fresh && knobs(|c| io.params.was(c)) != end;
        if self.fresh {
            self.set = end;
            if self.playing != self.want {
                self.playing = self.want;
                self.voice(self.live, self.want);
            }
            self.amps[self.live].set(end);
            self.amps[self.live].cabinet(self.cabinet, true);
            self.fresh = false;
        }
        let spare = 1 - self.live;
        if self.coming.is_none() && self.want != self.playing {
            self.voice(spare, self.want);
            self.coming = Some((self.want, 0));
        }
        for amp in &mut self.amps {
            amp.cabinet(self.cabinet, false);
        }
        if !moving && self.set != end {
            self.set = end;
            self.amps.iter_mut().for_each(|a| a.set(end));
        }
        for i in 0..io.len() {
            if moving {
                self.set = knobs(|c| io.ramp(c, i));
                self.amps[self.live].set(self.set);
                if self.coming.is_some() {
                    self.amps[1 - self.live].set(self.set);
                }
            }
            let x = F2::new(io.left[i] as f64, io.right[i] as f64);
            let mut y = self.amps[self.live].tick(x);
            if let Some((voice, done)) = self.coming {
                let new = self.amps[1 - self.live].tick(x);
                let done = done + 1;
                if done > SETTLE {
                    y = y + (new - y).times((done - SETTLE) as f64 / CROSS as f64);
                }
                self.coming = Some((voice, done));
                if done == SETTLE + CROSS {
                    self.live = 1 - self.live;
                    self.playing = voice;
                    self.coming = None;
                }
            }
            io.left[i] = y.a() as f32;
            io.right[i] = y.b() as f32;
        }
        #[cfg(test)]
        crate::tools::reverb::space::planted::spoil(io);
    }
}

fn make(kind: &'static Kind, params: &Params) -> Box<dyn Tool> {
    let want = (round(params.get(VOICE)).max(0.0) as usize).min(kind.voices.len() - 1);
    let amp = || Amp::new(*kind.voices[want], FACTOR);
    let mut tool = AmpTool { kind, amps: [amp(), amp()], live: 0, playing: want, coming: None, want, set: Knobs::default(), cabinet: true, fresh: true };
    tool.update(params);
    Box::new(tool)
}

fn guitar(params: &Params) -> Box<dyn Tool> {
    make(&GUITAR, params)
}

fn bass(params: &Params) -> Box<dyn Tool> {
    make(&BASS_KIND, params)
}

const fn def(kind: &'static str, label: &'static str, controls: &'static [Control], make: fn(&Params) -> Box<dyn Tool>) -> Def {
    Def { kind, version: 1, label, status: Status::Ready, controls, groups: &[], key: false, meters: &[], auto: Auto::LEVEL, make }
}

pub const DEFS: &[Def] = &[def("paw:amp", "Guitar amp", GUITAR_CONTROLS, guitar), def("paw:bassamp", "Bass amp", BASS_CONTROLS, bass)];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::*;
    use crate::tools::chorus::motion::rules::{self, Rules};
    use crate::tools::multiband::crossover::fft::Fft;
    use crate::tools::reverb::space::planted::{self, plant, Fault};

    const AMP: &str = "paw:amp";
    const BASS_AMP: &str = "paw:bassamp";
    const N: usize = 1 << 16;

    fn run(kind: &str, params: &str, x: &Stereo) -> Stereo {
        render(&one_tool(kind, params, "", false), &[("T", x)], x[0].len(), Options::default()).unwrap().post("T").clone()
    }

    fn raw(kind: &str, params: &str, x: &Stereo) -> Stereo {
        run(kind, &format!(r#"{params},"auto_level":false"#), x)
    }

    fn step(y: &[f32]) -> f32 {
        y.windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max)
    }

    fn played(n: usize) -> Stereo {
        stereo(n, |i| {
            let t = i as f64 / 48000.0;
            let pluck = (-6.0 * (t % 0.25)).exp();
            let v = 0.3 * pluck * ((2.0 * crate::math::PI * 110.0 * t).sin() + 0.5 * (2.0 * crate::math::PI * 331.0 * t).sin());
            (v as f32, 0.7 * v as f32)
        })
    }

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        for def in DEFS {
            plant(Fault::None);
            let base = r#"{"gain":5}"#;
            rules::every(Rules {
                def,
                neutral: None,
                busy: r#"{"gain":8,"bass":3,"middle":7,"treble":6,"presence":8}"#,
                short: base,
                tail: 144_000,
                sweeps: &[("gain", 0.0, 10.0, base), ("bass", 0.0, 10.0, base), ("middle", 0.0, 10.0, base), ("treble", 0.0, 10.0, base), ("presence", 0.0, 10.0, base), ("cabinet", 0.0, 1.0, base)],
                slow_sweeps: &[],
                stepped: (GAIN, "gain", 0.0, 10.0, base),
            });
        }
    }

    #[test]
    fn the_hosts_piece_lengths_never_change_the_sound() {
        for def in DEFS {
            for voice in 0..def.controls[VOICE].values.len() {
                rules::pieces(def, &[("voice", voice as f64), ("gain", 8.0)]);
            }
        }
    }

    #[test]
    fn each_voice_is_the_circuit_as_it_was_picked() {
        let x = played(9600);
        for (def, kind) in DEFS.iter().zip([&GUITAR, &BASS_KIND]) {
            let names = def.controls[VOICE].values;
            assert_eq!(names.len(), kind.voices.len());
            let mut heard: Vec<Stereo> = Vec::new();
            for (i, name) in names.iter().enumerate() {
                let y = raw(def.kind, &format!(r#"{{"voice":"{name}"}}"#), &x);
                let mut amp = Amp::new(*kind.voices[i], FACTOR);
                amp.set(Knobs::default());
                for at in 0..x[0].len() - amp.latency() {
                    let out = amp.tick(F2::new(x[0][at] as f64, x[1][at] as f64));
                    if at >= amp.latency() {
                        let k = at - amp.latency();
                        assert_eq!((y[0][k], y[1][k]), (out.a() as f32, out.b() as f32), "{name} at {k}");
                    }
                }
                for other in &heard {
                    assert!(max_difference(&y, other).0 > 0.01, "{name} sounds like another voice");
                }
                heard.push(y);
            }
        }
        assert_eq!(GUITAR_VOICES[CRUNCH_MID], "crunch mid");
        let picked = |kind: &Kind, at: usize| kind.voices[at].name;
        assert_eq!([picked(&GUITAR, 0), picked(&GUITAR, CRUNCH_MID), picked(&GUITAR, 4), picked(&BASS_KIND, 0)], ["clean-a", "crunch-a", "high-b", "bass-a"]);
    }

    /// The voice goes from one to another at 0.5 s.
    fn switched(kind: &str, from: usize, to: usize, x: &Stereo) -> Stereo {
        let song = one_tool(kind, r#"{"gain":5},"auto_level":false"#, "", false);
        let lane = format!("[[0.25,{from}],[0.2500001,{to}]]");
        let song = song.replacen("\"T\":{", &format!("\"T\":{{\"automation\":{{\"fx\":[{{\"tool\":\"x\",\"param\":\"voice\",\"points\":{lane}}}]}},"), 1);
        render(&song, &[("T", x)], x[0].len(), Options::default()).unwrap().post("T").clone()
    }

    #[test]
    fn a_voice_changes_without_a_click() {
        let x = sine(48000, 110.0, -20.0);
        let mut cuts_that_click = 0;
        for (def, kind) in DEFS.iter().zip([AMP, BASS_AMP]) {
            let count = def.controls[VOICE].values.len();
            for from in 0..count {
                let to = (from + 1) % count;
                let a = raw(kind, &format!(r#"{{"voice":{from}}}"#), &x);
                let b = raw(kind, &format!(r#"{{"voice":{to}}}"#), &x);
                let y = switched(kind, from, to, &x);
                let allowed = step(&a[0]).max(step(&b[0])) + 0.001;
                assert!(step(&y[0]) <= allowed, "{kind} {from} to {to}: {} over {allowed}", step(&y[0]));
                assert_eq!(y[0][..23_000], a[0][..23_000], "{kind} {from}: before the change");
                let off = y[0][40_000..].iter().zip(&b[0][40_000..]).map(|(p, q)| (p - q).abs()).fold(0.0f32, f32::max);
                assert!(off < 0.01, "{kind} {from} to {to}: {off} from the new voice once over");
                let cut: Vec<f32> = a[0][..24_100].iter().chain(&b[0][24_100..]).copied().collect();
                cuts_that_click += usize::from(step(&cut) > allowed);
            }
        }
        assert!(cuts_that_click > 0, "a hard cut must fail this check somewhere");
    }

    /// The loudest part of the spectrum that is no multiple of `bin`, in dB
    /// under the loudest part that is.
    fn aliases(y: &[f32], bin: usize) -> f64 {
        let mut re = y[y.len() - N..].to_vec();
        let mut im = vec![0.0f32; N];
        Fft::new(N).run(&mut re, &mut im);
        let power = |k: usize| (re[k] as f64).powi(2) + (im[k] as f64).powi(2);
        let wanted = (bin..N / 2).step_by(bin).map(power).fold(0.0, f64::max);
        let stray = (1..N / 2).filter(|k| k % bin != 0).map(power).fold(0.0, f64::max);
        10.0 * (wanted / stray.max(1e-30)).log10()
    }

    /// One note at `bin`, or two a fifth apart over it.
    fn notes(bin: usize, both: bool) -> Stereo {
        stereo(48_000 + N, |i| {
            let at = |k: usize| (2.0 * crate::math::PI * (k * i % N) as f64 / N as f64).sin();
            let v = if both { 0.25 * (at(2 * bin) + at(3 * bin)) } else { 0.5 * at(bin) };
            (v as f32, v as f32)
        })
    }

    #[test]
    fn full_gain_high_notes_and_chords_alias_little() {
        let notes_at = [(1361, false), (2269, false), (3399, false), (5715, false), (113, true), (451, true)];
        let inputs: Vec<(usize, Stereo)> = notes_at.iter().map(|&(bin, both)| (bin, notes(bin, both))).collect();
        for (def, kind) in DEFS.iter().zip([AMP, BASS_AMP]) {
            for (voice, name) in def.controls[VOICE].values.iter().enumerate() {
                for (bin, x) in &inputs {
                    let under = aliases(&raw(kind, &format!(r#"{{"voice":{voice},"gain":10}}"#), x)[0], *bin);
                    assert!(under >= 60.0, "{name} at bin {bin}: aliases only {under:.1} dB down");
                }
            }
        }
        let clipped: Vec<f32> = inputs[3].1[0].iter().map(|v| (v * 20.0).clamp(-0.5, 0.5)).collect();
        assert!(aliases(&clipped, inputs[3].0) < 40.0, "plain clipping must fail this check");
    }

    /// `mix`, a side by side stage and a change of voice add the amp to the dry
    /// sound or to another voice, so none of them may come out upside down.
    #[test]
    fn no_voice_turns_the_sound_upside_down() {
        let x = sine(48_000, 700.0, -30.0);
        for (def, kind) in DEFS.iter().zip([AMP, BASS_AMP]) {
            for (voice, name) in def.controls[VOICE].values.iter().enumerate() {
                let y = raw(kind, &format!(r#"{{"voice":{voice},"gain":2}}"#), &x);
                let (mut along, mut across) = (0.0f64, 0.0f64);
                for i in 24_000..48_000 {
                    let angle = 2.0 * crate::math::PI * 700.0 * i as f64 / 48_000.0;
                    along += y[0][i] as f64 * angle.sin();
                    across += y[0][i] as f64 * angle.cos();
                }
                let degrees = across.atan2(along).to_degrees();
                assert!(degrees.abs() < 100.0, "{name}: {degrees:.0} degrees from the input");
            }
        }
    }

    /// The knobs of the bass amp are shelves and a bell, so each one has to move
    /// its own range on every voice, the clean low end of a voice included.
    #[test]
    fn every_bass_tone_knob_moves_its_range() {
        for (voice, name) in DEFS[1].controls[VOICE].values.iter().enumerate() {
            for (knob, hz) in [("bass", 45.0), ("middle", 550.0), ("treble", 6000.0)] {
                let x = sine(48_000, hz, -40.0);
                let at = |setting: f64| {
                    let y = raw(BASS_AMP, &format!(r#"{{"voice":{voice},"gain":0,"{knob}":{setting}}}"#), &x);
                    let power: f64 = y[0][24_000..].iter().map(|&v| (v as f64).powi(2)).sum();
                    10.0 * power.log10()
                };
                let moved = at(10.0) - at(0.0);
                assert!(moved > 12.0, "{name}: {knob} moves {hz} Hz by only {moved:.1} dB");
            }
        }
    }

    #[test]
    fn a_quiet_track_stays_quiet() {
        let x = sine(96_000, 220.0, -60.0);
        for kind in [AMP, BASS_AMP] {
            let y = run(kind, r#"{"gain":10}"#, &x);
            let peak = y[0][48_000..].iter().fold(0.0f32, |m, v| m.max(v.abs()));
            assert!(peak < 0.004, "{kind}: {peak}");
        }
    }

    #[test]
    fn playing_and_changing_voice_ask_for_no_memory() {
        for def in DEFS {
            plant(Fault::None);
            planted::check_allocations(def, r#"{"gain":7}"#).unwrap();
        }
    }
}
