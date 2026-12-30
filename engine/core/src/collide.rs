//! Which tracks fight, where and when. Owner: part F.
//!
//! **An approximate hearing model**, good for pointing at places to listen to,
//! not a measurement of what a person hears. It assumes a full-scale sine is
//! played at 96 dB SPL.
//!
//! - Sound is read in channels one ERB wide (B. Glasberg and B. Moore,
//!   "Derivation of auditory filter shapes from notched-noise data", 1990).
//! - Each track's masking spreads on the Bark scale (E. Zwicker and
//!   E. Terhardt, 1980) with the level-dependent slopes of E. Terhardt,
//!   "Calculating virtual pitch", 1979, which also gives the threshold in quiet.
//! - A channel of track A is heard against track B by the straight line of the
//!   speech intelligibility index (ANSI S3.5-1997): nothing at 15 dB below B's
//!   masking, everything at 15 dB above it.
//! - A channel counts by its share of the track's own loudness (a power law,
//!   after Zwicker), so a fight over a range a track hardly uses counts little.
//!
//! **Strength** is the share of one track's loudness that another covers, 0 to 1.
//! Two equal sounds give 0.5.
//!
//! The host feeds each track after its fader, block by block, then asks for the
//! report. This runs off the audio thread and may allocate.

use crate::json::{self, n, obj, s, Value};
use crate::math::{gain_fast, log10, pow, round};
use crate::stft::Spectra;
use crate::tool::RATE;

pub const SIZE: usize = 4096;
pub const HOP: usize = 2048;
/// ERB numbers 2 to 40: about 55 Hz to 17 kHz.
const FIRST_ERB: f64 = 2.0;
const CHANNELS: usize = 39;
const FULL_SCALE_SPL: f64 = 96.0;
/// Loudness grows with intensity to this power.
const COMPRESSION: f64 = 0.23;
/// A track counts as sounding above this part of its loud frames.
const ACTIVE: f64 = 0.15;
/// Range groups of the picture: octaves around these centres.
const GROUPS: [f64; 9] = [63.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0];

fn erb_number(hz: f64) -> f64 {
    21.4 * log10(4.37 * hz / 1000.0 + 1.0)
}

fn erb_hz(number: f64) -> f64 {
    (pow(10.0, number / 21.4) - 1.0) * 1000.0 / 4.37
}

fn bark(hz: f64) -> f64 {
    13.0 * libm::atan(0.00076 * hz) + 3.5 * libm::atan((hz / 7500.0) * (hz / 7500.0))
}

fn quiet_spl(hz: f64) -> f64 {
    let k = hz / 1000.0;
    3.64 * pow(k, -0.8) - 6.5 * libm::exp(-0.6 * (k - 3.3) * (k - 3.3)) + 1e-3 * pow(k, 4.0)
}

fn centre(channel: usize) -> f64 {
    erb_hz(FIRST_ERB + channel as f64)
}

/// One frame of one track: the level of each channel and the masking it causes.
#[derive(Clone, Copy)]
struct Frame {
    level: [f32; CHANNELS],
    mask: [f32; CHANNELS],
}

const SILENCE: Frame = Frame { level: [-200.0; CHANNELS], mask: [-200.0; CHANNELS] };

struct Hearing {
    /// Channel of every bin, `CHANNELS` for bins outside.
    channel: Vec<usize>,
    z: [f64; CHANNELS],
    hz: [f64; CHANNELS],
}

impl Hearing {
    fn new() -> Hearing {
        let channel = (0..=SIZE / 2)
            .map(|k| {
                let e = round(erb_number(k as f64 * RATE / SIZE as f64) - FIRST_ERB);
                if k > 0 && e >= 0.0 && e < CHANNELS as f64 { e as usize } else { CHANNELS }
            })
            .collect();
        let mut hz = [0.0; CHANNELS];
        let mut z = [0.0; CHANNELS];
        for c in 0..CHANNELS {
            hz[c] = centre(c);
            z[c] = bark(hz[c]);
        }
        Hearing { channel, z, hz }
    }

    fn frame(&self, power: &[f64]) -> Frame {
        let mut sum = [0.0f64; CHANNELS + 1];
        for (k, &p) in power.iter().enumerate() {
            sum[self.channel[k]] += p;
        }
        let mut frame = SILENCE;
        let mut masking = [0.0f64; CHANNELS];
        for j in 0..CHANNELS {
            let spl = 10.0 * log10(sum[j].max(1e-30) / 0.5) + FULL_SCALE_SPL;
            frame.level[j] = spl as f32;
            if spl < -10.0 {
                continue;
            }
            let upward = (24.0 + 230.0 / self.hz[j] - 0.2 * spl).max(5.0);
            for (i, m) in masking.iter_mut().enumerate() {
                let distance = self.z[i] - self.z[j];
                let down = if distance >= 0.0 { upward * distance } else { -27.0 * distance };
                if down < 90.0 {
                    // 10^(dB/10).
                    *m += gain_fast(2.0 * (spl - down));
                }
            }
        }
        for i in 0..CHANNELS {
            frame.mask[i] = (10.0 * log10(masking[i].max(1e-30))) as f32;
        }
        frame
    }
}

struct Track {
    name: String,
    spectra: Spectra,
    frames: Vec<Frame>,
}

pub struct Collisions {
    bar_samples: f64,
    beats_per_bar: f64,
    /// Song sample of the first sample fed.
    start: f64,
    hearing: Hearing,
    tracks: Vec<Track>,
}

/// What the report covers.
pub struct Options {
    pub start_bar: f64,
    pub end_bar: f64,
    pub lo_hz: f64,
    pub hi_hz: f64,
    /// A bar counts when at least this share of a track's loudness is covered.
    pub sensitivity: f64,
    pub moments: usize,
    /// Only this many of the strongest pairs; 0 means all of them.
    pub limit: usize,
    /// Leave the bar-by-octave grid out, for a shorter report.
    pub picture: bool,
    /// Track name pairs; empty means every pair.
    pub pairs: Vec<(String, String)>,
}

impl Default for Options {
    fn default() -> Options {
        Options { start_bar: 0.0, end_bar: f64::INFINITY, lo_hz: 20.0, hi_hz: 20000.0, sensitivity: 0.2, moments: 4, limit: 0, picture: true, pairs: Vec::new() }
    }
}

fn options(v: &Value) -> Result<Options, String> {
    let mut o = Options::default();
    for (key, value) in v.obj() {
        let number = || value.num().ok_or_else(|| format!("{key} must be a number"));
        match key.as_str() {
            "start_bar" => o.start_bar = number()?,
            "end_bar" => o.end_bar = number()?,
            "lo_hz" => o.lo_hz = number()?,
            "hi_hz" => o.hi_hz = number()?,
            "sensitivity" => o.sensitivity = number()?,
            "moments" => o.moments = number()?.max(0.0) as usize,
            "limit" => o.limit = number()?.max(0.0) as usize,
            "picture" => o.picture = value.bool().ok_or("picture must be true or false")?,
            "pairs" => {
                for pair in value.arr() {
                    match (pair.arr().first().and_then(Value::str), pair.arr().get(1).and_then(Value::str)) {
                        (Some(a), Some(b)) => o.pairs.push((a.to_string(), b.to_string())),
                        _ => return Err("pairs is a list of [track, track]".into()),
                    }
                }
            }
            _ => return Err(format!("unknown option '{key}'; valid: start_bar, end_bar, lo_hz, hi_hz, sensitivity, moments, limit, picture, pairs")),
        }
    }
    if o.end_bar <= o.start_bar {
        return Err("end_bar must be after start_bar".into());
    }
    if o.lo_hz >= o.hi_hz {
        return Err("lo_hz must be below hi_hz".into());
    }
    if !(o.sensitivity > 0.0 && o.sensitivity <= 1.0) {
        return Err("sensitivity must be above 0 and at most 1".into());
    }
    Ok(o)
}

/// Two decimals are plenty for a reader, and keep the report small.
fn two(x: f64) -> Value {
    n(round(x * 100.0) / 100.0)
}

/// What one track loses to another, frame by frame.
struct Direction {
    covered: usize,
    by: usize,
    /// Share of the covered track's loudness lost, per selected frame.
    share: Vec<f64>,
    /// Mean share per bar, over the frames where the covered track sounds.
    history: Vec<f64>,
    fighting: Vec<bool>,
    total: f64,
}

/// The selected part of the song, read once for every pair.
struct Passage {
    first: usize,
    count: usize,
    first_bar: usize,
    bars: usize,
    channels: Vec<usize>,
    /// Loudness share of every channel and frame, and whether the track sounds.
    loud: Vec<Vec<[f64; CHANNELS]>>,
    total: Vec<Vec<f64>>,
    sounding: Vec<Vec<bool>>,
}

fn lost(level: f32, mask: f32) -> f64 {
    1.0 - ((level as f64 - mask as f64 + 15.0) / 30.0).clamp(0.0, 1.0)
}

impl Collisions {
    pub fn new(names: &[String], bar_samples: f64, beats_per_bar: f64, start: f64) -> Collisions {
        let tracks = names.iter().map(|name| Track { name: name.clone(), spectra: Spectra::new(SIZE, HOP), frames: Vec::new() }).collect();
        Collisions { bar_samples, beats_per_bar, start, hearing: Hearing::new(), tracks }
    }

    pub fn add(&mut self, track: usize, left: &[f32], right: &[f32]) -> bool {
        let Some(t) = self.tracks.get_mut(track) else { return false };
        let hearing = &self.hearing;
        let frames = &mut t.frames;
        t.spectra.push(left, right, |p| frames.push(hearing.frame(p)));
        true
    }

    /// Bar position of the centre of frame `k`.
    fn bar_of(&self, k: usize) -> f64 {
        (self.start + (k * HOP) as f64) / self.bar_samples
    }

    fn passage(&self, o: &Options) -> Passage {
        let length = self.tracks.iter().map(|t| t.frames.len()).max().unwrap_or(0);
        let inside: Vec<usize> = (0..length).filter(|&k| self.bar_of(k) >= o.start_bar && self.bar_of(k) < o.end_bar).collect();
        let first = inside.first().copied().unwrap_or(0);
        let count = inside.len();
        let first_bar = if count == 0 { 0 } else { self.bar_of(first).max(0.0) as usize };
        let bars = if count == 0 { 0 } else { self.bar_of(first + count - 1).max(0.0) as usize + 1 - first_bar };
        let channels: Vec<usize> = (0..CHANNELS).filter(|&c| self.hearing.hz[c] >= o.lo_hz && self.hearing.hz[c] <= o.hi_hz).collect();
        let quiet: Vec<f64> = (0..CHANNELS).map(|c| pow(10.0, quiet_spl(self.hearing.hz[c]) * COMPRESSION / 10.0)).collect();
        let mut loud = Vec::new();
        let mut total = Vec::new();
        let mut sounding = Vec::new();
        for t in &self.tracks {
            let mut rows = vec![[0.0; CHANNELS]; count];
            let mut sums = vec![0.0; count];
            for (row, (i, sum)) in rows.iter_mut().zip(sums.iter_mut().enumerate()) {
                let Some(frame) = t.frames.get(first + i) else { continue };
                for &c in &channels {
                    row[c] = (gain_fast(2.0 * COMPRESSION * frame.level[c] as f64) - quiet[c]).max(0.0);
                    *sum += row[c];
                }
            }
            let mut sorted: Vec<f64> = sums.iter().copied().filter(|&x| x > 0.0).collect();
            sorted.sort_by(f64::total_cmp);
            let high = sorted.get(sorted.len().saturating_sub(1) * 95 / 100).copied().unwrap_or(0.0);
            sounding.push(sums.iter().map(|&x| x > 2.0 && x > ACTIVE * high).collect());
            loud.push(rows);
            total.push(sums);
        }
        Passage { first, count, first_bar, bars, channels, loud, total, sounding }
    }

    fn direction(&self, p: &Passage, o: &Options, covered: usize, by: usize) -> Direction {
        let (a, b) = (&self.tracks[covered], &self.tracks[by]);
        let mut share = vec![0.0; p.count];
        let mut sums = vec![(0.0, 0usize); p.bars];
        for i in 0..p.count {
            if !p.sounding[covered][i] {
                continue;
            }
            let k = p.first + i;
            if let (Some(x), Some(y)) = (a.frames.get(k), b.frames.get(k)) {
                let mut lose = 0.0;
                for &c in &p.channels {
                    lose += p.loud[covered][i][c] * lost(x.level[c], y.mask[c]);
                }
                share[i] = lose / p.total[covered][i];
            }
            let bar = self.bar_of(k).max(0.0) as usize - p.first_bar;
            sums[bar].0 += share[i];
            sums[bar].1 += 1;
        }
        // A bar with only a blink of sound says nothing.
        let history: Vec<f64> = sums.iter().map(|&(sum, frames)| if frames >= 3 { sum / frames as f64 } else { 0.0 }).collect();
        let fighting: Vec<bool> = history.iter().map(|&h| h >= o.sensitivity).collect();
        let total = history.iter().zip(&fighting).filter(|x| *x.1).map(|x| *x.0).sum();
        Direction { covered, by, share, history, fighting, total }
    }

    fn pair_value(&self, p: &Passage, o: &Options, d: &Direction, reverse: &Direction) -> Value {
        // Frames in fighting bars where the covered track sounds.
        let frames: Vec<usize> = (0..p.count)
            .filter(|&i| p.sounding[d.covered][i] && d.fighting[self.bar_of(p.first + i).max(0.0) as usize - p.first_bar])
            .collect();
        let mean = |v: &[f64]| frames.iter().map(|&i| v[i]).sum::<f64>() / frames.len().max(1) as f64;
        let peak = frames.iter().map(|&i| d.share[i]).fold(0.0, f64::max);

        // Where in the spectrum, and the picture: bar by octave.
        let mut contribution = [0.0; CHANNELS];
        let mut picture = vec![[0.0; GROUPS.len()]; p.bars];
        let mut counted = vec![0usize; p.bars];
        for i in 0..p.count {
            if !p.sounding[d.covered][i] {
                continue;
            }
            let k = p.first + i;
            let bar = self.bar_of(k).max(0.0) as usize - p.first_bar;
            counted[bar] += 1;
            let (Some(x), Some(y)) = (self.tracks[d.covered].frames.get(k), self.tracks[d.by].frames.get(k)) else { continue };
            for &c in &p.channels {
                let v = p.loud[d.covered][i][c] * lost(x.level[c], y.mask[c]) / p.total[d.covered][i];
                if d.fighting[bar] {
                    contribution[c] += v;
                }
                let group = GROUPS.iter().position(|&g| self.hearing.hz[c] < g * core::f64::consts::SQRT_2).unwrap_or(GROUPS.len() - 1);
                picture[bar][group] += v;
            }
        }
        let top = contribution.iter().copied().fold(0.0, f64::max);
        let all: f64 = contribution.iter().sum::<f64>().max(1e-30);
        let mut ranges: Vec<(usize, usize, f64)> = Vec::new();
        for c in 0..CHANNELS {
            if contribution[c] < 0.25 * top || contribution[c] <= 0.0 {
                continue;
            }
            match ranges.last_mut() {
                Some(r) if r.1 + 1 == c => {
                    r.1 = c;
                    r.2 += contribution[c];
                }
                _ => ranges.push((c, c, contribution[c])),
            }
        }
        ranges.sort_by(|a, b| b.2.total_cmp(&a.2));
        let range = |r: &(usize, usize, f64)| {
            let lo = round(erb_hz(FIRST_ERB + r.0 as f64 - 0.5));
            let hi = round(erb_hz(FIRST_ERB + r.1 as f64 + 0.5));
            obj(vec![("lo_hz", n(lo)), ("hi_hz", n(hi)), ("share", two(r.2 / all))])
        };

        // Runs of fighting bars; `to` is the first bar after the run.
        let mut runs = Vec::new();
        let mut at = 0;
        while at < p.bars {
            if !d.fighting[at] {
                at += 1;
                continue;
            }
            let from = at;
            while at < p.bars && d.fighting[at] {
                at += 1;
            }
            let strength = d.history[from..at].iter().sum::<f64>() / (at - from) as f64;
            runs.push(obj(vec![("from", n((p.first_bar + from) as f64)), ("to", n((p.first_bar + at) as f64)), ("strength", two(strength))]));
        }

        // The moments that lose the most, at least a beat apart. Ranked by what
        // is lost, so a faint tail never leads the list.
        let apart = (self.bar_samples / self.beats_per_bar.max(1.0) / HOP as f64).max(1.0) as usize;
        let lost_at = |k: usize| d.share[k] * p.total[d.covered][k];
        let mut order: Vec<usize> = frames.iter().copied().filter(|&k| d.share[k] >= o.sensitivity).collect();
        order.sort_by(|&x, &y| lost_at(y).total_cmp(&lost_at(x)).then(x.cmp(&y)));
        let mut taken: Vec<usize> = Vec::new();
        for k in order {
            if taken.len() == o.moments {
                break;
            }
            if taken.iter().all(|&t| t.abs_diff(k) >= apart) {
                taken.push(k);
            }
        }
        let moments = taken
            .iter()
            .map(|&i| {
                let k = p.first + i;
                obj(vec![("bar", two(self.bar_of(k))), ("seconds", two((self.start + (k * HOP) as f64) / RATE)), ("strength", two(d.share[i]))])
            })
            .collect();

        let sounding = p.sounding[d.covered].iter().filter(|&&x| x).count();
        let mut items = vec![
            ("covered", s(&self.tracks[d.covered].name)),
            ("by", s(&self.tracks[d.by].name)),
            ("strength", two(mean(&d.share))),
            ("peak", two(peak)),
            ("reverse_strength", two(mean(&reverse.share))),
            ("share_of_time", two(frames.len() as f64 / sounding.max(1) as f64)),
            ("ranges", Value::Arr(ranges.iter().map(range).collect())),
            ("bars", Value::Arr(runs)),
            ("moments", Value::Arr(moments)),
            ("history", Value::Arr(d.history.iter().map(|&h| two(h)).collect())),
        ];
        if o.picture {
            let rows = picture.iter().zip(&counted).map(|(row, &c)| Value::Arr(row.iter().map(|&v| two(v / c.max(1) as f64)).collect()));
            items.push(("picture", Value::Arr(rows.collect())));
        }
        obj(items)
    }

    pub fn report(&self, o: &Options) -> Result<Value, String> {
        for (a, b) in &o.pairs {
            for name in [a, b] {
                if !self.tracks.iter().any(|t| &t.name == name) {
                    return Err(format!("there is no track called '{name}'"));
                }
            }
        }
        let p = self.passage(o);
        let wanted = |i: usize, j: usize| {
            let (a, b) = (&self.tracks[i].name, &self.tracks[j].name);
            o.pairs.is_empty() || o.pairs.iter().any(|(x, y)| (x == a && y == b) || (x == b && y == a))
        };
        let mut found: Vec<(f64, Value)> = Vec::new();
        for i in 0..self.tracks.len() {
            for j in i + 1..self.tracks.len() {
                if !wanted(i, j) {
                    continue;
                }
                let ab = self.direction(&p, o, i, j);
                let ba = self.direction(&p, o, j, i);
                let (d, reverse) = if ba.total > ab.total { (&ba, &ab) } else { (&ab, &ba) };
                if !d.fighting.iter().any(|&x| x) {
                    continue;
                }
                let value = self.pair_value(&p, o, d, reverse);
                found.push((value.get("strength").num().unwrap_or(0.0) * value.get("share_of_time").num().unwrap_or(0.0), value));
            }
        }
        found.sort_by(|a, b| b.0.total_cmp(&a.0));
        let nothing = found.is_empty();
        let count = found.len();
        if o.limit > 0 {
            found.truncate(o.limit);
        }
        Ok(obj(vec![
            ("approximate", Value::Bool(true)),
            ("model", s("ERB channels, level-dependent masking spread, audibility from -15 to +15 dB around masking; full scale assumed 96 dB SPL")),
            ("first_bar", n(p.first_bar as f64)),
            ("bar_count", n(p.bars as f64)),
            ("sensitivity", n(o.sensitivity)),
            ("picture_hz", Value::Arr(GROUPS.iter().map(|&g| n(g)).collect())),
            ("nothing_found", Value::Bool(nothing)),
            ("pairs_found", n(count as f64)),
            ("pairs", Value::Arr(found.into_iter().map(|x| x.1).collect())),
        ]))
    }
}

/// Audio handed to the exports: this many samples of left, then of right.
const CAPACITY: usize = 4096;

struct Shared {
    collisions: Option<Collisions>,
    buffer: Vec<f32>,
    text: Vec<u8>,
}

static mut SHARED: Option<Shared> = None;

#[allow(static_mut_refs)]
fn shared() -> &'static mut Shared {
    // The core is single threaded: every instance has its own memory.
    unsafe { SHARED.get_or_insert_with(|| Shared { collisions: None, buffer: vec![0.0; 2 * CAPACITY], text: Vec::new() }) }
}

fn say(text: String) -> *const u8 {
    let e = shared();
    e.text = text.into_bytes();
    e.text.as_ptr()
}

unsafe fn read(ptr: *const u8, len: usize) -> Result<Value, String> {
    core::str::from_utf8(core::slice::from_raw_parts(ptr, len)).map_err(|_| "Not UTF-8".to_string()).and_then(json::parse)
}

fn open(v: &Value) -> Result<Collisions, String> {
    let names: Vec<String> = v.get("tracks").arr().iter().filter_map(Value::str).map(str::to_string).collect();
    if names.len() != v.get("tracks").arr().len() || names.len() < 2 {
        return Err("tracks is a list of at least two names".into());
    }
    let bar_seconds = v.get("bar_seconds").num().unwrap_or(2.0);
    if !(bar_seconds > 0.0) {
        return Err("bar_seconds must be above 0".into());
    }
    let start = v.get("start_seconds").num().unwrap_or(0.0).max(0.0);
    Ok(Collisions::new(&names, bar_seconds * RATE, v.get("beats_per_bar").num().unwrap_or(4.0), start * RATE))
}

/// Starts a new analysis from `{tracks, bar_seconds, beats_per_bar,
/// start_seconds}`. Returns 0, or 1 with the reason in the text buffer.
///
/// # Safety
/// `ptr` and `len` name UTF-8 in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_collide_open(ptr: *const u8, len: usize) -> u32 {
    match read(ptr, len).and_then(|v| open(&v)) {
        Ok(c) => {
            shared().collisions = Some(c);
            0
        }
        Err(e) => {
            say(e);
            1
        }
    }
}

/// Where the host writes audio: 4096 samples of left, then 4096 of right.
#[no_mangle]
pub extern "C" fn paw_collide_buffer() -> *mut f32 {
    shared().buffer.as_mut_ptr()
}

/// Takes the next `frames` samples of a track (by index in `tracks`) from the buffer.
#[no_mangle]
pub extern "C" fn paw_collide_add(track: usize, frames: usize) -> u32 {
    let e = shared();
    let Some(c) = e.collisions.as_mut() else { return 1 };
    let frames = frames.min(CAPACITY);
    u32::from(!c.add(track, &e.buffer[..frames], &e.buffer[CAPACITY..CAPACITY + frames]))
}

/// The report as JSON for options `{start_bar, end_bar, lo_hz, hi_hz,
/// sensitivity, moments, limit, picture, pairs}`, or `{"error": …}`.
///
/// # Safety
/// `ptr` and `len` name UTF-8 in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_collide_report(ptr: *const u8, len: usize) -> *const u8 {
    let result = read(ptr, len).and_then(|v| {
        let o = options(&v)?;
        shared().collisions.as_ref().ok_or_else(|| "Nothing is open".to_string())?.report(&o)
    });
    say(json::text(&result.unwrap_or_else(|e| obj(vec![("error", s(&e))]))))
}

#[no_mangle]
pub extern "C" fn paw_collide_text_len() -> usize {
    shared().text.len()
}

/// Frees what the analysis held.
#[no_mangle]
pub extern "C" fn paw_collide_close() {
    shared().collisions = None;
}
