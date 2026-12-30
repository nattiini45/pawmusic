//! Drums: every hit is found and laid down sample for sample where the map puts
//! it. Where a clip gets shorter, a hit is cut just before the next one, as a
//! sampler cuts it. Where it gets longer, the ring after the first 30 ms is carried
//! on: what rings by the phase-locked vocoder, the hiss by new noise with the
//! recorded spectrum (`vocoder::fresh_noise`), so a long tail never repeats.
//! It ends as the recording does just before the next hit, so nothing of that
//! hit is heard early.

use super::{split, vocoder, Heard, Map, Pair, Span};
use crate::math::{round, sin, PI};

const PRE_ROLL: usize = 16;
/// The attack that stays as recorded: 30 ms.
const KEEP: usize = 1440;
const CROSS: usize = 480;
/// A hit cut short fades over 4 ms.
const CUT: usize = 192;
/// The end of a longer hit that is the recording again: the tail's frames reach
/// this far ahead of the next hit and would bring its attack forward.
const LEAD: usize = 2048;
const SPLIT: split::Settings = split::Settings { span: 17, margin: 1.0 };

/// The recording moved along `map`, output samples `from..to`.
pub fn stretch(x: &Pair, heard: &mut Heard, map: &Map, from: usize, to: usize) -> Pair {
    let n = x[0].len();
    let len = map.length();
    let attacks = heard.drum_hits(x).to_vec();
    let mut cuts = vec![0usize];
    cuts.extend(attacks.iter().map(|&a| a.saturating_sub(PRE_ROLL)).filter(|&c| c > 0));
    cuts.push(n);
    cuts.dedup();
    let marks: Vec<usize> = cuts.iter().map(|&c| if c == n { len } else { (round(map.inverse(c as f64)).max(0.0) as usize).min(len) }).collect();
    let to = to.min(len);
    let from = from.min(to);
    let mut out = [vec![0.0f32; to - from], vec![0.0f32; to - from]];
    let whole = Span::whole(x);
    let longer = (0..cuts.len() - 1).any(|i| marks[i + 1].saturating_sub(marks[i]) > cuts[i + 1] - cuts[i]);
    let tail = if longer && to > from {
        let onsets: Vec<usize> = cuts[1..cuts.len() - 1].iter().map(|&c| c + PRE_ROLL).collect();
        let parts = heard.drum_split.get_or_insert_with(|| split::split(&whole, n, &SPLIT, 0, n));
        // Each hit starts the vocoder again: its attack is copied anyway.
        let mut ring = ringing(&parts.ringing, map, &onsets, from, to);
        let noise = vocoder::fresh_noise(&parts.hitting, &map.held(&onsets, 1440.0), len, from, to);
        for c in 0..2 {
            for (a, b) in ring[c].iter_mut().zip(&noise[c]) {
                *a += b;
            }
        }
        Some(ring)
    } else {
        None
    };
    for i in 0..cuts.len() - 1 {
        let (s0, s1, d0, d1) = (cuts[i], cuts[i + 1], marks[i], marks[i + 1]);
        if d1 <= d0 || d1 <= from || d0 >= to {
            continue;
        }
        let (length, recorded) = (d1 - d0, s1 - s0);
        let attack = if length <= recorded { length } else { (KEEP + PRE_ROLL).min(recorded) };
        let fade = CROSS.min(attack / 2);
        let back = if length > recorded { (LEAD + CROSS).min(recorded - attack) } else { 0 };
        let into = CROSS.min(back / 2);
        for t in d0.max(from)..d1.min(to) {
            let j = t - d0;
            let (mut l, mut r) = if j < attack { whole.get((s0 + j) as i64) } else { (0.0, 0.0) };
            if length < recorded {
                let left = length - j;
                let cut = CUT.min(length / 2);
                if left <= cut {
                    let g = (left - 1) as f32 / cut as f32;
                    (l, r) = (l * g, r * g);
                }
            }
            if length > recorded {
                if let Some(h) = &tail {
                    if j >= attack - fade {
                        let up = if j < attack { sin(0.5 * PI * (j - (attack - fade)) as f64 / fade.max(2).saturating_sub(1) as f64) } else { 1.0 };
                        let up = (up * up) as f32;
                        l = l * (1.0 - up) + h[0][t - from] * up;
                        r = r * (1.0 - up) + h[1][t - from] * up;
                    }
                }
                let left = length - j;
                if left <= back {
                    let into_recording = if left > back - into { sin(0.5 * PI * (back - left) as f64 / into as f64) } else { 1.0 };
                    let up = (into_recording * into_recording) as f32;
                    let (a, b) = whole.get((s1 - left) as i64);
                    l = l * (1.0 - up) + a * up;
                    r = r * (1.0 - up) + b * up;
                }
            }
            out[0][t - from] = l;
            out[1][t - from] = r;
        }
    }
    out
}

/// The ringing part, restarting the vocoder at every hit.
fn ringing(x: &Span, map: &Map, hits: &[usize], from: usize, to: usize) -> Pair {
    const SIZE: usize = 4096;
    const HOP: usize = 512;
    let len = map.length();
    let marks: Vec<f64> = hits.iter().map(|&h| map.inverse(h as f64)).collect();
    let mut resets = vec![0usize];
    resets.extend(marks.iter().map(|&m| crate::math::ceil((m - SIZE as f64 / 4.0).max(0.0) / HOP as f64) as usize));
    resets.dedup();
    let held = map.held(hits, SIZE as f64 / 2.0);
    vocoder::stretch(x, &held, len, &marks, &resets, &vocoder::Settings { size: SIZE, hop: HOP }, from, to)
}
