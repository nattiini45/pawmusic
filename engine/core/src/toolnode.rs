//! The core's half of one tool: automation and smoothing, key pieces, bypass,
//! mix, channel scope, automatic level and the guard against bad numbers.

#[path = "attack_scope.rs"]
mod attack_scope;
#[path = "range.rs"]
pub(crate) mod range;

use attack_scope::AttackScope;
use range::Ranges;

use crate::auto::AutoBus;
use crate::graph::{Seam, BLOCK};
use crate::lane::Curve;
use crate::math::{flush32, gain_fast};
use crate::session::{Stage, Target, STD};
use crate::tool::{Control, Io, Params, Scale, Tool, CHUNK, RATE};

/// 10 ms: knob moves and bypass move over this long.
pub const RAMP: usize = 480;
/// The scope choices from here on split in time instead of in the stereo picture.
const ATTACK_SCOPE: usize = 5;

fn splits_in_time(scope: f64) -> bool {
    scope as usize >= ATTACK_SCOPE
}

#[derive(Clone, Copy)]
struct Knob {
    now: f64,
    goal: f64,
    step: f64,
    left: u32,
}

impl Knob {
    fn new(v: f64) -> Knob {
        Knob { now: v, goal: v, step: 0.0, left: 0 }
    }
    fn set(&mut self, v: f64, smooth: bool) {
        self.goal = v;
        if smooth {
            self.left = (RAMP / CHUNK) as u32;
            self.step = (v - self.now) / self.left as f64;
        } else {
            self.now = v;
            self.left = 0;
        }
    }
    fn tick(&mut self) -> f64 {
        if self.left > 0 {
            self.left -= 1;
            self.now = if self.left == 0 { self.goal } else { self.now + self.step };
        }
        self.now
    }
}

/// The fader of the track a tool sits on, as far as the tool may know it.
pub(crate) struct OwnFader {
    pub gain_db: f64,
    pub on: bool,
    pub curve: Curve,
    /// Whether the song's volume automation applies.
    pub read: bool,
}

impl OwnFader {
    fn db(&self, sample: f64) -> f64 {
        if !self.on {
            -120.0
        } else if self.curve.is_empty() || !self.read {
            self.gain_db
        } else {
            self.curve.at(sample)
        }
    }
}

/// Stands where `adopt` puts the running instance of an unchanged tool.
struct Unmade;

impl Tool for Unmade {
    fn reset(&mut self) {}
    fn process(&mut self, _io: &mut Io) {
        debug_assert!(false, "an unchanged tool was not taken over");
    }
}

pub struct ToolNode {
    /// The instance is still to be taken over from the build before.
    pub(crate) unmade: bool,
    /// Taken out of the song while it played: kept, on bypass, only for its delay.
    pub(crate) gone: bool,
    pub stage: Stage,
    pub tool: Box<dyn Tool>,
    /// Flat values, then the standard controls.
    knobs: Vec<Knob>,
    params: Params,
    std_now: [f64; 5],
    std_was: [f64; 5],
    offsets: Vec<(usize, usize)>,
    /// Edge index of each key slot.
    pub(crate) key_edges: Vec<Option<usize>>,
    keys: Vec<Option<[f32; CHUNK * 2]>>,
    pub(crate) dry: [Vec<f32>; 2],
    dry_at: usize,
    /// Made when the scope is "attack" or "sustain".
    attack: Option<Box<AttackScope>>,
    /// Made when the stage has ranges.
    ranges: Option<Box<Ranges>>,
    /// The tool's delay, and that of the range filter.
    pub latency: usize,
    /// Samples per quarter note, handed to the tool.
    pub(crate) quarter: f64,
    /// The recording the tool was built with.
    pub(crate) sound: Option<std::rc::Rc<crate::data::Sound>>,
    /// Set on the tools of a track.
    pub(crate) own: Option<OwnFader>,
    pub auto: AutoBus,
    pub meters: Vec<f32>,
    fresh: bool,
    /// A knob is moving, or moved in the last piece.
    moving: bool,
    /// Fully bypassed, so the tool is left alone.
    asleep: bool,
    /// Samples a woken tool is fed before its bypass starts to fade out.
    warm: usize,
    pub(crate) faulted: Option<i64>,
}

impl ToolNode {
    /// `running` is the latency of an instance of the same stage that `adopt`
    /// will hand over, so that none is made here.
    pub fn new(stage: Stage, bar_samples: f64, running: Option<usize>) -> ToolNode {
        let mut flat = stage.values.clone();
        let mut offsets = Vec::new();
        let mut groups = Vec::new();
        for (g, items) in stage.groups.iter().enumerate() {
            let width = stage.def.groups[g].controls.len();
            offsets.push((flat.len(), width));
            let mut rows = Vec::new();
            for item in items {
                flat.extend(&item.values);
                rows.push(item.values.clone());
            }
            groups.push((width, rows));
        }
        let params = Params::new(stage.values.clone(), groups);
        let tool: Box<dyn Tool> = if running.is_some() { Box::new(Unmade) } else { (stage.def.make)(&params) };
        let latency = running.unwrap_or_else(|| tool.latency());
        let mut knobs: Vec<Knob> = flat.iter().map(|&v| Knob::new(v)).collect();
        knobs.extend(stage.std.iter().map(|&v| Knob::new(v)));
        let slots = 1 + stage.groups.iter().map(Vec::len).sum::<usize>();
        let lanes = if stage.def.auto.level || stage.def.auto.lanes > 0 { 1 + stage.def.auto.lanes } else { 0 };
        let meters = vec![0.0; stage.def.meters.len()];
        let ranges = (!stage.ranges.is_empty()).then(|| Box::new(Ranges::new(&stage.ranges, latency, slots)));
        let mut node = ToolNode {
            unmade: running.is_some(),
            gone: false,
            tool,
            knobs,
            params,
            std_now: stage.std,
            std_was: stage.std,
            offsets,
            key_edges: vec![None; slots],
            keys: vec![None; slots],
            dry: [vec![0.0; latency], vec![0.0; latency]],
            dry_at: 0,
            attack: splits_in_time(stage.std[2]).then(|| Box::new(AttackScope::new(latency))),
            latency: latency + ranges.as_ref().map_or(0, |r| range::DELAY + r.after()),
            ranges,
            quarter: RATE / 2.0,
            sound: None,
            own: None,
            auto: {
                let mut auto = AutoBus::new(lanes, bar_samples);
                auto.deepen(stage.sound >= 3);
                auto
            },
            meters,
            fresh: true,
            moving: true,
            asleep: false,
            warm: 0,
            faulted: None,
            stage,
        };
        node.keep_split();
        node
    }

    /// Whether the level of the whole tool is set at some point of the song.
    fn levelled(&self) -> bool {
        self.stage.std[3] >= 0.5 || self.stage.lanes.iter().any(|l| l.0 == Target::Std(3))
    }

    /// A tool that splits keeps what it sends out, to level the whole behind
    /// its bands.
    fn keep_split(&mut self) {
        if self.levelled() && self.tool.splits() {
            self.auto.splits();
        }
    }

    /// The delay of the tool itself, without that of its range filter.
    pub(crate) fn tool_latency(&self) -> usize {
        self.latency - self.ranges.as_ref().map_or(0, |r| range::DELAY + r.after())
    }

    /// Hands the tool its recording and notes; the song's tempo is set first.
    pub(crate) fn load(&mut self) {
        self.sound = self.stage.file.as_deref().and_then(crate::data::find);
        let notes = crate::data::timed(&self.stage.notes, self.quarter);
        self.tool.load(&crate::data::StageData { sound: self.sound.clone(), notes });
    }

    pub(crate) fn measures_twice(&self) -> bool {
        !self.auto.lanes.is_empty() && self.tool.measures_twice(&self.params)
    }

    /// Whether what comes out depends on values measured over the song.
    pub(crate) fn applies_levels(&self) -> bool {
        let bypassed = self.stage.std[0] >= 1.0 && self.stage.lanes.iter().all(|l| l.0 != Target::Std(0));
        !self.gone && !bypassed && !self.auto.lanes.is_empty() && (self.levelled() || self.stage.def.auto.lanes > 0 || self.measures_twice())
    }

    pub(crate) fn own_gain_db(&self, sample: f64) -> f64 {
        self.own.as_ref().map_or(0.0, |f| f.db(sample))
    }

    fn flat_count(&self) -> usize {
        self.knobs.len() - STD.len()
    }

    fn index(&self, target: Target) -> usize {
        match target {
            Target::Top(i) => i,
            Target::Item(g, item, c) => {
                let (start, width) = self.offsets[g];
                start + item * width + c
            }
            Target::Std(i) => self.flat_count() + i,
        }
    }

    /// Switches and choices change at once; everything else moves in 10 ms.
    /// Bypass is a switch that still moves, so it never clicks.
    fn steps(&self, index: usize) -> bool {
        let def = self.stage.def;
        let discrete = |c: &Control| matches!(c.scale, Scale::Switch | Scale::Choice);
        let flat = self.flat_count();
        if index >= flat {
            return index != flat && discrete(STD[index - flat]);
        }
        if index < def.controls.len() {
            return discrete(&def.controls[index]);
        }
        self.offsets.iter().enumerate().rev().find(|(_, &(start, _))| index >= start).is_some_and(|(g, &(start, width))| discrete(&def.groups[g].controls[(index - start) % width.max(1)]))
    }

    /// Samples a fresh instance must hear before what it makes is whole: a
    /// filter as long as twice its delay is full only then.
    pub(crate) fn fill(&self) -> usize {
        2 * self.latency
    }

    /// Whether this is `other`'s tool set to another of its sounds: another
    /// version, or another value of a choice between sounds.
    pub(crate) fn sounds_unlike(&self, other: &ToolNode) -> bool {
        let (a, b) = (&self.stage, &other.stage);
        a.def.kind == b.def.kind
            && (a.def.version != b.def.version || a.def.controls.iter().enumerate().any(|(k, c)| !c.lines.is_empty() && a.values[k] != b.values[k]))
    }

    /// What `fill` is when it takes over from another sound.
    pub(crate) fn fill_as_sound(&self) -> usize {
        self.fill().max(self.tool.build_up())
    }

    /// A knob move from a person or an agent while playing.
    pub fn set(&mut self, target: Target, value: f64) {
        let index = self.index(target);
        let smooth = !self.steps(index);
        self.knobs[index].set(value, smooth);
        self.moving = true;
        if self.asleep && target == Target::Std(0) && value < 1.0 {
            self.warm = self.fill();
        }
        if target == Target::Std(2) && splits_in_time(value) != splits_in_time(self.stage.std[2]) {
            if self.attack.is_none() {
                self.attack = Some(Box::new(AttackScope::new(self.dry[0].len())));
            }
            self.restart();
        }
        // Keep the stored settings in step, so a later rebuild compares right.
        match target {
            Target::Std(i) => self.stage.std[i] = value,
            Target::Top(i) => self.stage.values[i] = value,
            Target::Item(g, item, c) => self.stage.groups[g][item].values[c] = value,
        }
    }

    /// A tool added while playing starts bypassed and fades in.
    pub fn fade_in(&mut self) {
        let index = self.flat_count();
        self.knobs[index].now = 1.0;
        self.std_now[0] = 1.0;
        self.std_was[0] = 1.0;
        let goal = self.knobs[index].goal;
        self.knobs[index].set(goal, true);
        self.moving = true;
        self.fresh = false;
    }

    /// Between a split in time and any other scope the tool hears something
    /// else from one sample to the next, and what it still holds no longer fits.
    /// It starts afresh and fades in once it has filled up again.
    fn restart(&mut self) {
        self.tool.reset();
        if let Some(a) = &mut self.attack {
            a.reset();
        }
        if !self.fresh && self.knobs[self.flat_count()].goal < 1.0 {
            self.fade_in();
            self.warm = self.fill();
        }
    }

    /// Takes over the running state of the same tool from the previous build.
    pub(crate) fn adopt(&mut self, old: &mut ToolNode) {
        self.dry_at = old.dry_at;
        let bar = self.auto.bar_samples;
        self.auto = core::mem::take(&mut old.auto);
        self.auto.bar_samples = bar;
        self.auto.deepen(self.stage.sound >= 3);
        self.keep_split();
        for i in 0..self.knobs.len() {
            let goal = self.knobs[i].goal;
            let smooth = !self.steps(i);
            if let Some(o) = old.knobs.get(i) {
                self.knobs[i] = *o;
                self.knobs[i].set(goal, smooth);
            }
        }
        self.params.clone_from(&old.params);
        self.std_now = old.std_now;
        self.std_was = old.std_was;
        self.fresh = old.fresh;
        self.moving = true;
        // The new instance has heard nothing, asleep before or not.
        self.warm = if old.asleep && self.knobs[self.flat_count()].goal < 1.0 { self.fill() } else { 0 };
        if splits_in_time(old.stage.std[2]) == splits_in_time(self.stage.std[2]) {
            core::mem::swap(&mut self.attack, &mut old.attack);
        } else {
            self.restart();
        }
        if let (Some(new), Some(held)) = (&mut self.ranges, &mut old.ranges) {
            held.retarget(new);
            core::mem::swap(new, held);
        }
        self.tool.update(&self.params);
    }

    pub fn reset(&mut self) {
        self.tool.reset();
        for c in &mut self.dry {
            c.fill(0.0);
        }
        self.dry_at = 0;
        if let Some(a) = &mut self.attack {
            a.reset();
        }
        if let Some(r) = &mut self.ranges {
            r.reset();
        }
        for k in &mut self.knobs {
            k.now = k.goal;
            k.left = 0;
        }
        self.auto.reset();
        self.fresh = true;
        self.asleep = false;
        self.warm = 0;
        self.faulted = None;
    }

    /// Sets the control values for output positions `from..to`.
    fn values(&mut self, from: i64, to: i64) {
        let flat = self.flat_count();
        let mut changed = self.fresh;
        // Settled knobs stay as they are, so they are looked at only while one moves.
        let ticked = self.moving || self.fresh;
        if ticked {
            for i in 0..flat {
                let v = self.knobs[i].tick();
                self.params.was[i] = self.params.now[i];
                if v != self.params.now[i] {
                    self.params.now[i] = v;
                    changed = true;
                }
            }
            for i in 0..STD.len() {
                // Bypass waits while a woken tool fills up.
                let v = if i == 0 && self.warm > 0 {
                    self.warm = self.warm.saturating_sub((to - from) as usize);
                    self.std_now[0]
                } else {
                    self.knobs[flat + i].tick()
                };
                self.std_was[i] = self.std_now[i];
                self.std_now[i] = v;
            }
        }
        for k in 0..self.stage.lanes.len() {
            let target = self.stage.lanes[k].0;
            let curve: &Curve = &self.stage.lanes[k].1;
            let (a, b) = (curve.at((from - 1) as f64), curve.at((to - 1) as f64));
            match target {
                Target::Std(i) => {
                    self.std_was[i] = a;
                    self.std_now[i] = b;
                }
                _ => {
                    let i = self.index(target);
                    self.params.was[i] = a;
                    if b != self.params.now[i] {
                        changed = true;
                    }
                    self.params.now[i] = b;
                }
            }
        }
        if self.fresh {
            self.params.was.clone_from(&self.params.now);
            if self.stage.lanes.iter().all(|l| !matches!(l.0, Target::Std(_))) {
                self.std_was = self.std_now;
            }
            self.fresh = false;
        }
        if ticked {
            self.moving = self.warm > 0 || self.knobs.iter().any(|k| k.left > 0) || self.params.was != self.params.now || self.std_was != self.std_now;
        }
        if changed {
            self.tool.update(&self.params);
        }
    }

    /// Processes one delay-matched block. `start` is where the first input
    /// sample is by the graph's clock; `seam` says where that is in the song.
    pub fn run(&mut self, inputs: &[[f32; 2 * BLOCK]], out: &mut [f32; 2 * BLOCK], start: i64, seam: Seam) {
        let latency = self.latency as i64;
        // Without a key plugged in the key slots stay empty.
        let keyed = self.key_edges.iter().any(Option::is_some);
        let bypass_automated = self.stage.lanes.iter().any(|l| l.0 == Target::Std(0));
        // A filter after the tool makes what comes out later than the tool itself.
        let after = self.ranges.as_ref().map_or(0, |r| r.after()) as i64;
        let mut done = 0;
        while done < BLOCK {
            let (pos, run) = seam.at(start + done as i64 - latency + after);
            let n = (CHUNK - pos.rem_euclid(CHUNK as i64) as usize).min(BLOCK - done).min(run);
            self.values(pos, pos + n as i64);
            // A tool bypassed for good costs only its delay. It forgets what it
            // heard, so it starts clean when it is switched back on.
            let off = !bypass_automated && self.std_was[0] >= 1.0 && self.std_now[0] >= 1.0 && self.knobs[self.flat_count()].goal >= 1.0;
            if off != self.asleep {
                if off {
                    self.tool.reset();
                    if let Some(a) = &mut self.attack {
                        a.reset();
                    }
                    if let Some(r) = &mut self.ranges {
                        r.forget();
                        self.dry.iter_mut().for_each(|c| c.fill(0.0));
                    }
                    self.meters.fill(0.0);
                }
                self.asleep = off;
            }
            if off {
                let mut heard = [[0.0f32; CHUNK]; 2];
                heard[0][..n].copy_from_slice(&inputs[0][done..done + n]);
                heard[1][..n].copy_from_slice(&inputs[0][BLOCK + done..BLOCK + done + n]);
                let mut dry = [[0.0f32; CHUNK]; 2];
                match &mut self.ranges {
                    Some(r) => {
                        r.hold(&heard, &mut dry, n);
                        r.rest(&mut dry, n);
                    }
                    None => self.delay_dry(&heard, &mut dry, n),
                }
                for (c, dry) in dry.iter().enumerate() {
                    for (o, &v) in out[c * BLOCK + done..c * BLOCK + done + n].iter_mut().zip(dry) {
                        *o = flush32(v);
                    }
                }
                done += n;
                continue;
            }
            if keyed {
                for (slot, edge) in self.key_edges.iter().enumerate() {
                    self.keys[slot] = edge.map(|e| {
                        let mut k = [0.0f32; CHUNK * 2];
                        k[..n].copy_from_slice(&inputs[e][done..done + n]);
                        k[CHUNK..CHUNK + n].copy_from_slice(&inputs[e][BLOCK + done..BLOCK + done + n]);
                        k
                    });
                }
                if let Some(r) = &mut self.ranges {
                    r.delay_keys(&mut self.keys, n);
                }
            }
            // The tool works on this piece in place.
            let mut wet = [[0.0f32; CHUNK]; 2];
            wet[0][..n].copy_from_slice(&inputs[0][done..done + n]);
            wet[1][..n].copy_from_slice(&inputs[0][BLOCK + done..BLOCK + done + n]);
            // With ranges the tool gets only those; the whole sound goes round it.
            let mut whole = [[0.0f32; CHUNK]; 2];
            if let Some(r) = &mut self.ranges {
                r.hold(&wet, &mut whole, n);
                r.split(&mut wet, n, seam.at(start + done as i64).0);
            }
            // What the tool is given, in time with its output.
            let mut dry = [[0.0f32; CHUNK]; 2];
            self.delay_dry(&wet, &mut dry, n);
            let scope = self.std_now[2] as usize;
            let split_in_time = scope >= ATTACK_SCOPE;
            if let Some(a) = self.attack.as_mut().filter(|_| split_in_time) {
                a.split(&mut wet, n, pos, scope > ATTACK_SCOPE);
            } else if scope != 0 {
                for i in 0..n {
                    let (l, r) = (wet[0][i] as f64, wet[1][i] as f64);
                    let x = match scope {
                        1 => (l + r) * 0.5,
                        2 => (l - r) * 0.5,
                        3 => l,
                        _ => r,
                    } as f32;
                    wet[0][i] = x;
                    wet[1][i] = x;
                }
            }
            self.auto.pos = pos;
            let own_gain_db = self.own_gain_db(pos as f64);
            {
                let [wl, wr] = &mut wet;
                let mut io = Io { left: &mut wl[..n], right: &mut wr[..n], params: &self.params, keys: &self.keys, meters: &mut self.meters, auto: &mut self.auto, frame: pos, quarter: self.quarter, own_gain_db };
                let quiet = !keyed && io.left.iter().chain(io.right.iter()).all(|&v| v == 0.0) && self.tool.settled();
                if self.faulted.is_none() && !quiet {
                    self.tool.process(&mut io);
                }
            }
            // The samples past the piece are zero, so the whole of it is looked at.
            if wet.iter().flatten().fold(false, |bad, v| bad | !(v.abs() <= f32::MAX)) {
                self.faulted = Some(pos);
                self.tool.reset();
            }
            // A tool that splits turns the phase of what it leaves alone, so
            // whatever is blended with its output is turned the same way. `all`
            // is the whole sound and `part` what the ranges gave the tool.
            let mut all = if self.ranges.is_some() { whole } else { dry };
            let mut part = dry;
            let turned = self.faulted.is_none() && self.blends(scope) && self.tool.unchanged(0, &mut all, n);
            if turned && self.ranges.is_some() {
                self.tool.unchanged(2, &mut part, n);
            }
            if self.faulted.is_some() {
                wet = dry;
            } else if let Some(a) = self.attack.as_ref().filter(|_| split_in_time) {
                if turned {
                    let mut rest = a.rest(&dry, n);
                    self.tool.unchanged(1, &mut rest, n);
                    for (wet, rest) in wet.iter_mut().zip(&rest) {
                        for (w, r) in wet[..n].iter_mut().zip(rest) {
                            *w += r;
                        }
                    }
                } else {
                    a.join(&dry, &mut wet, n);
                }
            } else if scope != 0 && turned {
                // Where the changed signal and the one the tool heard lie in the pair.
                let place = |v: f32| match scope {
                    1 => [v, v],
                    2 => [v, -v],
                    3 => [v, 0.0],
                    _ => [0.0, v],
                };
                let mut rest = dry;
                for i in 0..n {
                    let (l, r) = (dry[0][i], dry[1][i]);
                    let heard = place(match scope {
                        1 => (l + r) * 0.5,
                        2 => (l - r) * 0.5,
                        3 => l,
                        _ => r,
                    });
                    rest[0][i] -= heard[0];
                    rest[1][i] -= heard[1];
                }
                self.tool.unchanged(1, &mut rest, n);
                for i in 0..n {
                    let changed = place((wet[0][i] + wet[1][i]) * 0.5);
                    wet[0][i] = changed[0] + rest[0][i];
                    wet[1][i] = changed[1] + rest[1][i];
                }
            } else if scope != 0 {
                for i in 0..n {
                    let (l, r) = (dry[0][i] as f64, dry[1][i] as f64);
                    let x = (wet[0][i] as f64 + wet[1][i] as f64) * 0.5;
                    let (a, b) = match scope {
                        1 => (x + (l - r) * 0.5, x - (l - r) * 0.5),
                        2 => ((l + r) * 0.5 + x, (l + r) * 0.5 - x),
                        3 => (x, r),
                        _ => (l, x),
                    };
                    wet[0][i] = a as f32;
                    wet[1][i] = b as f32;
                }
            }
            self.match_level(&dry, &mut wet, n, pos);
            // What comes out if the tool changes nothing.
            let mut base = whole;
            if let Some(r) = &mut self.ranges {
                if self.faulted.is_some() {
                    wet = whole;
                } else if turned {
                    r.join(&all, &part, &mut wet, &mut base, n);
                } else {
                    r.join(&whole, &dry, &mut wet, &mut base, n);
                }
                dry = whole;
            }
            // Bypass goes to the sound as it came, Mix to the sound as the tool turns it.
            let against = if turned { all } else { dry };
            self.blend(&dry, &against, &mut wet, n);
            if after > 0 {
                self.blend(&dry, &against, &mut base, n);
                if let Some(r) = &mut self.ranges {
                    r.weigh(&base, &mut wet, n, pos);
                }
            }
            for (c, wet) in wet.iter().enumerate() {
                for (o, &v) in out[c * BLOCK + done..c * BLOCK + done + n].iter_mut().zip(wet) {
                    *o = flush32(v);
                }
            }
            done += n;
        }
    }

    fn delay_dry(&mut self, input: &[[f32; CHUNK]; 2], dry: &mut [[f32; CHUNK]; 2], n: usize) {
        let latency = self.dry[0].len();
        if latency == 0 {
            *dry = *input;
            return;
        }
        let mut done = 0;
        while done < n {
            let run = (n - done).min(latency - self.dry_at);
            for c in 0..2 {
                let ring = &mut self.dry[c][self.dry_at..self.dry_at + run];
                for (i, held) in ring.iter_mut().enumerate() {
                    dry[c][done + i] = *held;
                    *held = input[c][done + i];
                }
            }
            self.dry_at = (self.dry_at + run) % latency;
            done += run;
        }
    }

    /// The tool's automatic level and output gain on a piece.
    fn level(&mut self, wet: &mut [[f32; CHUNK]; 2], n: usize, pos: i64) {
        let auto_on = self.std_now[3] >= 0.5;
        let (was, now) = (self.std_was[4], self.std_now[4]);
        if auto_on && was == now {
            // The stored values are straight in dB over each cell of 16 samples
            // of the song, so the gain is worked out at its ends and ramped
            // between.
            let cell = pos - pos.rem_euclid(CHUNK as i64);
            let mut at = |p: i64| gain_fast(self.auto.corr_db_at(0, p) + now);
            let (a, b) = (at(cell - 1), at(cell + CHUNK as i64 - 1));
            if a != 1.0 || b != 1.0 {
                for wet in wet.iter_mut() {
                    for (i, x) in wet[..n].iter_mut().enumerate() {
                        let g = a + (b - a) * ((pos - cell + i as i64 + 1) as f64 / CHUNK as f64);
                        *x = (*x as f64 * g) as f32;
                    }
                }
            }
        } else if auto_on || was != 0.0 || now != 0.0 {
            for i in 0..n {
                let ramp = was + (now - was) * ((i + 1) as f64 / n as f64);
                let db = if auto_on { self.auto.corr_db(0, i) + ramp } else { ramp };
                if db != 0.0 {
                    let g = gain_fast(db);
                    wet[0][i] = (wet[0][i] as f64 * g) as f32;
                    wet[1][i] = (wet[1][i] as f64 * g) as f32;
                }
            }
        }
    }

    fn match_level(&mut self, dry: &[[f32; CHUNK]; 2], wet: &mut [[f32; CHUNK]; 2], n: usize, pos: i64) {
        self.auto.pos = pos;
        if self.stage.def.auto.level {
            self.auto.record_piece(0, &dry[0][..n], &dry[1][..n], &wet[0][..n], &wet[1][..n]);
            self.level(wet, n, pos);
        }
    }

    /// Whether anything is blended with the tool's output that has to be
    /// turned as the tool turns sound: by the stage's sound revision, a channel
    /// scope, ranges, or a Mix under 100 % now or on the way.
    fn blends(&self, scope: usize) -> bool {
        self.stage.sound >= 2
            && (scope != 0
                || self.ranges.is_some()
                || self.std_was[1] < 1.0
                || self.std_now[1] < 1.0
                || self.stage.lanes.iter().any(|l| l.0 == Target::Std(1)))
    }

    /// Mix and bypass.
    fn blend(&mut self, dry: &[[f32; CHUNK]; 2], against: &[[f32; CHUNK]; 2], wet: &mut [[f32; CHUNK]; 2], n: usize) {
        let steady = |k: usize| self.std_was[k] == self.std_now[k];
        if steady(0) && steady(1) && self.std_now[0] <= 0.0 {
            // A settled mix is one multiply-add along the piece.
            let mix = self.std_now[1];
            if mix < 1.0 {
                for (wet, against) in wet.iter_mut().zip(against) {
                    for (w, &d) in wet[..n].iter_mut().zip(&against[..n]) {
                        *w = (d as f64 + mix * (*w - d) as f64) as f32;
                    }
                }
            }
            return;
        }
        for i in 0..n {
            let ramp = |k: usize| self.std_was[k] + (self.std_now[k] - self.std_was[k]) * ((i + 1) as f64 / n as f64);
            let (bypass, mix) = (ramp(0), ramp(1));
            for c in 0..2 {
                let d = dry[c][i];
                let w = wet[c][i];
                let a = against[c][i];
                let y = if bypass >= 1.0 {
                    d
                } else {
                    let y = if mix >= 1.0 { w } else { (a as f64 + mix * (w - a) as f64) as f32 };
                    if bypass <= 0.0 { y } else { (y as f64 + bypass * (d - y) as f64) as f32 }
                };
                wet[c][i] = y;
            }
        }
    }
}
