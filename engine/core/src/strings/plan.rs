//! Gives every note a string, and says whether it is picked, hammered on or slid to. A chord is fingered
//! as one hand shape, and a shape is chosen for what comes before it: the hand stays where it is, a
//! repeated note stays on its string, a run walks along one string and a leap leaves the old note ringing.

use super::{Settings, RATE};

const FRETS: i32 = 24;
const TOGETHER: i64 = 480; // notes within 10 ms are one chord
const OVERLAP: i64 = 1440; // 30 ms: shorter overlaps are a player's timing, not a hammer-on
const LEGATO: i64 = 12000; // 250 ms: longer overlaps mean both notes should ring
const HOLD_ON: i64 = 2160; // 45 ms: the fretting finger stays down for a pick this close
const BEAM: usize = 24;
const SHAPES: usize = 48;

#[derive(Clone, Copy)]
pub struct Note {
    pub start: i64,
    pub end: i64,
    pub pitch: i32,
    pub vel: f64,
    pub chan: u8,
}

pub struct Ctl {
    pub at: i64,
    pub number: i32,
    pub chan: u8,
    pub value: f64,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Pick,
    Hammer,
    Slide,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Pick => "pick",
            Kind::Hammer => "hammer",
            Kind::Slide => "slide",
        }
    }
}

#[derive(Clone, Copy)]
pub struct Stroke {
    pub note: usize,
    pub at: i64,
    pub end: i64,
    pub pitch: i32,
    pub vel: f64,
    pub chan: u8,
    pub string: usize,
    pub fret: i32,
    pub kind: Kind,
    pub down: bool,
    pub seed: u32,
    /// Index of the recording, for the recorded strings.
    pub region: usize,
    /// When the fretting hand lets go; None when the next stroke on the string arrives first.
    pub release: Option<i64>,
}

#[derive(Default)]
pub struct Report {
    pub needs: Vec<usize>,
    pub out_of_range: usize,
    pub crowded: usize,
}

#[derive(Clone)]
struct Shape {
    strings: Vec<usize>,
    cost: f64,
}

#[derive(Clone)]
struct State {
    cost: f64,
    back: usize,
    shape: usize,
    position: f64,
    pitch: [i32; super::STRINGS],
    at: [i64; super::STRINGS],
    end: [i64; super::STRINGS],
    last_end: i64,
}

fn shapes(group: &[Note], set: &Settings, report: &mut Report) -> Vec<Shape> {
    let strings = set.tuning.len();
    let named = set.get("fingering") >= 0.5;
    let options: Vec<Vec<usize>> = group
        .iter()
        .map(|n| {
            let fits = |s: &usize| (0..=FRETS).contains(&(n.pitch - set.tuning[*s]));
            if named && n.chan >= 1 && usize::from(n.chan) <= strings && fits(&(usize::from(n.chan) - 1)) {
                return vec![usize::from(n.chan) - 1];
            }
            (0..strings).filter(fits).collect()
        })
        .collect();
    let static_cost = |chosen: &[usize]| -> (f64, i32) {
        let frets: Vec<i32> = chosen.iter().zip(group).map(|(&s, n)| n.pitch - set.tuning[s]).collect();
        let fretted: Vec<i32> = frets.iter().copied().filter(|&f| f > 0).collect();
        let span = fretted.iter().max().map_or(0, |hi| hi - fretted.iter().min().copied().unwrap_or(*hi));
        (0.04 * f64::from(frets.iter().sum::<i32>()) + 0.25 * f64::from(span), span)
    };
    let mut found: Vec<Shape> = Vec::new();
    if group.len() <= strings {
        for reach in [4, FRETS] {
            let mut chosen = Vec::with_capacity(group.len());
            let mut visits = 0;
            search(&options, &mut chosen, &mut visits, &mut |c| {
                let (cost, span) = static_cost(c);
                if span <= reach {
                    found.push(Shape { strings: c.to_vec(), cost });
                }
            });
            if !found.is_empty() {
                break;
            }
        }
    }
    if found.is_empty() {
        // More notes than strings, or a note no string reaches: share strings and keep every note.
        let mut used = [false; super::STRINGS];
        let chosen: Vec<usize> = group
            .iter()
            .zip(&options)
            .map(|(n, opts)| {
                let free = opts.iter().copied().filter(|&s| !used[s]).last();
                let s = free.or_else(|| opts.last().copied()).unwrap_or_else(|| {
                    report.out_of_range += 1;
                    if n.pitch < set.tuning[0] { 0 } else { strings - 1 }
                });
                if used[s] {
                    report.crowded += 1;
                }
                used[s] = true;
                s
            })
            .collect();
        return vec![Shape { strings: chosen, cost: 0.0 }];
    }
    found.sort_by(|a, b| a.cost.total_cmp(&b.cost));
    found.truncate(SHAPES);
    found
}

fn search(options: &[Vec<usize>], chosen: &mut Vec<usize>, visits: &mut usize, take: &mut impl FnMut(&[usize])) {
    if chosen.len() == options.len() {
        take(chosen);
        return;
    }
    for &s in &options[chosen.len()] {
        if *visits > 20_000 {
            return;
        }
        if !chosen.contains(&s) {
            *visits += 1;
            chosen.push(s);
            search(options, chosen, visits, take);
            chosen.pop();
        }
    }
}

fn step(p: &State, shape: &Shape, group: &[Note], set: &Settings) -> State {
    let start = group[0].start;
    let legato = set.get("legato") >= 0.5;
    let mut next = p.clone();
    let mut cost = shape.cost;
    let frets: Vec<i32> = shape.strings.iter().zip(group).map(|(&s, n)| n.pitch - set.tuning[s]).collect();
    let fretted: Vec<f64> = frets.iter().filter(|&&f| f > 0).map(|&f| f64::from(f)).collect();
    let rest = (start - p.last_end).max(0) as f64 / RATE;
    if !fretted.is_empty() {
        let low = fretted.iter().copied().fold(f64::MAX, f64::min);
        let high = fretted.iter().copied().fold(0.0, f64::max);
        if low < p.position || high > p.position + 4.0 {
            next.position = if low < p.position { low } else { (high - 4.0).max(1.0) };
            cost += 0.6 * (next.position - p.position).abs() / (1.0 + 2.0 * rest);
        }
    }
    let want = set.get("position");
    if want >= 0.0 {
        cost += 0.8 * (next.position - want).abs();
    }
    for ((&s, note), &fret) in shape.strings.iter().zip(group).zip(&frets) {
        if fret == 0 && p.position > 5.0 {
            cost += 0.4;
        }
        let recent = |o: usize| p.pitch[o] >= 0 && start - p.at[o] < (1.2 * RATE) as i64;
        if (0..set.tuning.len()).any(|o| recent(o) && p.pitch[o] == note.pitch) {
            cost += if recent(s) && p.pitch[s] == note.pitch { -4.0 } else { 1.5 };
        } else if recent(s) {
            let apart = (note.pitch - p.pitch[s]).abs();
            let over = p.end[s] - start;
            if apart <= 2 && over <= LEGATO {
                cost -= 1.2;
                if legato && over >= OVERLAP {
                    cost -= 5.0;
                }
            } else if p.end[s] > start - (0.2 * RATE) as i64 {
                cost += 2.0;
            }
        }
    }
    for (&s, note) in shape.strings.iter().zip(group) {
        next.pitch[s] = note.pitch;
        next.at[s] = note.start;
        next.end[s] = note.end;
    }
    next.last_end = group.iter().map(|n| n.end).max().unwrap_or(start);
    next.cost = p.cost + cost;
    next
}

fn controller(controls: &[Ctl], number: i32, chan: u8, at: i64) -> bool {
    controls.iter().take_while(|c| c.at <= at).filter(|c| c.number == number && c.chan == chan).last().is_some_and(|c| c.value >= 64.0)
}

fn seed(note: &Note, string: usize) -> u32 {
    [note.start as u32, note.pitch as u32, string as u32].iter().fold(2_166_136_261u32, |h, &v| (h ^ v).wrapping_mul(16_777_619)) | 1
}

pub fn plan(notes: &[Note], controls: &[Ctl], set: &Settings, quarter: f64) -> (Vec<Stroke>, Report) {
    let mut report = Report::default();
    let mut order: Vec<usize> = (0..notes.len()).collect();
    order.sort_by_key(|&i| (notes[i].start, notes[i].pitch, i));
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for i in order {
        match groups.last_mut() {
            Some(g) if notes[i].start - notes[g[0]].start <= TOGETHER => g.push(i),
            _ => groups.push(vec![i]),
        }
    }
    let start = State {
        cost: 0.0,
        back: 0,
        shape: 0,
        position: if set.get("position") >= 0.0 { set.get("position").max(1.0) } else { 3.0 },
        pitch: [-1; super::STRINGS],
        at: [i64::MIN / 2; super::STRINGS],
        end: [i64::MIN / 2; super::STRINGS],
        last_end: 0,
    };
    let mut layers: Vec<(Vec<Shape>, Vec<State>)> = Vec::with_capacity(groups.len());
    for members in &groups {
        let group: Vec<Note> = members.iter().map(|&i| notes[i]).collect();
        let choices = shapes(&group, set, &mut report);
        let empty = [start.clone()];
        let before: &[State] = layers.last().map_or(&empty, |(_, s)| s);
        let mut states: Vec<State> = choices
            .iter()
            .enumerate()
            .filter_map(|(c, shape)| {
                before
                    .iter()
                    .enumerate()
                    .map(|(b, p)| {
                        let mut s = step(p, shape, &group, set);
                        s.back = b;
                        s.shape = c;
                        s
                    })
                    .min_by(|a, b| a.cost.total_cmp(&b.cost))
            })
            .collect();
        states.sort_by(|a, b| a.cost.total_cmp(&b.cost));
        states.truncate(BEAM);
        layers.push((choices, states));
    }
    let mut picked = vec![0usize; groups.len()];
    let mut at = 0;
    for (i, (_, states)) in layers.iter().enumerate().rev() {
        picked[i] = states[at].shape;
        at = states[at].back;
    }

    let legato = set.get("legato") >= 0.5;
    let strum = (set.get("strum_ms") * RATE / 1000.0) as i64;
    let mut strokes: Vec<Stroke> = Vec::with_capacity(notes.len());
    let mut last: [Option<usize>; super::STRINGS] = [None; super::STRINGS];
    for ((members, (choices, _)), &shape) in groups.iter().zip(&layers).zip(&picked) {
        let strings = &choices[shape].strings;
        let first = notes[members[0]].start;
        let chord = members.len() > 1;
        let grid = if chord { 2.0 } else { 4.0 };
        let down = (crate::math::round(first as f64 / quarter * grid) as i64).rem_euclid(2) == 0;
        let mut across: Vec<usize> = (0..members.len()).collect();
        across.sort_by_key(|&m| strings[m]);
        if !down {
            across.reverse();
        }
        for (rank, &m) in across.iter().enumerate() {
            let (i, string) = (members[m], strings[m]);
            let note = notes[i];
            let mut kind = Kind::Pick;
            if let Some(prev) = last[string].map(|p| &strokes[p]) {
                let apart = (note.pitch - prev.pitch).abs();
                let slide = controller(controls, 65, note.chan, note.start);
                let hammer = controller(controls, 68, note.chan, note.start);
                let over = prev.end - note.start;
                let held = (over >= OVERLAP && over <= LEGATO) || ((slide || hammer) && over >= -2 * OVERLAP);
                if !chord && held && apart > 0 && note.start - prev.at >= OVERLAP {
                    if slide && apart <= 12 {
                        kind = Kind::Slide;
                    } else if (hammer && apart <= 12) || (legato && apart <= 2) {
                        kind = Kind::Hammer;
                    }
                }
            }
            let spread = if chord { strum * rank as i64 / (members.len() as i64 - 1) } else { 0 };
            last[string] = Some(strokes.len());
            strokes.push(Stroke {
                note: i,
                at: note.start + spread,
                end: note.end.max(note.start + spread + 1),
                pitch: note.pitch,
                vel: note.vel,
                chan: note.chan,
                string,
                fret: note.pitch - set.tuning[string],
                kind,
                down,
                seed: seed(&note, string),
                region: usize::MAX,
                release: None,
            });
        }
    }
    strokes.sort_by_key(|k| (k.at, k.string));
    let mut following: [Option<i64>; super::STRINGS] = [None; super::STRINGS];
    for k in strokes.iter_mut().rev() {
        k.release = match following[k.string] {
            Some(next) if next - k.end <= HOLD_ON => None,
            _ => Some(k.end),
        };
        following[k.string] = Some(k.at);
    }
    (strokes, report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::Value;

    pub(super) fn guitar(settings: &str) -> Settings {
        let tuning = Value::Arr([40, 45, 50, 55, 59, 64].iter().map(|&p| Value::Num(f64::from(p))).collect());
        Settings::read("modelled", &crate::json::parse(settings).unwrap(), &tuning).unwrap()
    }

    fn note(beat: f64, beats: f64, pitch: i32) -> Note {
        Note { start: (beat * 24000.0) as i64, end: ((beat + beats) * 24000.0) as i64, pitch, vel: 100.0, chan: 0 }
    }

    fn strings(notes: &[Note], set: &Settings) -> Vec<usize> {
        let (strokes, _) = plan(notes, &[], set, 24000.0);
        let mut by_note: Vec<(usize, usize)> = strokes.iter().map(|k| (k.note, k.string)).collect();
        by_note.sort_unstable();
        by_note.into_iter().map(|(_, s)| s).collect()
    }

    #[test]
    fn a_chord_takes_one_string_per_note_within_reach_of_one_hand() {
        let c = [48, 52, 55, 60, 64].map(|p| note(0.0, 1.0, p));
        let (strokes, report) = plan(&c, &[], &guitar("{}"), 24000.0);
        let mut used: Vec<usize> = strokes.iter().map(|k| k.string).collect();
        used.sort_unstable();
        used.dedup();
        assert_eq!(used.len(), 5);
        let frets: Vec<i32> = strokes.iter().map(|k| k.fret).filter(|&f| f > 0).collect();
        assert!(frets.iter().max().unwrap() - frets.iter().min().unwrap() <= 4, "{frets:?}");
        assert_eq!((report.out_of_range, report.crowded), (0, 0));
    }

    #[test]
    fn a_repeated_note_stays_and_a_leap_leaves_the_old_note_ringing() {
        let part: Vec<Note> = [70, 63, 63, 70, 63, 63].iter().enumerate().map(|(i, &p)| note(i as f64 * 0.5, 0.48, p)).collect();
        let s = strings(&part, &guitar("{}"));
        assert_eq!(s[1], s[2]);
        assert_eq!(s[1], s[4]);
        assert_eq!(s[0], s[3]);
        assert_ne!(s[0], s[1]);
    }

    #[test]
    fn a_run_walks_along_one_string() {
        let part: Vec<Note> = [53, 54, 56].iter().enumerate().map(|(i, &p)| note(i as f64 * 0.25, 0.25, p)).collect();
        let s = strings(&part, &guitar("{}"));
        assert!(s.windows(2).all(|w| w[0] == w[1]), "{s:?}");
    }

    #[test]
    fn overlaps_hammer_on_and_controllers_choose_slide_or_a_wider_hammer() {
        let part = [note(0.0, 0.6, 57), note(0.5, 0.5, 59), note(2.0, 0.6, 57), note(2.5, 0.5, 59)];
        let slide = [Ctl { at: 40_000, number: 65, chan: 0, value: 127.0 }];
        let (strokes, _) = plan(&part, &slide, &guitar("{}"), 24000.0);
        let kinds: Vec<Kind> = strokes.iter().map(|k| k.kind).collect();
        assert_eq!(kinds, [Kind::Pick, Kind::Hammer, Kind::Pick, Kind::Slide]);
        assert_eq!(strokes[0].release, None);
        let (strokes, _) = plan(&part, &[], &guitar(r#"{"legato": false}"#), 24000.0);
        assert!(strokes.iter().all(|k| k.kind == Kind::Pick));
        let apart = [note(0.0, 0.48, 57), note(0.5, 0.5, 59)];
        assert!(plan(&apart, &[], &guitar("{}"), 24000.0).0.iter().all(|k| k.kind == Kind::Pick));
    }

    #[test]
    fn channels_and_position_override_the_fingering() {
        let set = guitar(r#"{"fingering": "channels"}"#);
        let mut n = note(0.0, 1.0, 64);
        n.chan = 3;
        assert_eq!(strings(&[n], &set), [2]);
        let high = strings(&[note(0.0, 1.0, 64)], &guitar(r#"{"position": 9}"#));
        let low = strings(&[note(0.0, 1.0, 64)], &guitar(r#"{"position": 1}"#));
        assert!(high[0] < low[0], "{high:?} {low:?}");
    }

    #[test]
    fn a_strum_runs_across_the_strings_and_alternates_with_the_beat() {
        let part: Vec<Note> = [0.0, 0.5].iter().flat_map(|&b| [40, 47, 52].map(|p| note(b, 0.4, p))).collect();
        let (strokes, _) = plan(&part, &[], &guitar(r#"{"strum_ms": 20}"#), 24000.0);
        let order = |from: i64| -> Vec<usize> { strokes.iter().filter(|k| k.at >= from && k.at < from + 12000).map(|k| k.string).collect() };
        let down = order(0);
        assert!(down.windows(2).all(|w| w[0] < w[1]), "{down:?}");
        assert!(order(12000).windows(2).all(|w| w[0] > w[1]));
        assert_eq!(strokes.iter().map(|k| k.at).take(3).max(), Some(960));
    }

    #[test]
    fn notes_no_string_reaches_are_kept_and_counted() {
        let (strokes, report) = plan(&[note(0.0, 1.0, 30)], &[], &guitar("{}"), 24000.0);
        assert_eq!((strokes.len(), strokes[0].string, strokes[0].fret, report.out_of_range), (1, 0, -10, 1));
        let cluster: Vec<Note> = (60..68).map(|p| note(0.0, 1.0, p)).collect();
        let (strokes, report) = plan(&cluster, &[], &guitar("{}"), 24000.0);
        assert_eq!(strokes.len(), 8);
        assert!(report.crowded > 0);
    }
}
