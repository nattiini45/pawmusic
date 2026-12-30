//! `paw:cabinet`: speakers, cabinets and rooms from impulse responses, the
//! user's own files or the built-in ones, convolved without delay (`conv.rs`).
//!
//! The built-in responses are generated here: filters and a few early
//! reflections for the cabinets (biquads from the Audio EQ Cookbook of
//! R. Bristow-Johnson), and seeded noise that decays and darkens for the rooms
//! (after J. A. Moorer, "About this reverberation business", Computer Music
//! Journal, 1979).

#[path = "conv.rs"]
pub mod conv;

use conv::{Convolver, Taps};

use super::chorus::motion::{self, Svf};
use super::reverb::space::{sinc_table, Head, Line, OnePole, Tilt};
use crate::data::StageData;
use crate::math::{cos, exp, exp2_fast, pow, sin, sqrt, PI};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE};
use std::rc::Rc;

const SOURCE: usize = 0;
const DISTANCE: usize = 1;
const START: usize = 2;
const LENGTH: usize = 3;
const PREDELAY: usize = 4;
const LOW: usize = 5;
const HIGH: usize = 6;
const TILT: usize = 7;
const WIDTH: usize = 8;

const SOURCES: &[&str] = &["small", "combo", "stack", "speaker", "room", "chamber"];
const BASE: i64 = 128;
/// Room for the longest pre-delay plus what Distance adds.
const PRE_MOST: usize = 12_000;

const CONTROLS: &[Control] = &[
    Control::choice("source", "Cabinet or room", SOURCES, 1, "A built-in response; a loaded file takes its place."),
    Control::linear("distance_pct", "Distance", "%", 0.0, 100.0, 0.0, 1.0, "Moves back: a little later, darker and thinner."),
    Control::linear("start_ms", "Start", "ms", 0.0, 500.0, 0.0, 0.1, "Cuts this much off the beginning of the response.").fixed(),
    Control::linear("length_pct", "Length", "%", 5.0, 100.0, 100.0, 1.0, "How much of the response plays, faded out at the end.").fixed(),
    Control::linear("predelay_ms", "Pre-delay", "ms", 0.0, 200.0, 0.0, 0.1, "Waits this long before the response."),
    Control::log("low_hz", "Low cut", "Hz", 20.0, 2000.0, 20.0, 1.0, "Removes lows after the response; 20 is off."),
    Control::log("high_hz", "High cut", "Hz", 500.0, 20000.0, 20000.0, 1.0, "Removes highs after the response; 20000 is off."),
    Control::linear("tilt_db", "Tone", "dB", -12.0, 12.0, 0.0, 0.1, "Tilts the response darker or brighter."),
    Control::linear("width_pct", "Width", "%", 0.0, 200.0, 100.0, 1.0, "Stereo width of the response; 0 is mono."),
];

#[derive(Clone, Copy)]
enum Filter {
    HighPass(f64, f64),
    LowPass(f64, f64),
    Peak(f64, f64, f64),
}

/// One biquad of the cookbook over a whole buffer.
fn biquad(x: &mut [f64], filter: Filter) {
    let (hz, q) = match filter {
        Filter::HighPass(hz, q) | Filter::LowPass(hz, q) | Filter::Peak(hz, q, _) => (hz, q),
    };
    let w = 2.0 * PI * hz / RATE;
    let (c, alpha) = (cos(w), sin(w) / (2.0 * q));
    let (b0, b1, b2, a0, a1, a2) = match filter {
        Filter::HighPass(..) => ((1.0 + c) / 2.0, -(1.0 + c), (1.0 + c) / 2.0, 1.0 + alpha, -2.0 * c, 1.0 - alpha),
        Filter::LowPass(..) => ((1.0 - c) / 2.0, 1.0 - c, (1.0 - c) / 2.0, 1.0 + alpha, -2.0 * c, 1.0 - alpha),
        Filter::Peak(_, _, db) => {
            let a = pow(10.0, db / 40.0);
            (1.0 + alpha * a, -2.0 * c, 1.0 - alpha * a, 1.0 + alpha / a, -2.0 * c, 1.0 - alpha / a)
        }
    };
    let (mut x1, mut x2, mut y1, mut y2) = (0.0, 0.0, 0.0, 0.0);
    for v in x {
        let y = (b0 * *v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
        (x2, x1, y2, y1) = (x1, *v, y1, y);
        *v = y;
    }
}

/// A speaker in a box: its filters, then reflections off the box as
/// `(samples late, level)`.
fn cabinet(ms: f64, filters: &[Filter], echoes: &[(usize, f64)]) -> [Vec<f32>; 2] {
    let n = (ms * 1e-3 * RATE) as usize;
    let mut x = vec![0.0; n];
    x[0] = 1.0;
    let dry = x.clone();
    for &(late, level) in echoes {
        for i in late..n {
            x[i] += level * dry[i - late];
        }
    }
    for &f in filters {
        biquad(&mut x, f);
    }
    // The last quarter falls to nothing.
    let fade = n / 4;
    for (i, v) in x.iter_mut().enumerate().skip(n - fade) {
        *v *= (n - i) as f64 / fade as f64;
    }
    let side: Vec<f32> = x.iter().map(|&v| v as f32).collect();
    [side.clone(), side]
}

/// A room: the direct sound, early reflections and a tail of seeded noise that
/// falls 60 dB in `decay` seconds and gets darker as it goes.
fn room(decay: f64, gap_ms: f64, seed: u64) -> [Vec<f32>; 2] {
    let n = (decay * RATE) as usize;
    let gap = (gap_ms * 1e-3 * RATE) as usize;
    [0u64, 1].map(|side| {
        let mut x = vec![0.0f64; n];
        let seed = seed * 2 + side;
        let mut low = 0.0;
        for (i, v) in x.iter_mut().enumerate().skip(gap) {
            let t = i as f64 / RATE;
            let into = i - gap;
            let rise = (into as f64 / (0.02 * RATE)).min(1.0);
            // The one-pole closes from 9 kHz towards 1.5 kHz.
            let hz = 1500.0 + 7500.0 * exp(-3.0 * t / decay);
            low += OnePole::coef(hz) * (motion::noise(seed, i as i64) - low);
            *v = 0.12 * low * rise * exp(-6.9078 * t / decay);
        }
        for k in 0..14 {
            let at = 48 + (motion::unit(seed + 100, k) * (gap as f64 + 0.03 * RATE)) as usize;
            if at < n {
                x[at] += 0.55 * motion::noise(seed + 200, k) * (1.0 - at as f64 / (gap as f64 + 0.04 * RATE)).max(0.2);
            }
        }
        x[0] += 1.0;
        let fade = n / 10;
        for (i, v) in x.iter_mut().enumerate().skip(n - fade) {
            *v *= (n - i) as f64 / fade as f64;
        }
        x.iter().map(|&v| v as f32).collect()
    })
}

fn built_in(k: usize) -> [Vec<f32>; 2] {
    use Filter::{HighPass as Hp, LowPass as Lp, Peak};
    match k {
        0 => cabinet(30.0, &[Hp(150.0, 0.8), Peak(420.0, 1.0, 4.0), Peak(2500.0, 1.2, 6.0), Lp(4600.0, 0.54), Lp(4600.0, 1.3)], &[(34, 0.2)]),
        1 => cabinet(40.0, &[Hp(80.0, 0.9), Peak(115.0, 1.6, 5.0), Peak(450.0, 1.0, -3.0), Peak(2200.0, 1.0, 5.0), Peak(3600.0, 2.5, 3.0), Lp(5200.0, 0.54), Lp(5200.0, 1.3)], &[(29, 0.3), (83, -0.15)]),
        2 => cabinet(60.0, &[Hp(70.0, 1.0), Peak(95.0, 2.0, 6.0), Peak(800.0, 0.8, -4.0), Peak(3000.0, 1.4, 4.0), Lp(4800.0, 0.52), Lp(4800.0, 0.71), Lp(4800.0, 1.93)], &[(43, 0.35), (115, 0.2), (197, -0.1)]),
        3 => cabinet(30.0, &[Hp(320.0, 0.54), Hp(320.0, 1.3), Peak(1200.0, 2.0, 6.0), Lp(3500.0, 0.54), Lp(3500.0, 1.3)], &[(19, -0.25)]),
        4 => room(0.45, 4.0, 11),
        _ => room(1.4, 12.0, 23),
    }
}

/// A response and the gain that gives it unit energy.
struct Source {
    data: [Vec<f32>; 2],
    gain: f32,
}

impl Source {
    fn new(data: [Vec<f32>; 2]) -> Source {
        let energy: f64 = data.iter().flatten().map(|&v| v as f64 * v as f64).sum::<f64>() * 0.5;
        let gain = if energy > 1e-20 { (1.0 / sqrt(energy)) as f32 } else { 1.0 };
        Source { data, gain }
    }
}

thread_local! {
    /// The built-in responses, worked out once: every edit while the song plays builds the tool again.
    static BUILT_IN: Rc<Vec<Source>> = Rc::new((0..SOURCES.len()).map(|k| Source::new(built_in(k))).collect());
}

struct Cabinet {
    sources: Rc<Vec<Source>>,
    /// Whether `now` is prepared. A build that only takes over a running tool never needs it.
    ready: bool,
    /// A loaded file replaces the built-in responses.
    file: bool,
    conv: Convolver,
    /// The response in use or being prepared: source, first tap, length.
    now: (usize, usize, usize),
    pre: [Line; 2],
    head: Head,
    /// The response in use before `now`, while that is being prepared.
    before: (usize, usize, usize),
    /// Start and Length as the stage sets them, for a loaded file.
    cut: (f64, f64),
    table: Vec<f32>,
    high: [Svf; 2],
    low: [Svf; 2],
    tilt: [Tilt; 2],
    quiet: usize,
    /// The two cut frequencies as they glide, 0 until first heard.
    cuts: [f64; 2],
    glide: f64,
}

impl Cabinet {
    /// The response a source gives with Start and Length.
    fn wanted_at(&self, source: usize, (start_ms, length_pct): (f64, f64)) -> (usize, usize, usize) {
        let all = self.sources[source].data[0].len();
        let start = ((start_ms * 1e-3 * RATE) as usize).min(all - 1);
        let len = (((all - start) as f64 * length_pct * 0.01) as usize).max(1);
        (source, start, len)
    }

    fn wanted(&self, p: &Params) -> (usize, usize, usize) {
        let source = if self.file { 0 } else { p.get(SOURCE) as usize };
        self.wanted_at(source, (p.get(START), p.get(LENGTH)))
    }

    /// Chooses a response while the tool is built. It is prepared whole before the first sound.
    fn take(&mut self, wanted: (usize, usize, usize)) {
        (self.now, self.before) = (wanted, wanted);
        self.ready = false;
    }

    fn taps<'a>(sources: &'a [Source], now: (usize, usize, usize)) -> Taps<'a> {
        let s = &sources[now.0];
        Taps { source: &s.data, start: now.1, len: now.2, gain: s.gain }
    }

    /// Room for the longest response the tool may switch to.
    fn room(sources: &[Source]) -> usize {
        sources.iter().map(|s| s.data[0].len()).max().unwrap_or(1)
    }
}

impl Tool for Cabinet {
    fn reset(&mut self) {
        #[cfg(test)]
        if super::reverb::space::planted::planted(super::reverb::space::planted::Fault::Leftover) {
            return;
        }
        if self.conv.reset() {
            self.now = self.before;
        }
        for line in &mut self.pre {
            line.reset();
        }
        self.head.reset();
        self.high.iter_mut().chain(self.low.iter_mut()).for_each(Svf::clear);
        self.tilt.iter_mut().for_each(Tilt::reset);
        self.quiet = 0;
        self.cuts = [0.0; 2];
    }
    fn settled(&self) -> bool {
        self.conv.silent() && self.quiet > self.conv.tail() + PRE_MOST + 9600
    }
    fn load(&mut self, data: &StageData) {
        let Some(sound) = &data.sound else { return };
        self.sources = Rc::new(vec![Source::new(sound.channels.clone())]);
        self.file = true;
        self.conv = Convolver::new(Cabinet::room(&self.sources));
        self.take(self.wanted_at(0, self.cut));
    }
    fn process(&mut self, io: &mut Io) {
        let n = io.len();
        let p = io.params;
        let wanted = self.wanted(p);
        if !self.ready {
            self.conv.set(&Cabinet::taps(&self.sources, self.now));
            self.ready = true;
        }
        // Another response is prepared while the one in use plays on.
        if wanted != self.now && self.conv.change(wanted.2) {
            self.before = self.now;
            self.now = wanted;
        }
        let pre = crate::math::round((io.ramp(PREDELAY, n - 1) + 12.0 * io.ramp(DISTANCE, n - 1) * 0.01) * 1e-3 * RATE);
        self.head.aim(pre.min(PRE_MOST as f64));
        let tilt_at = OnePole::coef(800.0);
        // Each control as (where it was, how far it moves per sample).
        let inv = 1.0 / n as f64;
        let [distance, low_hz, high_hz, tilt, width] = [DISTANCE, LOW, HIGH, TILT, WIDTH].map(|c| (p.was(c), (p.get(c) - p.was(c)) * inv));
        for i in 0..n {
            let pos = io.frame + i as i64;
            let along = (i + 1) as f64;
            let now = |v: (f64, f64)| v.0 + v.1 * along;
            let x = [io.left[i], io.right[i]];
            self.quiet = if x == [0.0; 2] { self.quiet.saturating_add(1) } else { 0 };
            if self.conv.changing() && pos.rem_euclid(BASE) == 0 {
                self.conv.work(&Cabinet::taps(&self.sources, self.now));
            }
            let wet = self.conv.tick(pos, x);
            let away = now(distance) * 0.01;
            let targets = if away == 0.0 { [now(low_hz), now(high_hz)] } else { [now(low_hz) * exp2_fast(away), now(high_hz) * exp2_fast(-2.0 * away)] };
            for (cut, target) in self.cuts.iter_mut().zip(targets) {
                if *cut == 0.0 || (*cut - target).abs() < 0.01 {
                    *cut = target;
                } else {
                    *cut += self.glide * (target - *cut);
                }
            }
            let [low, high] = self.cuts;
            // A cut fades in over the first bit of its range, so it never steps.
            let low_share = ((low - 20.0) * 0.05).clamp(0.0, 1.0);
            let high_share = ((20_000.0 - high) * 0.00025).clamp(0.0, 1.0);
            let db = now(tilt);
            let mut y = [0.0; 2];
            for c in 0..2 {
                self.pre[c].push(wet[c] as f64);
                let mut v = self.head.read(&self.pre[c], 0.0, &self.table);
                // A filter that is out stays empty, as after a jump.
                if low_share > 0.0 {
                    self.high[c].tune(low.min(8000.0), Svf::FLAT, RATE);
                    v += low_share * (self.high[c].tick(v).2 - v);
                } else {
                    self.high[c].clear();
                }
                if high_share > 0.0 {
                    self.low[c].tune(high, Svf::FLAT, RATE);
                    v += high_share * (self.low[c].tick(v).0 - v);
                } else {
                    self.low[c].clear();
                }
                y[c] = self.tilt[c].run(v, db, tilt_at);
            }
            self.head.step();
            let (mid, side) = ((y[0] + y[1]) * 0.5, (y[0] - y[1]) * (0.005 * now(width)));
            io.left[i] = motion::hush(mid + side) as f32;
            io.right[i] = motion::hush(mid - side) as f32;
        }
        io.meters[0] = (self.now.2 as f64 * 1000.0 / RATE) as f32;
        #[cfg(test)]
        super::reverb::space::planted::spoil(io);
    }
}

fn make(params: &Params) -> Box<dyn Tool> {
    let sources = BUILT_IN.with(Rc::clone);
    let conv = Convolver::new(Cabinet::room(&sources));
    let mut tool = Cabinet {
        sources,
        ready: false,
        file: false,
        conv,
        now: (0, 0, 0),
        pre: [Line::new(PRE_MOST), Line::new(PRE_MOST)],
        head: Head::default(),
        before: (0, 0, 0),
        cut: (params.get(START), params.get(LENGTH)),
        table: sinc_table(),
        high: [Svf::default(); 2],
        low: [Svf::default(); 2],
        tilt: [Tilt::default(); 2],
        quiet: 0,
        cuts: [0.0; 2],
        glide: crate::math::time_coef(80.0, RATE),
    };
    tool.take(tool.wanted(params));
    Box::new(tool)
}

pub const DEFS: &[Def] = &[Def {
    kind: "paw:cabinet",
    version: 1,
    label: "Cabinet and room",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &["length_ms"],
    auto: Auto::LEVEL,
    make,
}];

#[cfg(test)]
mod tests {
    use super::super::chorus::motion::rules::{self, Rules};
    use super::*;
    use crate::testkit::*;

    #[test]
    fn every_rule_holds_and_its_check_can_fail() {
        for (k, source) in [(0, "small"), (4, "room")] {
            let base = format!(r#"{{"source":"{source}"}}"#);
            let busy = format!(r#"{{"source":"{source}","distance_pct":60,"predelay_ms":20,"low_hz":100,"high_hz":9000,"tilt_db":3,"width_pct":150}}"#);
            rules::every(Rules {
                def: &DEFS[0],
                neutral: None,
                busy: &busy,
                short: &base,
                tail: 30_000,
                sweeps: &[("distance_pct", 0.0, 100.0, &base), ("predelay_ms", 0.0, 200.0, &base), ("tilt_db", -12.0, 12.0, &base), ("width_pct", 0.0, 200.0, &base)],
                slow_sweeps: &[("low_hz", 20.0, 2000.0, &base), ("high_hz", 500.0, 20000.0, &base), ("source", k as f64, (k + 1) as f64, &base)],
                stepped: (TILT, "tilt_db", -12.0, 12.0, &base),
            });
            rules::pieces(&DEFS[0], &[("source", k as f64), ("predelay_ms", 3.0), ("high_hz", 9000.0)]);
        }
    }

    fn response(n: usize, seed: u64) -> [Vec<f32>; 2] {
        [0, 1].map(|c| (0..n).map(|i| (motion::noise(seed + c, i as i64) * exp(-4.0 * i as f64 / n as f64)) as f32).collect())
    }

    /// The worst difference from convolving sample by sample, against the
    /// largest output, over every 37th sample after `from`.
    fn error(y: &[[f32; 2]], x: &[[f32; 2]], h: &[Vec<f32>; 2], from: usize) -> f64 {
        let (mut worst, mut peak) = (0.0f64, 1e-30f64);
        for n in (from..y.len()).step_by(37) {
            for c in 0..2 {
                let want: f64 = (0..h[c].len().min(n + 1)).map(|i| h[c][i] as f64 * x[n - i][c] as f64).sum();
                worst = worst.max((y[n][c] as f64 - want).abs());
                peak = peak.max(want.abs());
            }
        }
        worst / peak
    }

    fn input(n: usize) -> Vec<[f32; 2]> {
        (0..n).map(|i| [motion::noise(1, i as i64) as f32 * 0.5, motion::noise(2, i as i64) as f32 * 0.5]).collect()
    }

    #[test]
    fn convolution_has_no_delay_and_matches_the_direct_sum() {
        for n in [1, 100, 1000, 9000, 30_000] {
            let h = response(n, 7);
            let mut conv = Convolver::new(n);
            conv.set(&Taps { source: &h, start: 0, len: n, gain: 1.0 });
            let x = input(n + 20_000);
            let y: Vec<[f32; 2]> = x.iter().enumerate().map(|(i, &v)| conv.tick(i as i64, v)).collect();
            assert!(error(&y, &x, &h, 0) < 2e-5, "{n}: {}", error(&y, &x, &h, 0));
            // One wrong tap, or one sample of delay, must show.
            let mut wrong = h.clone();
            wrong[0][n - 1] += 1.0;
            assert!(error(&y, &x, &wrong, n) > 1e-3, "{n}");
            let late: Vec<[f32; 2]> = core::iter::once([0.0; 2]).chain(y.iter().copied()).take(y.len()).collect();
            assert!(error(&late, &x, &h, 0) > 1e-2, "{n}");
        }
    }

    #[test]
    fn a_new_response_fades_in_and_then_matches() {
        let (a, b) = (response(20_000, 3), response(30_000, 5));
        let mut conv = Convolver::new(30_000);
        conv.set(&Taps { source: &a, start: 0, len: a[0].len(), gain: 1.0 });
        let x = input(100_000);
        let mut y = Vec::new();
        for (i, &v) in x.iter().enumerate() {
            if i == 12_345 {
                assert!(conv.change(b[0].len()));
                assert!(!conv.change(b[0].len()), "one change at a time");
            }
            if conv.changing() && i % 128 == 0 {
                conv.work(&Taps { source: &b, start: 0, len: b[0].len(), gain: 1.0 });
            }
            y.push(conv.tick(i as i64, v));
        }
        assert!(error(&y, &x, &b, 50_000) < 2e-5, "{}", error(&y, &x, &b, 50_000));
        assert!(error(&y, &x, &a, 50_000) > 0.1);
    }

    #[test]
    fn a_loaded_file_is_the_response() {
        let mut h = vec![0.0f32; 2 * 9000];
        (h[2 * 8500], h[2 * 8500 + 1]) = (0.25, 0.25);
        crate::data::register("tap", &h).unwrap();
        let x = noise(24_000, 4, -12.0);
        let song = one_tool("paw:cabinet", "{}", r#""file":"tap","auto_level":false"#, false);
        let run = render(&song, &[("T", &x)], 24_000, Options::default()).unwrap();
        // The file is scaled to unit energy, so one tap is a plain delay.
        let late = |by: usize| stereo(24_000, |i| if i < by { (0.0, 0.0) } else { (x[0][i - by], x[1][i - by]) });
        assert!(max_difference(run.post("T"), &late(8500)).0 < 1e-5);
        assert!(max_difference(run.post("T"), &late(8501)).0 > 0.01);
        let unknown = one_tool("paw:cabinet", "{}", r#""file":"none""#, false);
        assert!(build(&unknown).err().unwrap().contains("there is no sound called 'none'"));
        assert!(crate::data::register("long", &vec![0.0; 2 * (crate::data::LONGEST + 1)]).is_err());
    }

    #[test]
    fn built_in_responses_are_finite_and_differ() {
        let all: Vec<_> = (0..SOURCES.len()).map(built_in).collect();
        for (k, a) in all.iter().enumerate() {
            assert!(a.iter().flatten().all(|v| v.is_finite()), "{k}");
            assert!(all.iter().skip(k + 1).all(|b| a[0] != b[0]), "{k}");
        }
    }
}
