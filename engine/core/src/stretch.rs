//! Changes the pitch, timing and formants of one sung line, and adds voices to it.
//!
//! Pitch-synchronous overlap-add (E. Moulines and F. Charpentier, "Pitch-
//! synchronous waveform processing techniques ...", Speech Communication 9,
//! 1990): one grain of two periods around each pitch mark, laid down again at
//! the new period. The grain is the recorded waveform, so the formants stay.
//! Where nothing was edited the recording is copied sample for sample.

use crate::math::{atan2, ceil, cos, exp, floor, pow, round, sin, PI};
use crate::pitch::{self, at_sample, filled, smoothed, Analysis, HOP, RATE};

/// Frames of drift averaging: slower than vibrato.
const DRIFT: usize = 60;
/// Shifts below a tenth of a cent leave the recording alone.
const STILL: f64 = 0.001;
/// The fade between the recording and its changed version.
const FADE: f64 = 240.0;
/// Half the stretch the level is compared over: 40 ms in all.
const LOUDNESS_REACH: usize = 960;
/// Marks averaged on each side when their place in the period is chosen.
const AROUND: usize = 48;
/// The most a mark moves against its neighbour, in periods.
const SLEW: f64 = 0.05;

#[derive(Clone, Debug, PartialEq)]
pub struct Tune {
    /// 0 to 1: how far a note moves to the nearest note of the scale.
    pub amount: f64,
    /// Time constant of that move in ms; 0 is at once.
    pub speed_ms: f64,
    /// 1 keeps the vibrato as sung, 0 removes it.
    pub vibrato: f64,
    /// 1 keeps the slow drift as sung, 0 removes it.
    pub drift: f64,
    /// Semitones for the whole line, formants kept.
    pub transpose: f64,
    /// Semitones the formants move.
    pub formant: f64,
    /// One bit per pitch class from C; 0 means every semitone.
    pub scale: u16,
}

impl Default for Tune {
    fn default() -> Self {
        Tune { amount: 0.0, speed_ms: 60.0, vibrato: 1.0, drift: 1.0, transpose: 0.0, formant: 0.0, scale: 0 }
    }
}

/// A note as it is kept in the song: where it was sung and what was changed.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NoteEdit {
    pub a: f64,
    pub b: f64,
    pub pitch: f64,
    /// Where the musician put it.
    pub to: Option<f64>,
    pub amount: Option<f64>,
    pub speed_ms: Option<f64>,
    pub vibrato: Option<f64>,
    pub drift: Option<f64>,
    pub formant: Option<f64>,
    pub new_a: Option<f64>,
    pub new_b: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Line {
    /// So many steps of the scale above (or below) the sung line.
    Steps(i32),
    /// Exactly these notes, from the piano roll: (first, end, MIDI) in source samples.
    Notes(Vec<(f64, f64, f64)>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Harmony {
    pub line: Line,
    pub level_db: f64,
    pub pan: f64,
    pub formant: f64,
    pub delay_ms: f64,
    pub detune_cents: f64,
    pub vibrato: f64,
}

impl Default for Harmony {
    fn default() -> Self {
        Harmony { line: Line::Steps(2), level_db: -6.0, pan: 0.0, formant: 0.0, delay_ms: 0.0, detune_cents: 0.0, vibrato: 1.0 }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Voice {
    pub tune: Tune,
    pub notes: Vec<NoteEdit>,
    /// Length of the whole clip against the recording, 0.5 to 2.
    pub stretch: f64,
    pub harmonies: Vec<Harmony>,
    /// Semitones added to what is sung, drawn over time: (source sample, semitones).
    pub pitch_line: Vec<(f64, f64)>,
    /// Stretch drawn over time, on top of `stretch`: (source sample, factor).
    pub stretch_line: Vec<(f64, f64)>,
}

impl Default for Voice {
    fn default() -> Self {
        Voice { tune: Tune::default(), notes: Vec::new(), stretch: 1.0, harmonies: Vec::new(), pitch_line: Vec::new(), stretch_line: Vec::new() }
    }
}

impl Voice {
    /// Where each sample of a piece of `frames` lands.
    pub fn time(&self, frames: usize) -> TimeMap {
        TimeMap::new(&self.notes, frames, self.stretch.clamp(0.5, 2.0), &self.stretch_line)
    }

    /// Adds the drawn pitch line to what a voice is shifted by.
    fn bend(&self, curves: &mut Curves) {
        for (f, shift) in curves.shift.iter_mut().enumerate() {
            *shift += along(&self.pitch_line, (f * HOP) as f64, 0.0);
        }
    }
}

/// A drawn line at `x`: straight between its points and level beyond them.
pub(crate) fn along(points: &[(f64, f64)], x: f64, empty: f64) -> f64 {
    let i = points.partition_point(|p| p.0 <= x);
    match (i.checked_sub(1).map(|j| points[j]), points.get(i)) {
        (Some((a, va)), Some(&(b, vb))) => va + (x - a) / (b - a) * (vb - va),
        (Some((_, v)), None) | (None, Some(&(_, v))) => v,
        (None, None) => empty,
    }
}

pub fn in_scale(mask: u16, midi: i64) -> bool {
    mask & 0x0fff == 0 || mask & (1 << midi.rem_euclid(12)) != 0
}

pub fn nearest(mask: u16, midi: f64) -> f64 {
    let base = round(midi) as i64;
    let mut best = base as f64;
    let mut gap = f64::INFINITY;
    for d in -12..=12 {
        let n = base + d;
        let g = (n as f64 - midi).abs();
        if in_scale(mask, n) && g < gap {
            best = n as f64;
            gap = g;
        }
    }
    best
}

/// The note `steps` scale notes away from `from`, which lies on the scale.
pub fn steps_from(mask: u16, from: f64, steps: i32) -> f64 {
    let mut n = round(from) as i64;
    let way = steps.signum() as i64;
    let mut left = steps.abs();
    while left > 0 {
        n += way;
        if in_scale(mask, n) {
            left -= 1;
        }
    }
    n as f64
}

/// Source samples against output samples, as joined straight pieces.
pub struct TimeMap {
    points: Vec<(f64, f64)>,
    pub identity: bool,
}

impl TimeMap {
    pub fn new(notes: &[NoteEdit], frames: usize, stretch: f64, drawn: &[(f64, f64)]) -> TimeMap {
        let len = frames as f64;
        let mut fixed: Vec<(f64, f64, bool)> = vec![(0.0, 0.0, false), (len, len, false)];
        let moved = notes.iter().any(|n| n.new_a.is_some() || n.new_b.is_some());
        if moved {
            for n in notes {
                for (s, o) in [(n.a, n.new_a), (n.b, n.new_b)] {
                    fixed.push((s.clamp(0.0, len), o.unwrap_or(s), o.is_some()));
                }
            }
        }
        // At one source sample the edited place wins.
        fixed.sort_by(|a, b| a.0.total_cmp(&b.0).then(b.2.cmp(&a.2)));
        fixed.dedup_by(|a, b| (a.0 - b.0).abs() < 1.0);
        let mut points: Vec<(f64, f64)> = fixed.iter().map(|&(s, o, _)| (s, o)).collect();
        // No piece runs at less than a quarter or more than four times the speed,
        // and the two ends of the clip stay where they are.
        let last = points.len() - 1;
        points[0].1 = 0.0;
        points[last].1 = len;
        for i in 1..last {
            let ds = points[i].0 - points[i - 1].0;
            points[i].1 = points[i].1.clamp(points[i - 1].1 + 0.25 * ds, points[i - 1].1 + 4.0 * ds);
        }
        for i in (1..last).rev() {
            let ds = points[i + 1].0 - points[i].0;
            points[i].1 = points[i].1.clamp(points[i + 1].1 - 4.0 * ds, points[i + 1].1 - 0.25 * ds);
        }
        if !drawn.is_empty() {
            points = TimeMap::drawn_over(&points, len, drawn);
        }
        for p in &mut points {
            p.1 *= stretch;
        }
        let identity = points.iter().all(|&(s, o)| (s - o).abs() < 1e-9);
        TimeMap { points, identity }
    }

    /// The map with the length of every 10 ms scaled by the drawn factor there.
    fn drawn_over(points: &[(f64, f64)], len: f64, drawn: &[(f64, f64)]) -> Vec<(f64, f64)> {
        let mut cuts: Vec<f64> = points.iter().map(|p| p.0).chain(drawn.iter().map(|p| p.0.clamp(0.0, len))).collect();
        cuts.extend((1..).map(|i| (i * 2 * HOP) as f64).take_while(|&s| s < len));
        cuts.sort_by(f64::total_cmp);
        cuts.dedup_by(|a, b| (*a - *b).abs() < 1.0);
        if let Some(end) = cuts.last_mut() {
            *end = len;
        }
        let (mut out, mut last) = (0.0, (0.0, 0.0));
        cuts.iter()
            .map(|&s| {
                let o = along(points, s, 0.0);
                out += (o - last.1) * along(drawn, 0.5 * (last.0 + s), 1.0);
                last = (s, o);
                (s, out)
            })
            .collect()
    }

    pub fn out_len(&self) -> usize {
        round(self.points.last().map_or(0.0, |p| p.1)) as usize
    }

    /// The joined straight pieces, as (source sample, output sample).
    pub fn points(&self) -> &[(f64, f64)] {
        &self.points
    }

    fn along(&self, x: f64, from_source: bool) -> (f64, f64) {
        let pick = |p: &(f64, f64)| if from_source { (p.0, p.1) } else { (p.1, p.0) };
        let n = self.points.len();
        let mut lo = 0;
        let mut hi = n - 1;
        while hi - lo > 1 {
            let mid = (lo + hi) / 2;
            if pick(&self.points[mid]).0 <= x {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let (a, fa) = pick(&self.points[lo]);
        let (b, fb) = pick(&self.points[hi]);
        let slope = if b > a { (fb - fa) / (b - a) } else { 1.0 };
        (fa + (x - a) * slope, slope)
    }

    pub fn output(&self, source: f64) -> f64 {
        self.along(source, true).0
    }

    pub fn source(&self, output: f64) -> f64 {
        self.along(output, false).0
    }

    /// Whether the piece at this output sample runs at another speed.
    fn warped(&self, output: f64) -> bool {
        (self.along(output, false).1 - 1.0).abs() > 1e-9
    }
}

/// The changes per frame of the recording.
struct Curves {
    /// Semitones.
    shift: Vec<f64>,
    formant: Vec<f64>,
    /// Loudness of this voice per frame, 1 where it sings.
    on: Vec<f64>,
}

/// The sung contour with every gap filled, so shifts are defined everywhere.
fn contour(a: &Analysis) -> Vec<f64> {
    let mut out = vec![f64::NAN; a.midi.len()];
    for (i, j) in pitch::runs(&a.midi) {
        out[i..j].copy_from_slice(&filled(&a.midi[i..j]));
    }
    out
}

/// The contour as the tune is worked out from it: frames of a note that read an
/// octave or two off it (a creaky start) are counted in the note's octave. The
/// shift found for them is then applied to the voice as it was sung.
fn in_octave(line: &[f64], notes: &[NoteEdit]) -> Vec<f64> {
    let mut out = line.to_vec();
    for n in notes {
        let (i, j) = frames_of(n.a, n.b, out.len());
        for v in &mut out[i..j] {
            let apart = *v - n.pitch;
            if apart.abs() > 10.0 {
                *v -= 12.0 * round(apart / 12.0);
            }
        }
    }
    out
}

fn frames_of(note_a: f64, note_b: f64, count: usize) -> (usize, usize) {
    let f = |s: f64| (round((s + HOP as f64 / 2.0) / HOP as f64).max(0.0) as usize).min(count);
    (f(note_a), f(note_b))
}

struct Sung {
    /// Where each voiced frame belongs: the note's middle pitch.
    centre: Vec<f64>,
    drift: Vec<f64>,
    note: Vec<usize>,
}

fn sung(line: &[f64], notes: &[NoteEdit]) -> Sung {
    let count = line.len();
    let mut s = Sung { centre: line.to_vec(), drift: line.to_vec(), note: vec![usize::MAX; count] };
    for (k, n) in notes.iter().enumerate() {
        let (i, j) = frames_of(n.a, n.b, count);
        let voiced: Vec<usize> = (i..j).filter(|&f| !line[f].is_nan()).collect();
        if voiced.is_empty() {
            continue;
        }
        let values: Vec<f64> = voiced.iter().map(|&f| line[f]).collect();
        let soft = smoothed(&values, DRIFT);
        for (&f, d) in voiced.iter().zip(soft) {
            s.centre[f] = n.pitch;
            s.drift[f] = d;
            s.note[f] = k;
        }
    }
    s
}

/// What the lead line should sing, per frame, and how far that is from what it sang.
fn lead(line: &[f64], s: &Sung, v: &Voice) -> (Curves, Vec<f64>) {
    let count = line.len();
    let t = &v.tune;
    let mut shift = vec![0.0; count];
    let mut formant = vec![t.formant; count];
    // The middle pitch the line is moved to, without drift and vibrato.
    let mut centre = vec![f64::NAN; count];
    let mut glided = 0.0;
    let mut sounding = false;
    for f in 0..count {
        if line[f].is_nan() {
            sounding = false;
            continue;
        }
        if !sounding {
            glided = 0.0;
            sounding = true;
        }
        let Some(n) = v.notes.get(s.note[f]) else {
            shift[f] = t.transpose;
            centre[f] = line[f] + t.transpose;
            continue;
        };
        let amount = n.amount.unwrap_or(t.amount);
        let speed = n.speed_ms.unwrap_or(t.speed_ms);
        let want = match n.to {
            Some(_) => 0.0,
            None => amount * (nearest(t.scale, n.pitch) - n.pitch),
        };
        // The correction eases in: one pole towards what is wanted.
        let step = if speed <= 0.0 { 1.0 } else { 1.0 - exp(-(HOP as f64 / RATE * 1000.0) / speed) };
        glided += (want - glided) * step;
        let middle = n.to.unwrap_or(n.pitch + glided) + t.transpose;
        let drift = n.drift.unwrap_or(t.drift);
        let vibrato = n.vibrato.unwrap_or(t.vibrato);
        let sings = middle + drift * (s.drift[f] - n.pitch) + vibrato * (line[f] - s.drift[f]);
        centre[f] = middle;
        shift[f] = sings - line[f];
        formant[f] = n.formant.unwrap_or(t.formant);
    }
    soften(&mut shift, &s.note);
    soften(&mut formant, &s.note);
    (Curves { shift, formant, on: vec![1.0; count] }, centre)
}

/// Eases the steps a curve takes between two notes over 30 ms.
fn soften(curve: &mut [f64], note: &[usize]) {
    let before = curve.to_vec();
    for f in 1..curve.len() {
        if note[f] == note[f - 1] {
            continue;
        }
        let (lo, hi) = (f.saturating_sub(3), (f + 3).min(curve.len()));
        for k in lo..hi {
            let (i, j) = (k.saturating_sub(3).max(lo.saturating_sub(3)), (k + 4).min(curve.len()));
            curve[k] = before[i..j].iter().sum::<f64>() / (j - i) as f64;
        }
    }
}

fn harmony(line: &[f64], s: &Sung, v: &Voice, centre: &[f64], h: &Harmony) -> Curves {
    let count = line.len();
    let t = &v.tune;
    let mut shift = vec![0.0; count];
    let mut on = vec![1.0; count];
    for f in 0..count {
        if let Line::Notes(notes) = &h.line {
            let at = (f * HOP) as f64;
            match notes.iter().find(|n| at >= n.0 && at < n.1) {
                Some(n) if !line[f].is_nan() => shift[f] = n.2 - centre[f],
                Some(_) => {}
                None => on[f] = 0.0,
            }
        }
        if line[f].is_nan() {
            continue;
        }
        let sung_drift = s.drift[f] - s.centre[f];
        let wobble = line[f] - s.drift[f];
        let target = match &h.line {
            Line::Steps(steps) => {
                let lead_note = nearest(t.scale, centre[f]);
                centre[f] + (steps_from(t.scale, lead_note, *steps) - lead_note)
            }
            Line::Notes(_) => centre[f] + shift[f],
        };
        let sings = target + t.drift * sung_drift + t.vibrato * h.vibrato * wobble + h.detune_cents / 100.0;
        shift[f] = sings - line[f];
    }
    soften(&mut shift, &s.note);
    soften(&mut on, &s.note);
    Curves { shift, formant: vec![t.formant + h.formant; count], on }
}

/// A sample between samples (Catmull and Rom).
#[inline]
fn read(x: &[f32], at: f64) -> f64 {
    let n = x.len() as i64;
    let i = at as i64 - i64::from(at < 0.0 && at != (at as i64) as f64);
    let t = at - i as f64;
    let s = |k: i64| if k < 0 || k >= n { 0.0 } else { x[k as usize] as f64 };
    if t < 1e-9 {
        return s(i);
    }
    let (a, b, c, d) = (s(i - 1), s(i), s(i + 1), s(i + 2));
    b + 0.5 * t * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a)))
}

/// The pitch marks of one voiced run: the same point of every period.
fn run_marks(x: &[f32], line: &[f64], from: usize, to: usize) -> Vec<f64> {
    let n = x.len();
    let start = (from * HOP).saturating_sub(HOP / 2);
    let end = (to * HOP).min(n);
    let period_at = |s: f64| pitch::period(at_sample(&line[from..to], s - (from * HOP) as f64));
    let first_period = period_at(start as f64) as usize;
    let mut first = start;
    for i in start..(start + first_period.max(1)).min(end) {
        if x[i].abs() > x[first].abs() {
            first = i;
        }
    }
    let mut marks = vec![first as f64];
    let mut at = first as f64;
    loop {
        let period = period_at(at + 0.5 * period_at(at));
        let half = (period * 0.5) as i64;
        let centre = round(at) as i64;
        let score = |lag: i64| {
            let (mut both, mut own, mut other) = (0.0, 1e-12, 1e-12);
            for k in -half..half {
                let get = |i: i64| if i < 0 || i >= n as i64 { 0.0 } else { x[i as usize] as f64 };
                let (a, b) = (get(centre + k), get(centre + k + lag));
                both += a * b;
                own += a * a;
                other += b * b;
            }
            both / crate::math::sqrt(own * other)
        };
        let lo = (period * 0.85) as i64;
        let hi = (period * 1.15) as i64 + 1;
        let mut best = (f64::NEG_INFINITY, round(period) as i64);
        for lag in lo.max(1)..=hi {
            let c = score(lag);
            if c > best.0 {
                best = (c, lag);
            }
        }
        let lag = best.1;
        let (a, b, c) = (score(lag - 1), best.0, score(lag + 1));
        let bend = a - 2.0 * b + c;
        let part = if bend < 0.0 { (0.5 * (a - c) / bend).clamp(-0.5, 0.5) } else { 0.0 };
        // A weak match keeps the tracked period.
        let step = if best.0 > 0.3 { lag as f64 + part } else { period };
        at += step.max(16.0);
        if at >= end as f64 {
            break;
        }
        marks.push(at);
    }
    centre(x, marks, period_at)
}

/// Moves the marks to where a grain keeps the voice whole once it is laid at a
/// new pitch: where the periods around them carry their energy, the closing of
/// the voice, and where the fundamental and the harmonic above it add up. Cut
/// elsewhere, the second can cancel much of the first.
fn centre(x: &[f32], marks: Vec<f64>, period_at: impl Fn(f64) -> f64) -> Vec<f64> {
    let n = x.len() as i64;
    let count = marks.len();
    // Per grain, summed up: the first circular moment of its energy and that
    // energy; its fundamental against its second harmonic and their power.
    let mut sums = vec![[0.0f64; 6]; count + 1];
    for (k, &mark) in marks.iter().enumerate() {
        let period = period_at(mark);
        let mut moment = [0.0f64; 3];
        let (mut one, mut two) = ([0.0f64; 2], [0.0f64; 2]);
        for i in (ceil(mark - period) as i64).max(0)..=(floor(mark + period) as i64).min(n - 1) {
            let turn = PI * (i as f64 - mark) / period;
            let v = x[i as usize] as f64;
            let windowed = (0.5 + 0.5 * cos(turn)) * v;
            let (re, im) = (cos(2.0 * turn), sin(2.0 * turn));
            moment[0] += windowed * v * re;
            moment[1] += windowed * v * im;
            moment[2] += windowed * v;
            one = [one[0] + windowed * re, one[1] - windowed * im];
            two = [two[0] + windowed * (re * re - im * im), two[1] - windowed * 2.0 * re * im];
        }
        let found = [
            moment[0],
            moment[1],
            moment[2],
            one[0] * two[0] + one[1] * two[1],
            one[1] * two[0] - one[0] * two[1],
            one[0] * one[0] + one[1] * one[1] + two[0] * two[0] + two[1] * two[1],
        ];
        for c in 0..6 {
            sums[k + 1][c] = sums[k][c] + found[c];
        }
    }
    let mut shift = 0.0;
    let mut out: Vec<f64> = (0..count)
        .map(|k| {
            let (a, b) = (k.saturating_sub(AROUND), (k + AROUND + 1).min(count));
            let around = |c: usize| sums[b][c] - sums[a][c];
            let (energy, power) = (around(2).max(1e-12), around(5).max(1e-12));
            // Both count alike; where neither stands out, the mark stays where it was.
            let re = around(0) / energy + around(3) / power + 0.05;
            let im = around(1) / energy + around(4) / power;
            let mut step = atan2(im, re) / (2.0 * PI) - shift;
            step -= round(step);
            shift += if k == 0 { step } else { step.clamp(-SLEW, SLEW) };
            marks[k] + shift * period_at(marks[k])
        })
        .collect();
    // Over the same stretch as before: periods are added or dropped at the ends.
    let (first, last) = (marks[0], marks[count - 1]);
    while out[0] - first > 0.5 * period_at(first) && out[0] >= period_at(out[0]) {
        out.insert(0, out[0] - period_at(out[0]));
    }
    while out.len() > 1 && first - out[0] > 0.5 * period_at(first) {
        out.remove(0);
    }
    while last - out[out.len() - 1] > 0.5 * period_at(last) && out[out.len() - 1] + period_at(out[out.len() - 1]) < n as f64 {
        out.push(out[out.len() - 1] + period_at(out[out.len() - 1]));
    }
    while out.len() > 1 && out[out.len() - 1] - last > 0.5 * period_at(last) {
        out.pop();
    }
    out
}

struct Run {
    marks: Vec<f64>,
}

fn all_marks(mono: &[f32], a: &Analysis, line: &[f64]) -> Vec<Run> {
    pitch::runs(&a.midi)
        .into_iter()
        .map(|(i, j)| Run { marks: run_marks(mono, line, i, j) })
        .filter(|r| r.marks.len() >= 4)
        .collect()
}

/// The recording laid out on the new timeline, without any change of pitch.
/// Only the output samples in `window` are sure to be filled.
fn plain(x: &[f32], map: &TimeMap, window: (usize, usize)) -> Vec<f64> {
    let out = map.out_len();
    if map.identity {
        return x.iter().map(|&v| v as f64).collect();
    }
    let hop = 480i64;
    let mut acc = vec![0.0; out];
    let mut grain = (window.0 as i64 / hop).max(1) as u64 - 1;
    let mut centre = grain as i64 * hop;
    while centre < (out.min(window.1) as i64) + hop {
        let mut source = map.source(centre as f64);
        if map.warped(centre as f64) {
            // Scatter repeated noise so that stretched breaths don't start to hum.
            let r = (grain.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 40) as f64 / (1u64 << 24) as f64;
            source += (r - 0.5) * 192.0;
        }
        source = round(source);
        for n in (centre - hop + 1).max(0)..(centre + hop).min(out as i64) {
            let u = (n - centre) as f64;
            let w = 0.5 + 0.5 * cos(PI * u / hop as f64);
            acc[n as usize] += w * read(x, source + u);
        }
        centre += hop;
        grain += 1;
    }
    acc
}

/// One channel sung as the curves say.
fn sing(x: &[f32], runs: &[Run], curves: &Curves, map: &TimeMap, base: &[f64], window: (usize, usize)) -> Vec<f64> {
    let out = map.out_len();
    let count = curves.shift.len();
    let frame = |s: f64| (round(s / HOP as f64).max(0.0) as usize).min(count.saturating_sub(1));
    // Frames where the voice differs from the recording.
    let changed: Vec<bool> = (0..count)
        .map(|f| curves.shift[f].abs() > STILL || curves.formant[f].abs() > STILL || map.warped(map.output((f * HOP) as f64)))
        .collect();
    let near = |f: usize| changed[f.saturating_sub(1)..(f + 2).min(count)].iter().any(|&c| c);
    let mut result = base.to_vec();
    let mut acc = vec![0.0; out];
    let mut weight = vec![0.0; out];
    for run in runs {
        let marks = &run.marks;
        let last = marks.len() - 1;
        let (from, to) = (map.output(marks[0]), map.output(marks[last]));
        let (first_frame, last_frame) = (frame(marks[0]), frame(marks[last]));
        if !(first_frame..=last_frame).any(near) {
            continue;
        }
        let lo = (from.max(0.0) as usize).min(out);
        let hi = ((to as usize) + 1).min(out);
        if hi <= window.0 || lo >= window.1 {
            continue;
        }
        if hi <= lo + 1 {
            continue;
        }
        let reach = 2400;
        let (clear_lo, clear_hi) = (lo.saturating_sub(reach), (hi + reach).min(out));
        acc[clear_lo..clear_hi].fill(0.0);
        weight[clear_lo..clear_hi].fill(0.0);
        let mut t = from;
        let mut k = 0;
        while t <= to + 1.0 {
            let source = map.source(t);
            while k < last && (marks[k + 1] - source).abs() <= (marks[k] - source).abs() {
                k += 1;
            }
            while k > 0 && (marks[k - 1] - source).abs() < (marks[k] - source).abs() {
                k -= 1;
            }
            let right = if k < last { marks[k + 1] - marks[k] } else { marks[k] - marks[k - 1] };
            let left = if k > 0 { marks[k] - marks[k - 1] } else { right };
            let ratio = pow(2.0, at_sample(&curves.shift, source) / 12.0);
            let shape = pow(2.0, at_sample(&curves.formant, source) / 12.0);
            let (back, ahead) = (left / shape, right / shape);
            let first = (crate::math::ceil(t - back) as i64).max(0);
            let end = (crate::math::floor(t + ahead) as i64).min(out as i64 - 1);
            for n in first..=end {
                let u = n as f64 - t;
                let w = 0.5 + 0.5 * cos(PI * u / if u < 0.0 { back } else { ahead });
                acc[n as usize] += w * read(x, marks[k] + u * shape);
                weight[n as usize] += w;
            }
            t += right / ratio;
        }
        // Only where the voice changed, faded in and out of the recording.
        let inner_lo = from + (marks[1] - marks[0]);
        let inner_hi = to - (marks[last] - marks[last - 1]);
        let mut level = vec![0.0f64; hi - lo];
        for (i, l) in level.iter_mut().enumerate() {
            let n = (lo + i) as f64;
            let on = n >= inner_lo && n <= inner_hi && near(frame(map.source(n)));
            *l = if on { 1.0 } else { 0.0 };
        }
        ramp(&mut level);
        let mut shifted: Vec<f64> = (lo..hi).map(|n| acc[n] / weight[n].max(1.0)).collect();
        keep_loudness(&mut shifted, &base[lo..hi]);
        for (i, l) in level.iter().enumerate() {
            if *l > 0.0 {
                let n = lo + i;
                result[n] += (shifted[i] - result[n]) * l;
            }
        }
    }
    result
}

/// Grains laid closer or wider apart add up to less or more than they held.
/// Brings each moment back to the level the recording has there.
fn keep_loudness(sung: &mut [f64], recorded: &[f64]) {
    let sums = |x: &[f64]| {
        let mut out = Vec::with_capacity(x.len() + 1);
        out.push(0.0);
        for v in x {
            out.push(out[out.len() - 1] + v * v);
        }
        out
    };
    let (have, want) = (sums(sung), sums(recorded));
    for (n, v) in sung.iter_mut().enumerate() {
        let (a, b) = (n.saturating_sub(LOUDNESS_REACH), (n + LOUDNESS_REACH).min(recorded.len()));
        let gain = crate::math::sqrt((want[b] - want[a] + 1e-12) / (have[b] - have[a] + 1e-12));
        *v *= gain.clamp(0.5, 2.0);
    }
}

/// Turns a 0/1 level into one that moves no faster than FADE, staying at 0 where it was 0.
fn ramp(level: &mut [f64]) {
    let step = 1.0 / FADE;
    let mut last = 0.0f64;
    for v in level.iter_mut() {
        last = v.min(last + step);
        *v = last;
    }
    last = 0.0;
    for v in level.iter_mut().rev() {
        last = v.min(last + step);
        *v = last;
    }
}

fn notes_of(a: &Analysis, v: &Voice) -> Vec<NoteEdit> {
    if !v.notes.is_empty() {
        return v.notes.clone();
    }
    a.notes.iter().map(|n| NoteEdit { a: n.a as f64, b: n.b as f64, pitch: n.pitch, ..Default::default() }).collect()
}

/// Sings an interleaved stereo recording as `voice` says. The result is stereo,
/// `TimeMap::out_len` frames long; harmonies are mixed in.
pub fn render(stereo: &[f32], a: &Analysis, voice: &Voice) -> Vec<f32> {
    render_window(stereo, a, voice, (0, usize::MAX))
}

/// `render`, with only the output samples in `window` sure to be made: they are
/// the same ones, so the part under the playhead can be heard first.
pub fn render_window(stereo: &[f32], a: &Analysis, voice: &Voice, window: (usize, usize)) -> Vec<f32> {
    let frames = stereo.len() / 2;
    // A harmony may sound up to 250 ms late.
    let around = (window.0.saturating_sub(12000), window.1.saturating_add(12000));
    let channel = |c: usize| -> Vec<f32> { (0..frames).map(|i| stereo[2 * i + c]).collect() };
    let (left, right) = (channel(0), channel(1));
    let mono: Vec<f32> = left.iter().zip(&right).map(|(l, r)| 0.5 * (l + r)).collect();
    let mut v = voice.clone();
    v.notes = notes_of(a, voice);
    let line = contour(a);
    let tuned = in_octave(&line, &v.notes);
    let s = sung(&tuned, &v.notes);
    let (mut curves, centre) = lead(&tuned, &s, &v);
    v.bend(&mut curves);
    let map = v.time(frames);
    let runs = all_marks(&mono, a, &line);
    let out_len = map.out_len();
    let base = [plain(&left, &map, around), plain(&right, &map, around)];
    let mut out = vec![0.0f64; 2 * out_len];
    for (c, x) in [&left, &right].into_iter().enumerate() {
        for (i, v) in sing(x, &runs, &curves, &map, &base[c], around).into_iter().enumerate() {
            out[2 * i + c] = v;
        }
    }
    for h in &v.harmonies {
        let mut curves = harmony(&tuned, &s, &v, &centre, h);
        // Notes from the roll are sung as written; an interval follows the lead.
        if matches!(h.line, Line::Steps(_)) {
            v.bend(&mut curves);
        }
        let gain = crate::math::db_to_lin(h.level_db);
        let angle = (h.pan.clamp(-1.0, 1.0) + 1.0) * PI / 4.0;
        let pan = [cos(angle) * core::f64::consts::SQRT_2, crate::math::sin(angle) * core::f64::consts::SQRT_2];
        let late = round(h.delay_ms * RATE / 1000.0) as i64;
        for (c, x) in [&left, &right].into_iter().enumerate() {
            let voice = sing(x, &runs, &curves, &map, &base[c], around);
            for (i, value) in voice.into_iter().enumerate() {
                let n = i as i64 + late;
                if n < 0 || n >= out_len as i64 {
                    continue;
                }
                let on = at_sample(&curves.on, map.source(i as f64));
                out[2 * n as usize + c] += value * gain * pan[c] * on;
            }
        }
    }
    out.into_iter().map(|v| v as f32).collect()
}

/// What a voice sings, for showing it: per analysis frame, the output sample it
/// lands on and the pitch it gets there; and each note where it now sits.
pub struct Sings {
    pub at: Vec<f64>,
    /// NaN where nothing is sung.
    pub midi: Vec<f64>,
    pub notes: Vec<(f64, f64, f64)>,
    pub harmonies: Vec<Vec<f64>>,
}

/// The curves `render` follows for a piece of `frames`, without making sound.
pub fn sings(a: &Analysis, voice: &Voice, frames: usize) -> Sings {
    let mut v = voice.clone();
    v.notes = notes_of(a, voice);
    let line = contour(a);
    let tuned = in_octave(&line, &v.notes);
    let s = sung(&tuned, &v.notes);
    let (mut curves, mut centre) = lead(&tuned, &s, &v);
    v.bend(&mut curves);
    let map = v.time(frames);
    let heard = |f: usize, shift: &[f64]| if a.midi[f].is_nan() { f64::NAN } else { a.midi[f] + shift[f] };
    let harmonies = v
        .harmonies
        .iter()
        .map(|h| {
            let mut c = harmony(&tuned, &s, &v, &centre, h);
            if matches!(h.line, Line::Steps(_)) {
                v.bend(&mut c);
            }
            (0..a.midi.len()).map(|f| if c.on[f] < 0.5 { f64::NAN } else { heard(f, &c.shift) }).collect()
        })
        .collect();
    // A note is shown where it is sung, the drawn line included.
    for (f, c) in centre.iter_mut().enumerate() {
        *c += along(&v.pitch_line, (f * HOP) as f64, 0.0);
    }
    let notes = v
        .notes
        .iter()
        .enumerate()
        .map(|(k, note)| {
            let held: Vec<f64> = (0..line.len()).filter(|&f| s.note[f] == k).map(|f| centre[f]).collect();
            let middle = if held.is_empty() { note.pitch } else { held.iter().sum::<f64>() / held.len() as f64 };
            (map.output(note.a), map.output(note.b), middle)
        })
        .collect();
    Sings {
        at: (0..a.midi.len()).map(|f| map.output((f * HOP) as f64)).collect(),
        midi: (0..a.midi.len()).map(|f| heard(f, &curves.shift)).collect(),
        notes,
        harmonies,
    }
}

/// The length `render` gives, in frames.
pub fn out_frames(frames: usize, voice: &Voice) -> usize {
    voice.time(frames).out_len()
}

#[cfg(test)]
#[path = "voice_tests.rs"]
mod voice_tests;
