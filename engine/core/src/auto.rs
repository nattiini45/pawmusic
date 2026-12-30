//! Automatic level service. Measures loudness before and after a tool in fixed
//! 100 ms steps of the song position, and turns that into values that depend
//! only on the position, so Live, the export and a jump give the same numbers.
//!
//! Two ways to get the values:
//! - `record`: computed only from steps already heard (a running estimate).
//!   Used while the song is being measured.
//! - `replay`: values stored by `solve` after a whole pass. It knows the whole
//!   song: a value barely moves within a passage of steady level and changes at
//!   once where the level really changes. Live and the export play these.

use crate::math::{gain_fast, log10, pow, sqrt};
use crate::meter::{lufs, mean_square_of_lufs, KWeight4};
use crate::tool::CHUNK;

/// One measuring step: 100 ms.
pub const HOP: i64 = 4800;
/// Steps the running estimate looks back.
const BACK: usize = 30;
/// Steps `solve` looks to each side.
const AROUND: usize = 15;
/// The correction never moves more than this in one bar within a passage, or
/// once the running estimate has settled.
pub const DB_PER_BAR: f64 = 0.5;
/// The finer step the input's level is kept in, to place a change: 10 ms.
const FINE: i64 = 480;
/// How long a stored value takes to change between two passages.
const JUMP: i64 = 480;
/// Over this long the values in use give way to stored ones that arrive while
/// the song is playing: 1 s.
pub const TAKE_OVER: i64 = 48000;
/// A new passage starts where the input level, or the correction the tool needs,
/// is this much different for a bar than for the bar before.
const CHANGE_DB: f64 = 3.0;
const CHANGE_NEED_DB: f64 = 1.5;
/// How much of that change there must be between the two beats at its edge.
const SUDDEN: f64 = 0.7;
/// A change of need this large is hidden by one step of the other side that is
/// cut by the change, so from revision 3 such steps are left out of it.
const CUT_NEED_DB: f64 = 8.0;
/// Steps after the first sound during which the running estimate may move freely.
const SETTLE: usize = 30;
const LIMIT_DB: f64 = 24.0;
/// The same from sound revision 3: the most a compressor's Range takes away.
/// At 24 dB a heavy compressor, or a tool that cuts deep, came out quieter
/// than it went in.
const DEEP_LIMIT_DB: f64 = 60.0;
/// From revision 3 a step is silent this far under the loudness of everything
/// that goes in, so a quieter recording is heard the same. At -20 LUFS that is
/// the fixed -70 LUFS of the revisions before.
const SILENT_UNDER_DB: f64 = 50.0;
/// And always below this, in LUFS: dither and less.
const DEEP_SILENCE_LUFS: f64 = -100.0;
/// Stored input loudness where nothing at all was heard, from revision 3, and
/// what reads as that.
const NOTHING_LUFS: f64 = -200.0;
pub const NOTHING_BELOW: f64 = -150.0;

/// Values of one before/after pair, per step.
#[derive(Clone, Default)]
pub struct Lane {
    /// (sum of squares before, sum of squares after) per step, K-weighted.
    pub(crate) sums: Vec<[f64; 2]>,
    /// Correction in dB and input loudness in LUFS, per step.
    pub(crate) corr: Vec<f32>,
    pub(crate) input: Vec<f32>,
    /// Samples at which the stored values change from one passage to the next.
    pub(crate) jumps: Vec<i64>,
    /// Sound revision 3: the same for `input`, placed by what goes in alone, so
    /// a following threshold hears one level in every pass and in playback,
    /// whatever the tool does to the sound. Before it, `input` uses `jumps`.
    pub(crate) input_jumps: Vec<i64>,
    /// Sum of squares before, per 10 ms.
    fine: Vec<f32>,
    /// Sound revision 3: the wider limit, a passage is matched as a loudness
    /// meter reads it, and silence is judged against the sound itself.
    deep: bool,
    /// Energy of a step under which it is silent, once the whole pass is in.
    floor: f64,
    /// A band of a tool that splits: its energy is kept, so the bands add up
    /// to what went in, and only the whole tool is matched by loudness.
    part: bool,
    weights: KWeight4,
    first_sound: Option<usize>,
    /// Where stored values arrived while playing, and how far the correction
    /// and the input level in use there were from them.
    over: Option<(i64, f64, f64)>,
}

fn gate() -> f64 {
    mean_square_of_lufs(-70.0) * HOP as f64
}

/// Loudness of the steps that are not silent: absolute gate at `floor` (energy
/// of a step) and a relative gate 10 LU under their average.
fn gated(sums: &[[f64; 2]], floor: f64) -> Option<(f64, f64)> {
    // Two passes and no list: this runs on the audio thread.
    #[cfg(test)]
    tests::GATED.with(|n| n.set(n.get() + 1));
    let loud = || sums.iter().filter(|s| s[0] > floor);
    let (total, steps) = loud().fold((0.0, 0usize), |(t, n), s| (t + s[0], n + 1));
    if steps == 0 {
        return None;
    }
    let mean = total / steps as f64;
    let (mut a, mut b, mut count) = (0.0, 0.0, 0usize);
    for s in loud().filter(|s| s[0] > mean * 0.1) {
        a += s[0];
        b += s[1];
        count += 1;
    }
    let n = (count as f64) * HOP as f64;
    Some((a / n, b / n))
}

fn limit(deep: bool) -> f64 {
    if deep { DEEP_LIMIT_DB } else { LIMIT_DB }
}

fn correction(before: f64, after: f64, most_db: f64) -> f64 {
    (10.0 * log10(before.max(1e-30) / after.max(1e-30))).clamp(-most_db, most_db)
}

/// The dB that bring the integrated loudness of the corrected steps to that of
/// the steps that went in, gating each on its own as a meter does. None for a
/// passage too short or too quiet to have one.
fn loudness_off(sums: &[[f64; 2]], c: &[f64], floor: f64) -> Option<f64> {
    let corrected: Vec<[f64; 2]> = sums.iter().zip(c).map(|(s, &c)| [s[0], s[1] * pow(10.0, c / 10.0)]).collect();
    // Blocks of 400 ms in steps of 100 ms, then the relative gate 10 LU under.
    let loudness = |side: usize| {
        let blocks = || corrected.windows(4).map(|w| w.iter().map(|s| s[side]).sum::<f64>() / 4.0);
        let mean = |line: f64| {
            let (sum, n) = blocks().filter(|&b| b > line).fold((0.0, 0usize), |(s, n), b| (s + b, n + 1));
            (n > 0).then(|| sum / n as f64)
        };
        let first = mean(floor)?;
        mean(floor.max(first * 0.1)).map(|m| db(m))
    };
    Some(loudness(0)? - loudness(1)?)
}

fn db(energy: f64) -> f64 {
    10.0 * log10(energy.max(1e-30))
}

fn nothing(deep: bool) -> f64 {
    if deep { NOTHING_LUFS } else { -70.0 }
}

/// `a` moved `t` of the way to `b`. A level of nothing is not moved from or to.
fn towards(a: f64, b: f64, t: f64) -> f64 {
    if a <= NOTHING_BELOW {
        b
    } else if b <= NOTHING_BELOW {
        a
    } else {
        a + (b - a) * t
    }
}

/// One beat with sound in it.
struct Beat {
    from: i64,
    to: i64,
    /// Mean input energy of its 10 ms steps that are not silent.
    level: f64,
    before: f64,
    after: f64,
    /// The same from the steps that lie wholly inside the beat.
    inside: (f64, f64),
}

fn median(beats: &[Beat], value: impl Fn(&Beat) -> f64) -> f64 {
    let mut v: Vec<f64> = beats.iter().map(value).collect();
    v.sort_by(f64::total_cmp);
    (v[(v.len() - 1) / 2] + v[v.len() / 2]) * 0.5
}

/// Values for the steps of one passage, from its own steps only.
fn passage(sums: &[[f64; 2]], most: f64, deep: bool, floor: f64, by_loudness: bool) -> (Vec<f64>, Vec<f64>) {
    let n = sums.len();
    let mut corr = vec![None; n];
    let mut input = vec![None; n];
    for h in 0..n {
        if let Some((before, after)) = gated(&sums[h.saturating_sub(AROUND)..(h + AROUND).min(n)], floor) {
            corr[h] = Some(correction(before, after, limit(deep)));
            input[h] = Some(lufs(before));
        }
    }
    let fill = |values: &[Option<f64>], empty: f64| -> Vec<f64> {
        let mut last = values.iter().flatten().next().copied().unwrap_or(empty);
        values.iter().map(|v| { last = v.unwrap_or(last); last }).collect()
    };
    let mut c = fill(&corr, 0.0);
    for h in 1..n {
        c[h] = c[h].clamp(c[h - 1] - most, c[h - 1] + most);
    }
    for h in (0..n.saturating_sub(1)).rev() {
        c[h] = c[h].clamp(c[h + 1] - most, c[h + 1] + most);
    }
    // The movement rule ties the values to how the passage starts. One constant
    // puts the passage as a whole on its own loudness and moves nothing.
    let loud = sums.iter().zip(&c).filter(|(s, _)| s[0] > floor);
    let (before, after) = loud.fold((0.0, 0.0), |(b, a), (s, &c)| (b + s[0], a + s[1] * pow(10.0, c / 10.0)));
    if before > 0.0 && after > 0.0 {
        let off = by_loudness.then(|| loudness_off(sums, &c, floor)).flatten().unwrap_or_else(|| 10.0 * log10(before / after));
        c.iter_mut().for_each(|v| *v = (*v + off).clamp(-limit(deep), limit(deep)));
    }
    (c, fill(&input, nothing(deep)))
}

impl Lane {
    /// Makes room for `steps` steps, so the lane grows without allocating.
    fn room(&mut self, steps: usize) {
        fn up_to<T>(v: &mut Vec<T>, size: usize) {
            v.reserve(size.saturating_sub(v.len()));
        }
        up_to(&mut self.sums, steps);
        up_to(&mut self.corr, steps);
        up_to(&mut self.input, steps);
        up_to(&mut self.jumps, steps / 4 + 1);
        up_to(&mut self.input_jumps, steps / 4 + 1);
        up_to(&mut self.fine, steps * (HOP / FINE) as usize);
    }

    fn used(&self, pos: i64) -> (f64, f64) {
        // The gain of a piece is worked out from the sample before it, too.
        let left = match self.over {
            Some((from, _, _)) if pos + CHUNK as i64 >= from && pos < from + TAKE_OVER => (1.0 - (pos - from) as f64 / TAKE_OVER as f64).min(1.0),
            _ => 0.0,
        };
        let (corr, input) = self.over.map_or((0.0, 0.0), |(_, c, i)| (c * left, i * left));
        let levels = if self.deep { &self.input_jumps } else { &self.jumps };
        (Lane::at(&self.corr, &self.jumps, pos, 0.0) + corr, Lane::at(&self.input, levels, pos, nothing(self.deep)) + input)
    }

    /// Stores values while the song is playing at `pos`: what is heard moves
    /// from the values in use to these over `TAKE_OVER` samples.
    pub(crate) fn take_over(&mut self, pos: i64, corr: &[f32], input: &[f32], jumps: &[i64], input_jumps: &[i64]) {
        let was = (!self.corr.is_empty()).then(|| self.used(pos));
        self.over = None;
        self.store(corr, input, jumps, input_jumps);
        self.over = was.map(|(corr, input)| {
            let now = self.used(pos);
            let heard = input > NOTHING_BELOW && now.1 > NOTHING_BELOW;
            (pos, corr - now.0, if heard { input - now.1 } else { 0.0 })
        });
    }

    /// Puts stored values in place, keeping the room.
    pub(crate) fn store(&mut self, corr: &[f32], input: &[f32], jumps: &[i64], input_jumps: &[i64]) {
        self.jumps.clear();
        self.jumps.extend_from_slice(jumps);
        self.input_jumps.clear();
        self.input_jumps.extend_from_slice(input_jumps);
        self.corr.clear();
        self.corr.extend_from_slice(corr);
        self.input.clear();
        self.input.extend_from_slice(input);
    }

    pub fn reset(&mut self) {
        self.weights = Default::default();
    }

    /// Adds one sample of a signal, for loudness over the song (`analysis`).
    #[inline]
    pub(crate) fn add_signal(&mut self, pos: i64, l: f32, r: f32) {
        self.add(pos, l, r, 0.0, 0.0);
    }

    /// Loudness per step in LUFS, silence as -120.
    pub fn loudness(&self) -> Vec<f32> {
        self.sums.iter().map(|s| lufs(s[0] / HOP as f64).max(-120.0) as f32).collect()
    }

    /// Adds one sample of before and after at song position `pos`.
    #[inline]
    fn add(&mut self, pos: i64, dl: f32, dr: f32, wl: f32, wr: f32) {
        let [a, b, c, d] = self.weights.tick([dl as f64, dr as f64, wl as f64, wr as f64]);
        if pos < 0 {
            return;
        }
        let h = (pos / HOP) as usize;
        if h >= self.sums.len() {
            self.sums.resize(h + 1, [0.0; 2]);
        }
        if pos % HOP == 0 {
            self.sums[h] = [0.0; 2];
        }
        self.sums[h][0] += a * a + b * b;
        self.sums[h][1] += c * c + d * d;
        let f = (pos / FINE) as usize;
        if f >= self.fine.len() {
            self.fine.resize(f + 1, 0.0);
        }
        if pos % FINE == 0 {
            self.fine[f] = 0.0;
        }
        self.fine[f] += (a * a + b * b) as f32;
    }

    fn fine_in(&self, from: i64, to: i64) -> &[f32] {
        let end = ((to / FINE) as usize).min(self.fine.len());
        &self.fine[((from / FINE) as usize).min(end)..end]
    }

    /// The energy of a step under which it counts as silent.
    fn gate(&self) -> f64 {
        if self.deep { self.floor.max(mean_square_of_lufs(DEEP_SILENCE_LUFS) * HOP as f64) } else { gate() }
    }

    /// Sets the silence of a whole pass by the loudness of what went in.
    fn set_floor(&mut self) {
        self.floor = 0.0;
        if self.deep {
            let mean = gated(&self.sums, self.gate()).map_or(0.0, |(before, _)| before);
            self.floor = mean * HOP as f64 * pow(10.0, -SILENT_UNDER_DB / 10.0);
        }
    }

    /// Where the song's level really changes, in samples: held for a bar, so a
    /// single hit does not count, and placed on the first sound of what is new.
    /// The second list holds those of them where the need jumps by
    /// `CUT_NEED_DB` or more. From revision 3 the third holds where the level
    /// that goes in changes, judged by that alone.
    fn changes(&self, bar: f64, quarter: f64) -> (Vec<i64>, Vec<i64>, Vec<i64>) {
        let wide = ((bar / quarter + 0.5) as usize).max(2);
        let silent = self.gate() * (FINE as f64 / HOP as f64);
        let steps = self.sums.len() as i64;
        let mut beats = Vec::new();
        for k in 0.. {
            let (from, to) = ((k as f64 * quarter + 0.5) as i64, ((k + 1) as f64 * quarter + 0.5) as i64);
            if from >= steps * HOP {
                break;
            }
            let heard = self.fine_in(from, to).iter().map(|&e| e as f64).filter(|&e| e > silent);
            let (sum, count) = heard.fold((0.0, 0usize), |(s, n), e| (s + e, n + 1));
            if count == 0 {
                continue;
            }
            // From revision 3 a step cut by a beat goes with the side that has
            // most of its sound: a hit counts for the beat it is on.
            let step = |at: i64| if self.deep { self.step_of(at, steps) } else { ((at + HOP / 2) / HOP).min(steps) };
            let own = &self.sums[step(from) as usize..step(to).max(step(from)) as usize];
            let floor = self.gate();
            let (before, after) = own.iter().filter(|s| s[0] > floor).fold((0.0, 0.0), |(b, a), s| (b + s[0], a + s[1]));
            // A step the beat cuts holds sound of its neighbour, and where that
            // is far louder after the tool it hides what this beat needs.
            let whole = ((from + HOP - 1) / HOP).min(steps)..(to / HOP).min(steps);
            let inside = if self.deep && !whole.is_empty() {
                let own = &self.sums[whole.start as usize..whole.end as usize];
                own.iter().filter(|s| s[0] > floor).fold((0.0, 0.0), |(b, a), s| (b + s[0], a + s[1]))
            } else {
                (before, after)
            };
            beats.push(Beat { from, to, level: sum / count as f64, before, after, inside });
        }
        let level = |b: &Beat| db(b.level);
        let most = limit(self.deep);
        let need = |b: &Beat| correction(b.before, b.after, most);
        let need_inside = |b: &Beat| correction(b.inside.0, b.inside.1, most);
        let both = |list: &[Beat]| {
            let (e, b, a) = list.iter().fold((0.0, 0.0, 0.0), |t, x| (t.0 + x.level, t.1 + x.before, t.2 + x.after));
            (db(e / list.len() as f64), correction(b, a, most))
        };
        let around = |i: usize| (&beats[i.saturating_sub(wide)..i], &beats[i..(i + wide).min(beats.len())]);
        let least = (wide / 2).max(1);
        // (how clear, beat, change of input level, whether the need jumps far)
        let mut found = Vec::new();
        let mut levels = Vec::new();
        for i in least..(beats.len() + 1).saturating_sub(least) {
            let (pre, post) = around(i);
            let by_level = median(post, level) - median(pre, level);
            let by_need = median(post, need) - median(pre, need);
            // It happens between two beats: a swell changes as much over a bar,
            // but only a little from one beat to the next.
            let sudden = |value: &dyn Fn(&Beat) -> f64, by: f64| pre.iter().rev().take(2).all(|b| (value(&post[0]) - value(b)).abs() >= SUDDEN * by.abs());
            let (a, b) = (both(pre), both(post));
            let louder = by_level.abs() >= CHANGE_DB && sudden(&level, by_level);
            if self.deep && louder {
                levels.push(((b.0 - a.0).abs(), i, by_level, false));
            }
            // From revision 3 the two bars taken whole differ too: beats that
            // only share the hits out differently on the grid are no change.
            // A change that only the steps inside the beats show as sudden is
            // placed by them too.
            let far = self.deep && by_need.abs() >= CUT_NEED_DB;
            let cut = far && !sudden(&need, by_need) && sudden(&need_inside, by_need);
            let needs = by_need.abs() >= CHANGE_NEED_DB && (sudden(&need, by_need) || cut) && (!self.deep || (b.1 - a.1).abs() >= CHANGE_NEED_DB);
            if !louder && !needs {
                continue;
            }
            let inside = |list: &[Beat]| {
                let (b, a) = list.iter().fold((0.0, 0.0), |t, x| (t.0 + x.inside.0, t.1 + x.inside.1));
                correction(b, a, most)
            };
            let by = if needs && cut { inside(post) - inside(pre) } else { b.1 - a.1 };
            found.push(((b.0 - a.0).abs() + 2.0 * by.abs(), i, by_level, needs && far));
        }
        // The clearest first, a bar apart, each placed on its first sound.
        let place = |mut found: Vec<(f64, usize, f64, bool)>| {
            found.sort_by(|x, y| y.0.total_cmp(&x.0).then(x.1.cmp(&y.1)));
            let mut taken: Vec<(usize, f64, bool)> = Vec::new();
            for (_, i, by_level, far) in found {
                if taken.iter().all(|&(j, _, _)| i.abs_diff(j) >= wide) {
                    taken.push((i, by_level, far));
                }
            }
            taken.sort_by_key(|&(i, _, _)| i);
            let mut out: Vec<i64> = Vec::new();
            let mut steep = Vec::new();
            for (i, by_level, far) in taken {
                let start = beats[i].from;
                let beat = quarter as i64;
                let mut at = start;
                if by_level.abs() >= CHANGE_DB {
                    let peak = |list: &[Beat]| list.iter().flat_map(|b| self.fine_in(b.from, b.to)).fold(0.0f32, |m, &e| m.max(e)) as f64;
                    let (pre, post) = around(i);
                    let line = sqrt(peak(pre) * peak(post));
                    let near = (start - beat).max(0) / FINE..((start + beat) / FINE).min(self.fine.len() as i64);
                    let mut loud = near.filter(|&f| self.fine[f as usize] as f64 > line);
                    if by_level > 0.0 {
                        at = loud.next().map_or(start, |f| f * FINE);
                    } else if let Some(f) = loud.next_back() {
                        // After the last loud sound, so it keeps its value to its end.
                        at = ((f + 1) * FINE + JUMP).clamp(start, start + beat / 2);
                    }
                }
                // On the grid the pieces of sound are cut on.
                let at = at / CHUNK as i64 * CHUNK as i64;
                if at >= HOP && at < steps * HOP && out.last().is_none_or(|&last| at - last >= 2 * HOP) {
                    out.push(at);
                    if far {
                        steep.push(at);
                    }
                }
            }
            (out, steep)
        };
        let (out, steep) = place(found);
        (out, steep, place(levels).0)
    }

    /// The same for a whole piece that lies inside one step.
    fn add_piece(&mut self, pos: i64, dl: &[f32], dr: &[f32], wl: &[f32], wr: &[f32]) {
        let n = dl.len();
        // A step is a whole number of the finer ones, so one check serves both.
        if pos < 0 || pos / FINE != (pos + n as i64 - 1) / FINE {
            for i in 0..n {
                self.add(pos + i as i64, dl[i], dr[i], wl[i], wr[i]);
            }
            return;
        }
        let (h, f) = ((pos / HOP) as usize, (pos / FINE) as usize);
        if h >= self.sums.len() {
            self.sums.resize(h + 1, [0.0; 2]);
        }
        if f >= self.fine.len() {
            self.fine.resize(f + 1, 0.0);
        }
        if pos % HOP == 0 {
            self.sums[h] = [0.0; 2];
        }
        if pos % FINE == 0 {
            self.fine[f] = 0.0;
        }
        let mut weights = self.weights;
        let [mut before, mut after] = self.sums[h];
        let mut fine = self.fine[f];
        for (((&dl, &dr), &wl), &wr) in dl[..n].iter().zip(&dr[..n]).zip(&wl[..n]).zip(&wr[..n]) {
            let [a, b, c, d] = weights.tick([dl as f64, dr as f64, wl as f64, wr as f64]);
            before += a * a + b * b;
            after += c * c + d * d;
            fine += (a * a + b * b) as f32;
        }
        self.weights = weights;
        self.sums[h] = [before, after];
        self.fine[f] = fine;
    }

    /// Makes sure the running values exist up to step `h`, from earlier steps only.
    fn extend(&mut self, h: usize, bar_samples: f64) {
        // Asked for at every read: nothing to do where the values already exist.
        if self.corr.len() > h {
            return;
        }
        // How many of the steps the next value looks back on hold sound. A jump
        // to a late place asks for thousands of steps in one block, and those
        // with nothing to look back on only carry the last value on.
        let floor = self.gate();
        let next = self.corr.len();
        let loud = |sums: &[[f64; 2]], j: usize| {
            #[cfg(test)]
            tests::LOOKED.with(|n| n.set(n.get() + 1));
            usize::from(sums.get(j).is_some_and(|s| s[0] > floor))
        };
        let mut heard: usize = (next.saturating_sub(BACK)..next).map(|j| loud(&self.sums, j)).sum();
        while self.corr.len() <= h {
            let k = self.corr.len();
            let from = k.saturating_sub(BACK);
            let to = k.min(self.sums.len());
            let window = if to > from { &self.sums[from..to] } else { &[][..] };
            let prev = self.corr.last().copied().unwrap_or(0.0) as f64;
            let prev_in = self.input.last().copied().unwrap_or(nothing(self.deep) as f32);
            // Past everything heard, with nothing left to look back on: the
            // rest is the last value, written in one go.
            if heard == 0 && k >= self.sums.len() {
                self.corr.resize(h + 1, prev as f32);
                self.input.resize(h + 1, prev_in);
                break;
            }
            let found = if heard > 0 { gated(window, floor) } else { None };
            heard += loud(&self.sums, k);
            if k >= BACK {
                heard -= loud(&self.sums, k - BACK);
            }
            match found {
                Some((before, after)) => {
                    let first = *self.first_sound.get_or_insert(k);
                    let mut v = correction(before, after, limit(self.deep));
                    if k - first > SETTLE {
                        let step = DB_PER_BAR * HOP as f64 / bar_samples.max(HOP as f64);
                        v = v.clamp(prev - step, prev + step);
                    }
                    self.corr.push(v as f32);
                    self.input.push(lufs(before) as f32);
                }
                None => {
                    self.corr.push(prev as f32);
                    self.input.push(prev_in);
                }
            }
        }
    }

    /// The first step of those that go with what comes after `at`.
    fn step_of(&self, at: i64, n: i64) -> i64 {
        let h = at / HOP;
        if at % HOP == 0 || h >= n {
            return h.min(n);
        }
        let energy = |from: i64, to: i64| self.fine_in(from, to).iter().map(|&e| e as f64).sum::<f64>();
        h + i64::from(energy(at, (h + 1) * HOP) <= energy(h * HOP, at))
    }

    /// The steps that belong to what comes before `at` and after it, when a
    /// passage is measured: a step cut there goes with a side only if that side
    /// is twice as loud going in. Where both sound alike it is neither's, since
    /// after the tool one of them may be far louder than the other.
    fn steps_at(&self, at: i64, n: i64) -> (i64, i64) {
        let h = at / HOP;
        if at % HOP == 0 || h >= n {
            return (h.min(n), h.min(n));
        }
        let mean = |from: i64, to: i64| {
            let e = self.fine_in(from, to);
            e.iter().map(|&e| e as f64).sum::<f64>() / e.len().max(1) as f64
        };
        let (before, after) = (mean(h * HOP, at), mean(at, (h + 1) * HOP));
        (h + i64::from(before > 2.0 * after), h + i64::from(after <= 2.0 * before))
    }

    /// Turns a whole measured pass into the values to replay.
    pub fn solve(&mut self, bar_samples: f64, quarter: f64) {
        let n = self.sums.len() as i64;
        self.set_floor();
        let (jumps, steep, input_jumps) = self.changes(bar_samples, quarter);
        let most = DB_PER_BAR * HOP as f64 / bar_samples.max(HOP as f64);
        let mut corr = vec![0.0f32; n as usize];
        let mut input = vec![nothing(self.deep) as f32; n as usize];
        let edges: Vec<i64> = [0].into_iter().chain(jumps.iter().copied()).chain([n * HOP]).collect();
        for edge in edges.windows(2) {
            // The steps whose middle lies in the passage carry its values; only
            // those wholly inside it are measured.
            let own = |t: i64| ((t + HOP / 2 - 1) / HOP).min(n);
            let (first, end) = (own(edge[0]), own(edge[1]));
            // From revision 3 a step cut by a change is measured with the side
            // that has most of its sound, so the hit a passage starts on counts.
            // Where the need jumps far, it goes only with a side that is clearly
            // louder going in.
            let step = |at: i64| {
                if steep.contains(&at) {
                    self.steps_at(at, n)
                } else {
                    (self.step_of(at, n), self.step_of(at, n))
                }
            };
            let mut inside = if self.deep { step(edge[0]).1..step(edge[1]).0 } else { ((edge[0] + HOP - 1) / HOP).min(n)..(edge[1] / HOP).min(n) };
            if inside.is_empty() {
                inside = first..end;
            }
            if inside.is_empty() {
                continue;
            }
            let (c, i) = passage(&self.sums[inside.start as usize..inside.end as usize], most, self.deep, self.gate(), self.deep && !self.part);
            for h in first..end {
                let k = (h.clamp(inside.start, inside.end - 1) - inside.start) as usize;
                corr[h as usize] = c[k] as f32;
                input[h as usize] = i[k] as f32;
            }
        }
        if self.deep {
            // The input level again, in passages of its own.
            let edges: Vec<i64> = [0].into_iter().chain(input_jumps.iter().copied()).chain([n * HOP]).collect();
            for edge in edges.windows(2) {
                let own = |t: i64| ((t + HOP / 2 - 1) / HOP).min(n);
                let (first, end) = (own(edge[0]), own(edge[1]));
                let mut inside = self.step_of(edge[0], n)..self.step_of(edge[1], n);
                if inside.is_empty() {
                    inside = first..end;
                }
                if inside.is_empty() {
                    continue;
                }
                let (_, i) = passage(&self.sums[inside.start as usize..inside.end as usize], most, true, self.gate(), false);
                for h in first..end {
                    input[h as usize] = i[(h.clamp(inside.start, inside.end - 1) - inside.start) as usize] as f32;
                }
            }
        }
        self.store(&corr, &input, &jumps, &input_jumps);
    }

    /// Value at song position `pos`: moving evenly from step to step within a
    /// passage, and in 10 ms into the next passage.
    #[inline]
    fn at(values: &[f32], jumps: &[i64], pos: i64, empty: f64) -> f64 {
        if values.is_empty() {
            return empty;
        }
        let pos = pos.max(0);
        let within = |j: usize, pos: i64| {
            let own = |t: i64| ((t + HOP / 2 - 1) / HOP) as usize;
            let last = values.len() - 1;
            let first = if j == 0 { 0 } else { own(jumps[j - 1]).min(last) };
            let end = jumps.get(j).map_or(last, |&t| own(t).saturating_sub(1).clamp(first, last));
            let h = (pos / HOP) as usize;
            let b = values[h.clamp(first, end)] as f64;
            let a = values[h.saturating_sub(1).clamp(first, end)] as f64;
            towards(a, b, (pos % HOP + 1) as f64 / HOP as f64)
        };
        let j = jumps.partition_point(|&t| t <= pos);
        let value = within(j, pos);
        match jumps.get(j) {
            Some(&t) if pos >= t - JUMP => towards(value, within(j + 1, t), (pos - (t - JUMP)) as f64 / JUMP as f64),
            _ => value,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// Windows of steps gone through for a running value.
        pub(super) static GATED: core::cell::Cell<usize> = const { core::cell::Cell::new(0) };
        /// Steps looked at to see whether they hold sound.
        pub(super) static LOOKED: core::cell::Cell<usize> = const { core::cell::Cell::new(0) };
    }

    #[test]
    fn reading_values_that_exist_looks_at_no_step() {
        // Playing reads them for every sample of every levelled tool.
        let mut lane = Lane::default();
        lane.sums = vec![[1.0 * HOP as f64 * 0.01, 1.0 * HOP as f64 * 0.005]; 100];
        lane.extend(99, BAR);
        LOOKED.with(|n| n.set(0));
        for _ in 0..1000 {
            lane.extend(99, BAR);
        }
        assert_eq!(LOOKED.with(|n| n.get()), 0);
        assert_eq!(lane.corr.len(), 100);
    }

    #[test]
    fn a_jump_over_steps_with_no_sound_does_not_go_through_each_of_them() {
        let mut lane = Lane::default();
        // Ten seconds of sound, then a jump ten minutes ahead.
        lane.sums = vec![[1.0 * HOP as f64 * 0.01, 1.0 * HOP as f64 * 0.005]; 100];
        lane.sums.resize(6000, [0.0; 2]);
        GATED.with(|n| n.set(0));
        lane.extend(5999, BAR);
        let looked = GATED.with(|n| n.get());
        assert!(looked <= 100 + BACK, "{looked} windows gone through for 100 steps of sound");
        assert_eq!(lane.corr.len(), 6000);
        let carried = lane.corr[100 + BACK];
        assert!(carried != 0.0 && lane.corr[100 + BACK..].iter().all(|&v| v == carried), "the last value is carried on");
        lane.extend(8999, BAR);
        assert_eq!((lane.corr.len(), lane.input.len()), (9000, 9000));
        assert!(lane.corr[6000..].iter().all(|&v| v == carried), "and on past the last step there is");
    }

    const QUARTER: f64 = 24000.0;
    const BAR: f64 = 4.0 * QUARTER;

    /// (bars, input gain, what the tool does to a hit) per section.
    type Sections = Vec<(usize, f64, f64)>;

    /// A hit on every beat over a quieter bed, as the lane would have measured a
    /// tool that changes hits and leaves the bed alone. `odd` makes one hit of
    /// the first section 12 dB louder.
    fn measured(sections: &Sections, odd: bool) -> Lane {
        let mut lane = Lane::default();
        let mut fine = 0usize;
        for &(bars, gain, on_hit) in sections {
            for _ in 0..bars * (BAR as i64 / FINE) as usize {
                if fine % (HOP / FINE) as usize == 0 {
                    lane.sums.push([0.0; 2]);
                }
                let hit = fine % (QUARTER as i64 / FINE) as usize;
                let lone = if odd && fine / (QUARTER as i64 / FINE) as usize == 6 { 16.0 } else { 1.0 };
                let (energy, change) = if hit < 10 { (gain * lone, on_hit) } else { (gain * 0.02, 1.0) };
                lane.fine.push(energy as f32);
                let step = lane.sums.last_mut().unwrap();
                step[0] += energy;
                step[1] += energy * change;
                fine += 1;
            }
        }
        lane
    }

    /// The rules of the stored values, checked on any curve of one value per 10 ms.
    fn check(lane: &Lane, sections: &Sections, value: &dyn Fn(i64) -> f64) -> Result<(), String> {
        let bar = BAR as i64;
        let mut start = 0;
        let (mut song_in, mut song_out) = (0.0, 0.0);
        for (i, &(bars, _, _)) in sections.iter().enumerate() {
            let end = start + bars as i64 * bar;
            let (mut before, mut after) = (0.0, 0.0);
            for h in (start + HOP - 1) / HOP..end / HOP {
                let s = lane.sums[h as usize];
                before += s[0];
                after += s[1] * pow(10.0, value(h * HOP + HOP / 2) / 10.0);
            }
            (song_in, song_out) = (song_in + before, song_out + after);
            let off = db(after) - db(before);
            if off.abs() > 0.3 {
                return Err(format!("section {i} is {off:.2} dB off"));
            }
            let mut pos = start;
            while pos + bar < end - JUMP {
                let moved = value(pos + bar) - value(pos);
                if moved.abs() > DB_PER_BAR + 1e-3 {
                    return Err(format!("section {i} moves {moved:.2} dB in a bar at {pos}"));
                }
                pos += FINE;
            }
            if i > 0 {
                let first = value(start) - value(start + bar / 2);
                if first.abs() > 0.5 {
                    return Err(format!("section {i} starts {first:.2} dB away from its value"));
                }
                let last = value(start - JUMP - FINE) - value(start - bar / 2);
                if last.abs() > 0.5 {
                    return Err(format!("the end of section {} moves {last:.2} dB", i - 1));
                }
            }
            start = end;
        }
        let off = db(song_out) - db(song_in);
        if off.abs() > 0.3 { Err(format!("the song is {off:.2} dB off")) } else { Ok(()) }
    }

    fn cases() -> Vec<(&'static str, Sections)> {
        vec![
            ("drop and return", vec![(4, 1.0, 0.8), (4, 16.0, 0.2), (4, 1.0, 0.8)]),
            ("a change every bar", (0..8).map(|i| if i % 2 == 0 { (1, 1.0, 1.0) } else { (1, 5.8, 0.17) }).collect()),
            ("entry", vec![(2, 0.25, 0.9), (6, 2.0, 0.3)]),
        ]
    }

    #[test]
    fn stored_values_hold_each_passage_and_change_with_the_song() {
        for (name, sections) in cases() {
            let mut lane = measured(&sections, name == "drop and return");
            lane.solve(BAR, QUARTER);
            let value = |pos| Lane::at(&lane.corr, &lane.jumps, pos, 0.0);
            check(&lane, &sections, &value).unwrap_or_else(|e| panic!("{name}: {e} (changes at {:?})", lane.jumps));
            assert_eq!(lane.jumps.len(), sections.len() - 1, "{name}: {:?}", lane.jumps);
        }
    }

    #[test]
    fn a_swell_is_one_passage() {
        let mut lane = Lane::default();
        for f in 0..16 * (BAR as i64 / FINE) {
            if f % (HOP / FINE) == 0 {
                lane.sums.push([0.0; 2]);
            }
            let swell = 0.75 + 0.25 * crate::math::sin(crate::math::PI * (f * FINE) as f64 / BAR);
            let energy = swell * swell;
            lane.fine.push(energy as f32);
            let step = lane.sums.last_mut().unwrap();
            step[0] += energy;
            step[1] += energy * pow(energy, -0.3);
        }
        lane.solve(BAR, QUARTER);
        assert!(lane.jumps.is_empty(), "{:?}", lane.jumps);
        let bar = BAR as i64 / HOP;
        assert!(lane.corr.windows(bar as usize + 1).all(|w| (w[bar as usize] - w[0]).abs() <= 0.5 + 1e-4));
    }

    #[test]
    fn a_slow_a_per_hit_and_a_single_value_follower_break_the_rules() {
        let (_, sections) = cases().remove(0);
        let lane = measured(&sections, false);
        let steps = lane.sums.len();
        let at = |v: &[f64], pos: i64| v[((pos / HOP) as usize).min(steps - 1)];
        let (before, after) = lane.sums.iter().fold((0.0, 0.0), |(b, a), s| (b + s[0], a + s[1]));
        let one = vec![correction(before, after, LIMIT_DB); steps];
        let per_hit: Vec<f64> = lane.sums.iter().map(|s| correction(s[0], s[1], LIMIT_DB)).collect();
        let (slow, _) = passage(&lane.sums, DB_PER_BAR * HOP as f64 / BAR, false, gate(), false);
        for (name, fake) in [("one value", one), ("per hit", per_hit), ("slow", slow)] {
            assert!(check(&lane, &sections, &|pos| at(&fake, pos)).is_err(), "{name} passed");
        }
    }
}

/// Most bands of a tool that splits, in its lanes `1..=SPLIT`.
const SPLIT: usize = 6;
const AMONG: usize = SPLIT * (SPLIT + 1) / 2;

/// One step of what a tool that splits sends out, as K-weighted energies. With
/// `g` the gain a band's stored correction ends up as, the output is `raw`
/// plus `(g - 1) * turned` of every band, so these give its energy for any gains.
#[derive(Clone, Copy, Default)]
struct Sent {
    /// What did go out.
    out: f64,
    /// The bands added up with none of their corrections.
    raw: f64,
    /// `raw` times each band's turned part.
    with: [f64; SPLIT],
    /// The turned parts times each other: 00, 01, .. 05, 11, ..
    among: [f64; AMONG],
}

#[derive(Clone, Default)]
struct Split {
    weights: [KWeight4; 4],
    steps: Vec<Sent>,
}

impl Split {
    #[inline]
    fn add(&mut self, pos: i64, out: [f64; 2], raw: [f64; 2], turned: [[f64; 2]; SPLIT], bands: usize) {
        let [a, b, c, d] = self.weights[0].tick([out[0], out[1], raw[0], raw[1]]);
        let mut t = [[0.0; 2]; SPLIT];
        for (k, weights) in self.weights[1..].iter_mut().enumerate().take(bands.div_ceil(2)) {
            let [p, q, r, s] = weights.tick([turned[2 * k][0], turned[2 * k][1], turned[2 * k + 1][0], turned[2 * k + 1][1]]);
            t[2 * k] = [p, q];
            t[2 * k + 1] = [r, s];
        }
        if pos < 0 {
            return;
        }
        let h = (pos / HOP) as usize;
        if h >= self.steps.len() {
            self.steps.resize(h + 1, Sent::default());
        }
        if pos % HOP == 0 {
            self.steps[h] = Sent::default();
        }
        let step = &mut self.steps[h];
        step.out += a * a + b * b;
        step.raw += c * c + d * d;
        let mut at = 0;
        for i in 0..bands {
            step.with[i] += c * t[i][0] + d * t[i][1];
            for j in i..bands {
                step.among[at + j - i] += t[i][0] * t[j][0] + t[i][1] * t[j][1];
            }
            at += SPLIT - i;
        }
    }

    /// The energy of step `h` with each band turned by `gains`, over that of
    /// what went out. None where nothing did.
    fn turned_by(&self, h: usize, gains: [f64; SPLIT]) -> Option<f64> {
        let step = self.steps.get(h).filter(|s| s.out > 0.0)?;
        let mut energy = step.raw;
        let mut at = 0;
        for i in 0..SPLIT {
            let more = gains[i] - 1.0;
            energy += 2.0 * more * step.with[i];
            for j in i..SPLIT {
                let both = more * (gains[j] - 1.0) * step.among[at];
                energy += if i == j { both } else { 2.0 * both };
                at += 1;
            }
        }
        Some(energy.max(0.0) / step.out)
    }
}

/// The lanes of one tool instance. Lane 0 is the whole tool and belongs to the
/// core; a tool records and reads lanes `1..=Def::auto.lanes` itself.
#[derive(Clone, Default)]
pub struct AutoBus {
    pub(crate) lanes: Vec<Lane>,
    pub(crate) replay: bool,
    /// Measuring once more while the stored values are replayed.
    pub(crate) again: bool,
    pub(crate) bar_samples: f64,
    pub(crate) pos: i64,
    /// For a tool that splits: what it sent out, step by step.
    split: Option<Box<Split>>,
}

impl AutoBus {
    pub fn new(lanes: usize, bar_samples: f64) -> AutoBus {
        let mut lanes: Vec<Lane> = (0..lanes).map(|_| Lane::default()).collect();
        lanes.iter_mut().skip(1).for_each(|lane| lane.part = true);
        AutoBus { lanes, replay: false, again: false, bar_samples, pos: 0, split: None }
    }
    /// The limit and matching of sound revision 3 (see `Lane`).
    pub(crate) fn deepen(&mut self, deep: bool) {
        self.lanes.iter_mut().for_each(|lane| lane.deep = deep);
    }
    pub fn is_deep(&self) -> bool {
        self.lanes.first().is_some_and(|lane| lane.deep)
    }
    /// Keeps what a tool that splits sends out, to level the whole tool behind
    /// its bands' final corrections.
    pub(crate) fn splits(&mut self) {
        self.split.get_or_insert_with(Default::default);
    }
    pub(crate) fn keeps_split(&self) -> bool {
        self.split.is_some()
    }
    /// Solves every lane. The whole tool was measured behind whatever
    /// corrections the bands had while it played, not those they end up with,
    /// so for a tool that splits it is first turned as the new ones will.
    pub(crate) fn solve(&mut self, bar_samples: f64, quarter: f64) {
        let Some((whole, bands)) = self.lanes.split_first_mut() else { return };
        bands.iter_mut().for_each(|lane| lane.solve(bar_samples, quarter));
        if let Some(split) = self.split.as_deref().filter(|_| whole.deep) {
            for (h, step) in whole.sums.iter_mut().enumerate() {
                let middle = h as i64 * HOP + HOP / 2;
                let gains = core::array::from_fn(|b| bands.get(b).map_or(1.0, |lane| pow(10.0, Lane::at(&lane.corr, &lane.jumps, middle, 0.0) / 20.0)));
                if let Some(by) = split.turned_by(h, gains) {
                    step[1] *= by;
                }
            }
        }
        whole.solve(bar_samples, quarter);
    }
    /// Records the current piece of a tool that splits: what went out, the
    /// bands added up without their corrections, and of each band the part its
    /// correction turns.
    pub(crate) fn record_split(&mut self, out: [&[f32]; 2], raw: &[[f64; CHUNK]; 2], turned: &[[[f64; CHUNK]; 2]]) {
        if !self.recording() {
            return;
        }
        let pos = self.pos;
        let Some(split) = &mut self.split else { return };
        for i in 0..out[0].len() {
            let parts = core::array::from_fn(|b| turned.get(b).map_or([0.0; 2], |t| [t[0][i], t[1][i]]));
            split.add(pos + i as i64, [out[0][i] as f64, out[1][i] as f64], [raw[0][i], raw[1][i]], parts, turned.len());
        }
    }
    pub(crate) fn room(&mut self, steps: usize) {
        self.lanes.iter_mut().for_each(|lane| lane.room(steps));
        if let Some(split) = &mut self.split {
            split.steps.reserve(steps.saturating_sub(split.steps.len()));
        }
    }
    pub fn reset(&mut self) {
        if let Some(split) = &mut self.split {
            split.weights = Default::default();
            if !self.replay {
                split.steps.clear();
            }
        }
        for lane in &mut self.lanes {
            lane.reset();
            lane.over = None;
            if !self.replay {
                lane.sums.clear();
                lane.fine.clear();
                lane.corr.clear();
                lane.input.clear();
                lane.jumps.clear();
                lane.input_jumps.clear();
                lane.first_sound = None;
                lane.floor = 0.0;
            }
        }
    }
    /// Whether this pass measures: the values are still the running estimate, or
    /// the song is heard a second time under the stored ones.
    pub fn recording(&self) -> bool {
        !self.replay || self.again
    }
    /// Records sample `i` of the current piece into a lane.
    #[inline]
    pub fn record(&mut self, lane: usize, i: usize, before: (f32, f32), after: (f32, f32)) {
        if self.recording() {
            let pos = self.pos + i as i64;
            self.lanes[lane].add(pos, before.0, before.1, after.0, after.1);
        }
    }
    /// Records the current piece into a lane in one go.
    #[inline]
    pub fn record_piece(&mut self, lane: usize, dl: &[f32], dr: &[f32], wl: &[f32], wr: &[f32]) {
        if self.recording() {
            let pos = self.pos;
            self.lanes[lane].add_piece(pos, dl, dr, wl, wr);
        }
    }
    /// Switches to the running estimate from position `pos` on, keeping the
    /// values already used, so nothing jumps.
    pub(crate) fn go_live(&mut self, pos: i64) {
        if !self.replay {
            return;
        }
        self.replay = false;
        self.again = false;
        if let Some(split) = &mut self.split {
            split.steps.clear();
        }
        let h = (pos.max(0) / HOP) as usize + 1;
        for lane in &mut self.lanes {
            lane.corr.truncate(h);
            lane.input.truncate(h);
            lane.jumps.clear();
            lane.input_jumps.clear();
            lane.sums.clear();
            lane.fine.clear();
            lane.first_sound = None;
        }
    }
    fn prepare(&mut self, lane: usize, pos: i64) {
        if !self.replay {
            let h = (pos.max(0) / HOP) as usize;
            let bar = self.bar_samples;
            self.lanes[lane].extend(h, bar);
        }
    }
    /// Correction in dB that keeps loudness after equal to loudness before.
    pub fn corr_db(&mut self, lane: usize, i: usize) -> f64 {
        let pos = self.pos + i as i64;
        self.corr_db_at(lane, pos)
    }
    pub(crate) fn corr_db_at(&mut self, lane: usize, pos: i64) -> f64 {
        self.prepare(lane, pos);
        self.lanes[lane].used(pos).0
    }
    /// `input_lufs` at the last point of the song's grid of pieces, so that it
    /// does not depend on where a piece was cut.
    pub fn grid_input_lufs(&mut self, lane: usize) -> f64 {
        let pos = self.pos - self.pos.rem_euclid(crate::tool::CHUNK as i64);
        self.prepare(lane, pos);
        self.lanes[lane].used(pos).1
    }
    /// Loudness of the input around this position, in LUFS.
    pub fn input_lufs(&mut self, lane: usize, i: usize) -> f64 {
        let pos = self.pos + i as i64;
        self.prepare(lane, pos);
        self.lanes[lane].used(pos).1
    }
    pub fn gain(&mut self, lane: usize, i: usize, extra_db: f64) -> f64 {
        gain_fast(self.corr_db(lane, i) + extra_db)
    }
}
