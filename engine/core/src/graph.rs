//! The song as a graph of nodes, processed one 128-sample block at a time.
//!
//! Every track, return and the master are chains of tool nodes. Keys and linked
//! groups add edges between chains. The core sorts the nodes so every input is
//! ready before it is used, refuses circles, and delays every path to match the
//! longest one that reaches the same node. Nothing here limits how many tracks,
//! keys, targets, group members or chain steps there are.

use std::collections::HashMap;

use crate::auto::{AutoBus, Lane};
use crate::delay::{DelayLine, FADE};
use crate::duck::Duck;
use crate::key::KeyMix;
use crate::lane::Curve;
use crate::math::{cos, db_to_lin, sin, PI};
use crate::session::{Combine, KeySpec, Session, Stage, Tap, Target};
use crate::tools;
use crate::tool::{CHUNK, EARLIER};
use crate::toolnode::{OwnFader, ToolNode, RAMP};

pub const BLOCK: usize = 128;
pub type Buf = [f32; 2 * BLOCK];
pub const ZERO: Buf = [0.0; 2 * BLOCK];

/// A send level on an edge.
struct Send {
    db: f64,
    curve: Curve,
    now: f64,
    fresh: bool,
}

struct Edge {
    from: usize,
    line: DelayLine,
    send: Option<Send>,
}

/// Fader, pan, mute and solo. Volume moves on every sample.
pub struct Fader {
    gain_db: f64,
    pan: f64,
    on: f64,
    goal: [f64; 3],
    step: [f64; 3],
    left: u32,
    gain_curve: Curve,
    pan_curve: Curve,
    now: [f64; 2],
    fresh: bool,
    pan_law: bool,
    /// Whether the song's volume and pan automation apply; a person can override each in Live.
    read: [bool; 2],
}

impl Fader {
    fn new(gain_db: f64, pan: f64, on: bool, gain_curve: Curve, pan_curve: Curve, pan_law: bool) -> Fader {
        let on = if on { 1.0 } else { 0.0 };
        Fader { gain_db, pan, on, goal: [gain_db, pan, on], step: [0.0; 3], left: 0, gain_curve, pan_curve, now: [0.0; 2], fresh: true, pan_law, read: [true; 2] }
    }
    fn set(&mut self, gain_db: f64, pan: f64, on: bool) {
        self.goal = [gain_db, pan, if on { 1.0 } else { 0.0 }];
        self.left = (RAMP / CHUNK) as u32;
        let n = self.left as f64;
        self.step = [(self.goal[0] - self.gain_db) / n, (self.goal[1] - self.pan) / n, (self.goal[2] - self.on) / n];
    }
    fn gains(&self, sample: f64) -> [f64; 2] {
        let db = if self.gain_curve.is_empty() || !self.read[0] { self.gain_db } else { self.gain_curve.at(sample) };
        let g = if self.on <= 0.0 { 0.0 } else { self.on * db_to_lin(db) };
        if !self.pan_law {
            return [g, g];
        }
        let pan = if self.pan_curve.is_empty() || !self.read[1] { self.pan } else { self.pan_curve.at(sample) }.clamp(-1.0, 1.0);
        if pan == 0.0 {
            return [g, g];
        }
        let theta = (pan + 1.0) * (PI * 0.25);
        let s2 = core::f64::consts::SQRT_2;
        [cos(theta) * s2 * g, sin(theta) * s2 * g]
    }
    fn run(&mut self, input: &Buf, out: &mut Buf, start: i64, seam: Seam) {
        let mut done = 0;
        while done < BLOCK {
            let (pos, run) = seam.at(start + done as i64);
            let n = (CHUNK - pos.rem_euclid(CHUNK as i64) as usize).min(BLOCK - done).min(run);
            if self.left > 0 {
                self.left -= 1;
                if self.left == 0 {
                    [self.gain_db, self.pan, self.on] = self.goal;
                } else {
                    self.gain_db += self.step[0];
                    self.pan += self.step[1];
                    self.on += self.step[2];
                }
            }
            if self.fresh {
                self.now = self.gains((pos - 1) as f64);
                self.fresh = false;
            }
            let was = self.now;
            self.now = self.gains((pos + n as i64 - 1) as f64);
            for c in 0..2 {
                let (a, b) = (was[c], self.now[c]);
                let at = c * BLOCK + done;
                let (out, input) = (&mut out[at..at + n], &input[at..at + n]);
                if a == b {
                    for (o, &x) in out.iter_mut().zip(input) {
                        *o = (x as f64 * b) as f32;
                    }
                } else {
                    for i in 0..n {
                        out[i] = (input[i] as f64 * (a + (b - a) * ((i + 1) as f64 / n as f64))) as f32;
                    }
                }
            }
            done += n;
        }
    }
    fn reset(&mut self) {
        [self.gain_db, self.pan, self.on] = self.goal;
        self.left = 0;
        self.fresh = true;
    }
}

enum Op {
    Source(usize),
    Sum,
    Fader(Fader),
    Key(KeyMix, String),
    Tool(Box<ToolNode>),
    Duck(Duck),
    /// Adds what stages side by side changed to the sound they heard.
    Beside,
}

/// The tool of a node, unless it was taken out and only stays for the sound.
fn shown(n: &Node) -> Option<&ToolNode> {
    match &n.op {
        Op::Tool(t) if !t.gone => Some(t),
        _ => None,
    }
}

struct Node {
    name: String,
    /// The track, return or "Master" this node belongs to.
    owner: String,
    /// For messages: "Bass Compressor".
    label: String,
    op: Op,
    inputs: Vec<Edge>,
    arrival: usize,
    /// The tool's delay, and that of its pad.
    latency: usize,
    /// Plays on while this node fills up, after a build that took over a playing one.
    lead: Option<Box<Lead>>,
    /// Keeps the delay an earlier build had here.
    pad: Option<Box<DelayLine>>,
}

impl Node {
    /// Forgets everything it has heard.
    fn reset(&mut self) {
        for e in &mut self.inputs {
            e.line.reset();
            if let Some(s) = &mut e.send {
                s.fresh = true;
            }
        }
        if let Some(lead) = &mut self.lead {
            lead.left = 0;
        }
        if let Some(pad) = &mut self.pad {
            pad.reset();
        }
        match &mut self.op {
            Op::Fader(f) => f.reset(),
            Op::Duck(d) => d.reset(),
            Op::Key(k, _) => k.reset(),
            Op::Tool(t) => t.reset(),
            _ => {}
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum OutputKind {
    Master,
    /// A track after its tools, before its fader.
    Post,
    /// A track after its fader.
    Track,
    Return,
    /// What the tracks send to a return with plug-in effects, for the host to process.
    Send,
    /// The mix before the master chain.
    Bus,
}

impl OutputKind {
    pub fn name(self) -> &'static str {
        match self {
            OutputKind::Master => "master",
            OutputKind::Post => "post",
            OutputKind::Track => "track",
            OutputKind::Return => "return",
            OutputKind::Send => "send",
            OutputKind::Bus => "bus",
        }
    }
}

pub struct Output {
    pub name: String,
    pub kind: OutputKind,
    pub node: usize,
}

pub struct Input {
    pub name: String,
    pub is_return: bool,
}

/// Faults the tests plant to prove the routing checks can fail.
#[cfg(any(test, feature = "testkit"))]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Fault {
    /// Nodes run in the order they were declared, not in dependency order.
    DeclaredOrder,
    /// Every key arrives one block late.
    LateKey,
}

/// Where the song position goes while a loop plays. The loop wraps for each
/// part of the graph when its sound gets there: a tool behind a delay goes on
/// with the end of the loop while the sources are back at its start.
#[derive(Clone, Copy, Default)]
pub struct Seam {
    lo: i64,
    hi: i64,
    /// The position has gone round since the last seek, so what lies before the
    /// loop by the clock is its end.
    wrapped: bool,
}

impl Seam {
    /// The song position of a sample that is at `raw` by the graph's clock, and
    /// how many samples from it go on without a jump.
    pub fn at(&self, raw: i64) -> (i64, usize) {
        let Seam { lo, hi, wrapped } = *self;
        if hi <= lo {
            (raw, usize::MAX)
        } else if wrapped && raw < lo {
            (lo + (raw - lo).rem_euclid(hi - lo), (lo - raw) as usize)
        } else {
            let pos = if raw < hi { raw } else { lo + (raw - lo) % (hi - lo) };
            (pos, (hi - pos) as usize)
        }
    }
}

pub struct Graph {
    nodes: Vec<Node>,
    order: Vec<usize>,
    pub bufs: Vec<Buf>,
    pub ext: Vec<Buf>,
    scratch: Vec<Buf>,
    pub inputs: Vec<Input>,
    pub outputs: Vec<Output>,
    /// Delay of the stem outputs and of the master, in samples.
    pub stem_latency: usize,
    pub latency: usize,
    /// Song position of the next input sample.
    pub frame: i64,
    seam: Seam,
    /// Sound has been processed since the last seek.
    ran: bool,
    /// Ranks of tools whose values `solve` has stored (see `ranks`).
    solved: usize,
    /// Steps of automatic level the song is long.
    steps: usize,
    pub bar_samples: f64,
    pub meters: Vec<f32>,
    pub errors: Vec<(String, i64)>,
    /// K-weighted energy per step of each output, when measuring.
    pub analysis: Option<Vec<Lane>>,
    pub whole_mix: bool,
    listen: Listen,
    /// Per input, the node its chain ends in (tracks only).
    ends: Vec<Option<usize>>,
    /// Per node, the input whose finished sound stands in for it, or none.
    held: Vec<Option<usize>>,
}

/// Preview only: the outputs carry what a tool, or a track's chain, changes.
struct Listen {
    /// The nodes before and after it, and the track's post output.
    heard: Option<(usize, usize, usize)>,
    /// The sound before, to meet the sound after; then the change on its way to
    /// the track's output and to the master.
    lines: [DelayLine; 3],
}

/// What a node goes on playing while what replaces it fills up.
struct Lead {
    /// The instance it replaces, with its pad. None passes the input on.
    tool: Option<(Box<ToolNode>, Option<Box<DelayLine>>)>,
    /// Samples until the node's own output has taken over, the cross-over
    /// included. `NEW` until `schedule` has said when.
    left: usize,
    /// It replaces another sound of the same tool.
    sound: bool,
}

const NEW: usize = usize::MAX;

impl Lead {
    fn new(mut tool: Option<(Box<ToolNode>, Option<Box<DelayLine>>)>, node: &ToolNode) -> Box<Lead> {
        if let Some((old, _)) = &mut tool {
            // It hears what the new one hears; a key only where both have one.
            if old.key_edges.len() == node.key_edges.len() {
                old.key_edges.clone_from(&node.key_edges);
            } else {
                old.key_edges.fill(None);
            }
        }
        let sound = tool.as_ref().is_some_and(|(old, _)| node.sounds_unlike(old));
        Box::new(Lead { tool, left: NEW, sound })
    }

    fn run(&mut self, inputs: &[Buf], out: &mut Buf, pos: i64, seam: Seam) {
        let mut before = inputs[0];
        if let Some((tool, pad)) = &mut self.tool {
            tool.run(inputs, &mut before, pos, seam);
            if let Some(pad) = pad {
                let made = before;
                pad.run(&made, &mut before);
            }
        }
        for (i, (v, &was)) in out.iter_mut().zip(&before).enumerate() {
            let left = self.left.saturating_sub(i % BLOCK);
            *v = if left >= FADE { was } else { *v + (was - *v) * (left as f32 / FADE as f32) };
        }
        self.left = self.left.saturating_sub(BLOCK);
    }
}

struct Builder<'a> {
    nodes: Vec<Node>,
    bar_samples: f64,
    quarter: f64,
    /// The tools of the build being replaced, by node name.
    running: HashMap<&'a str, &'a ToolNode>,
    /// That build while it plays: a tool taken out stays on bypass and no
    /// delay gets shorter, so nothing under the song has to jump back.
    playing: Option<&'a Graph>,
}

impl Builder<'_> {
    /// A tool for `stage`, without an instance of its own when the build being
    /// replaced runs one with exactly these settings.
    fn tool(&self, name: &str, stage: Stage) -> ToolNode {
        let sound = stage.file.as_deref().and_then(crate::data::find);
        let running = self.running.get(name).filter(|old| {
            core::ptr::eq(old.stage.def, stage.def)
                && old.stage.sound == stage.sound
                && same_settings(&old.stage, &stage)
                && old.stage.groups.iter().map(Vec::len).eq(stage.groups.iter().map(Vec::len))
                && old.sound.as_ref().map(std::rc::Rc::as_ptr) == sound.as_ref().map(std::rc::Rc::as_ptr)
        });
        let running = running.map(|old| old.tool_latency());
        ToolNode::new(stage, self.bar_samples, running)
    }

    fn node(&mut self, name: String, owner: &str, label: String, op: Op, inputs: Vec<usize>) -> usize {
        let (mut latency, mut pad) = (0, None);
        if let Op::Tool(t) = &op {
            latency = t.latency;
            if let Some(before) = self.playing.and_then(|g| g.nodes.iter().find(|n| n.name == name)) {
                if before.latency > latency {
                    pad = Some(Box::new(DelayLine::new(before.latency - latency)));
                    latency = before.latency;
                }
            }
        }
        let inputs = inputs.into_iter().map(edge).collect();
        self.nodes.push(Node { name, owner: owner.to_string(), label, op, inputs, arrival: 0, latency, lead: None, pad });
        self.nodes.len() - 1
    }
    /// The stages of a chain, and while playing also those taken out of it,
    /// where they were and on bypass. `true` marks those.
    fn keeping(&self, key_prefix: &str, stages: &[Stage]) -> Vec<(Stage, bool)> {
        let mut kept: Vec<(Stage, bool)> = stages.iter().map(|s| (s.clone(), false)).collect();
        let mut at = 0;
        for node in self.playing.iter().flat_map(|g| &g.nodes) {
            let Op::Tool(t) = &node.op else { continue };
            if node.name.strip_prefix(key_prefix).and_then(|n| n.strip_prefix('/')) != Some(t.stage.id.as_str()) {
                continue;
            }
            match kept.iter().position(|s| s.0.id == t.stage.id) {
                Some(i) => at = i + 1,
                None => {
                    kept.insert(at, (t.stage.taken_out(), true));
                    at += 1;
                }
            }
        }
        if let Some(first) = kept.first_mut() {
            first.0.beside = false;
        }
        kept
    }
    fn sum(&mut self, name: String, owner: &str, label: &str, inputs: Vec<usize>) -> usize {
        self.node(name, owner, label.to_string(), Op::Sum, inputs)
    }
    fn chain(&mut self, key_prefix: &str, owner: &str, stages: &[Stage], mut prev: usize, out: &mut Vec<usize>) -> usize {
        let kept = self.keeping(key_prefix, stages);
        let mut rest = &kept[..];
        while !rest.is_empty() {
            // A stage and those set beside it hear the same sound.
            let count = 1 + rest[1..].iter().take_while(|s| s.0.beside).count();
            let (group, after) = rest.split_at(count);
            rest = after;
            let heard = prev;
            let mut made = vec![heard];
            for (stage, gone) in group {
                let label = format!("{owner} {}", stage.def.label);
                let name = format!("{key_prefix}/{}", stage.id);
                let mut node = self.tool(&name, stage.clone());
                node.gone = *gone;
                node.quarter = self.quarter;
                node.load();
                prev = self.node(name, owner, label, Op::Tool(Box::new(node)), vec![heard]);
                out.push(prev);
                made.push(prev);
            }
            if count > 1 {
                let name = format!("{key_prefix}/{}/beside", group[0].0.id);
                prev = self.node(name, owner, format!("{owner} side by side"), Op::Beside, made);
            }
        }
        prev
    }
}

fn edge(from: usize) -> Edge {
    Edge { from, line: DelayLine::default(), send: None }
}

struct Taps {
    pre: usize,
    post: usize,
    fader: usize,
}

impl Taps {
    fn get(&self, tap: Tap) -> usize {
        match tap {
            Tap::Pre => self.pre,
            Tap::Post => self.post,
            Tap::Fader => self.fader,
        }
    }
}

impl Graph {
    /// A graph ready to play, with room for the song's automatic levels.
    pub fn build(session: &Session) -> Result<Graph, String> {
        let mut graph = Graph::prepare(session, None)?;
        graph.room();
        Ok(graph)
    }

    /// Makes room for the automatic levels of every tool that has none yet. An
    /// edit takes over the lanes of the build before it (`adopt`), so room made
    /// first would only be thrown away, on the audio thread.
    pub fn room(&mut self) {
        let steps = self.steps;
        for node in &mut self.nodes {
            if let Op::Tool(t) = &mut node.op {
                t.auto.room(steps);
            }
        }
    }

    /// `build` without that room, to be followed by `adopt` and then `room`.
    /// Given the graph it replaces, unchanged tools are not made again: `adopt`
    /// of that graph must follow.
    pub fn prepare(session: &Session, replacing: Option<&Graph>) -> Result<Graph, String> {
        let bar_samples = session.bar_samples();
        let steps = (session.seconds * crate::tool::RATE / crate::auto::HOP as f64) as usize + 1;
        let running = replacing.iter().flat_map(|g| &g.nodes).filter_map(|n| match &n.op {
            Op::Tool(t) => Some((n.name.as_str(), &**t)),
            _ => None,
        });
        let playing = replacing.filter(|g| g.ran);
        let mut b = Builder { nodes: Vec::new(), bar_samples, quarter: session.quarter_samples(), running: running.collect(), playing };
        let mut inputs = Vec::new();
        let any_solo = session.tracks.iter().any(|t| t.solo);
        let mut tool_nodes = Vec::new();

        let mut tracks = Vec::new();
        for t in &session.tracks {
            let owner = t.name.as_str();
            let source = b.node(format!("t:{owner}/src"), owner, owner.to_string(), Op::Source(inputs.len()), vec![]);
            inputs.push(Input { name: t.name.clone(), is_return: false });
            let first = tool_nodes.len();
            let post = b.chain(&format!("track:{owner}"), owner, &t.stages, source, &mut tool_nodes);
            let on = !t.mute && (!any_solo || t.solo);
            for &n in &tool_nodes[first..] {
                if let Op::Tool(tool) = &mut b.nodes[n].op {
                    tool.own = Some(OwnFader { gain_db: t.gain_db, on, curve: t.gain_curve.clone(), read: true });
                }
            }
            let fader = Fader::new(t.gain_db, t.pan, on, t.gain_curve.clone(), t.pan_curve.clone(), true);
            let fader = b.node(format!("t:{owner}/fader"), owner, owner.to_string(), Op::Fader(fader), vec![post]);
            tracks.push(Taps { pre: source, post, fader });
        }

        let mut returns = Vec::new();
        let mut send_buses = Vec::new();
        for (r, ret) in session.returns.iter().enumerate() {
            let owner = ret.name.as_str();
            // The sum of what the tracks send here.
            let sends = b.sum(format!("r:{owner}/bus"), owner, owner, vec![]);
            for (t, track) in session.tracks.iter().enumerate() {
                for (target, db, curve) in &track.sends {
                    if *target == r {
                        let mut e = edge(tracks[t].fader);
                        e.send = Some(Send { db: *db, curve: curve.clone(), now: 0.0, fresh: true });
                        b.nodes[sends].inputs.push(e);
                    }
                }
            }
            let (pre, post, gain) = if ret.external {
                let source = b.node(format!("r:{owner}/src"), owner, owner.to_string(), Op::Source(inputs.len()), vec![]);
                inputs.push(Input { name: ret.name.clone(), is_return: true });
                send_buses.push((ret.name.clone(), sends));
                // Printed return audio already carries the return's level.
                (source, source, 0.0)
            } else {
                let post = b.chain(&format!("return:{owner}"), owner, &ret.stages, sends, &mut tool_nodes);
                (sends, post, ret.gain_db)
            };
            let fader = Fader::new(gain, 0.0, true, Curve::default(), Curve::default(), false);
            let fader = b.node(format!("r:{owner}/fader"), owner, owner.to_string(), Op::Fader(fader), vec![post]);
            returns.push(Taps { pre, post, fader });
        }

        // What each track adds to the mix and prints as its stem: after its fader and the older side-chain.
        let mut heard: Vec<usize> = tracks.iter().map(|t| t.fader).collect();
        if let Some(duck) = &session.master.duck {
            let key = &session.tracks[duck.key];
            // A muted key track lowers nothing.
            if !key.mute && (!any_solo || key.solo) {
                for &(t, amount) in &duck.targets {
                    let owner = session.tracks[t].name.as_str();
                    let node = Op::Duck(Duck::new(amount, duck.attack_ms, duck.release_ms));
                    heard[t] = b.node(format!("t:{owner}/duck"), owner, owner.to_string(), node, vec![tracks[t].fader, tracks[duck.key].fader]);
                }
            }
        }

        let mix_inputs: Vec<usize> = heard.iter().copied().chain(returns.iter().map(|t| t.fader)).collect();
        let mix = b.sum("m/bus".into(), "Master", "Master", mix_inputs);
        let end = b.chain("master", "Master", &session.master.stages, mix, &mut tool_nodes);
        let fader = Fader::new(session.master.gain_db, 0.0, true, Curve::default(), Curve::default(), false);
        let mut master = b.node("m/fader".into(), "Master", "Master".into(), Op::Fader(fader), vec![end]);
        if let Some(ceiling) = session.master.ceiling {
            // Version 1 is the clean one-band limiter songs already sound with;
            // from revision 2 it is version 3's, without the low-pass, and from
            // revision 3 version 4's, which keeps low notes clean. A song that
            // says what happens to low notes plays that at any revision.
            let newest = &tools::limit::master::CEILING_4;
            let low_end = newest.controls.iter().position(|c| c.name == "low_end").expect("the limiter says how it treats low notes");
            let way = session.master.low_end.map(|way| (way, newest.controls[low_end].values[way] == EARLIER));
            let def = match (way, session.master.sound) {
                (None, 0 | 1) => tools::find("paw:limit", 1).expect("the limiter is in the core"),
                (None, 2) | (Some((_, true)), _) => &tools::limit::master::CEILING_3,
                _ => newest,
            };
            let mut values: Vec<f64> = def.controls.iter().map(|c| c.default).collect();
            values[0] = ceiling;
            if let Some((way, false)) = way {
                values[low_end] = way as f64;
            }
            let stage = Stage {
                def,
                sound: session.master.sound,
                id: "ceiling".into(),
                std: [0.0, 1.0, 0.0, 0.0, 0.0],
                values,
                groups: Vec::new(),
                key: None,
                link: None,
                file: None,
                notes: Vec::new(),
                ranges: Vec::new(),
                beside: false,
                lanes: Vec::new(),
            };
            let node = b.tool("master#ceiling", stage);
            master = b.node("master#ceiling".into(), "Master", "Master limiter".into(), Op::Tool(Box::new(node)), vec![master]);
            tool_nodes.push(master);
        } else if let Some(Op::Tool(t)) = playing.and_then(|g| g.nodes.iter().find(|n| n.name == "master#ceiling")).map(|n| &n.op) {
            let mut node = b.tool("master#ceiling", t.stage.taken_out());
            node.gone = true;
            master = b.node("master#ceiling".into(), "Master", "Master limiter".into(), Op::Tool(Box::new(node)), vec![master]);
            tool_nodes.push(master);
        }

        // Keys, after every chain exists so any tap can be named.
        let tap = |src: &crate::session::KeySource| -> usize {
            let names = if src.is_return { session.returns.iter().position(|r| r.name == src.name) } else { session.tracks.iter().position(|t| t.name == src.name) };
            let i = names.expect("checked when the song was read");
            if src.is_return { returns[i].get(src.tap) } else { tracks[i].get(src.tap) }
        };
        let printed = |k: &KeySpec| k.sources.iter().find(|s| s.is_return && session.returns.iter().any(|r| r.name == s.name && r.external)).map(|s| s.name.clone());
        let mut links: Vec<(String, Vec<usize>)> = Vec::new();
        for &node in &tool_nodes {
            let (name, owner, label, specs, link) = {
                let n = &b.nodes[node];
                let Op::Tool(t) = &n.op else { unreachable!() };
                let mut specs: Vec<(usize, KeySpec)> = Vec::new();
                if let Some(k) = &t.stage.key {
                    specs.push((0, k.clone()));
                }
                let mut slot = 1;
                for items in &t.stage.groups {
                    for item in items {
                        if let Some(k) = &item.key {
                            specs.push((slot, k.clone()));
                        }
                        slot += 1;
                    }
                }
                (n.name.clone(), n.owner.clone(), n.label.clone(), specs, t.stage.link.clone())
            };
            for (slot, spec) in specs {
                if let Some(name) = printed(&spec) {
                    return Err(format!("{label}: a tool can't listen to '{name}', a return with plug-in effects"));
                }
                let gains: Vec<f64> = spec.sources.iter().map(|s| s.gain_db).collect();
                let config = format!("{spec:?}");
                let mix = KeyMix::new(&gains, spec.combine, spec.lo_hz, spec.hi_hz);
                let sources: Vec<usize> = spec.sources.iter().map(&tap).collect();
                let key = b.node(format!("key:{name}/{slot}"), &owner, label.clone(), Op::Key(mix, config), sources);
                set_key(&mut b.nodes[node], slot, key);
            }
            if let Some(link) = link {
                match links.iter_mut().find(|(n, _)| *n == link) {
                    Some((_, members)) => members.push(node),
                    None => links.push((link, vec![node])),
                }
            }
        }
        // A linked group hears the sum of its members: each one's own key if it has one, else its input.
        for (link, members) in links {
            let sources: Vec<usize> = members
                .iter()
                .map(|&m| {
                    let n = &b.nodes[m];
                    let Op::Tool(t) = &n.op else { unreachable!() };
                    n.inputs[t.key_edges[0].unwrap_or(0)].from
                })
                .collect();
            let gains = vec![0.0; sources.len()];
            // Summed, as one detector on a shared bus would hear them.
            let mix = KeyMix::new(&gains, Combine::Sum, None, None);
            let config = format!("link {link} {}", sources.len());
            let key = b.node(format!("link:{link}"), "Master", format!("linked group '{link}'"), Op::Key(mix, config), sources);
            for &m in &members {
                set_key(&mut b.nodes[m], 0, key);
            }
        }

        let order = sort(&b.nodes)?;
        delays(&mut b.nodes, &order);
        let stem_latency = b.nodes[mix].arrival;
        let latency = b.nodes[master].arrival + b.nodes[master].latency;

        // Stem outputs, all aligned with the master's input.
        let mut outputs = vec![Output { name: "Master".into(), kind: OutputKind::Master, node: master }];
        let mut wanted: Vec<(String, OutputKind, usize)> = Vec::new();
        for ((t, taps), &stem) in session.tracks.iter().zip(&tracks).zip(&heard) {
            wanted.push((t.name.clone(), OutputKind::Post, taps.post));
            wanted.push((t.name.clone(), OutputKind::Track, stem));
        }
        for (r, taps) in session.returns.iter().zip(&returns) {
            wanted.push((r.name.clone(), OutputKind::Return, taps.fader));
        }
        for (name, bus) in send_buses {
            wanted.push((name, OutputKind::Send, bus));
        }
        wanted.push(("Mix".into(), OutputKind::Bus, mix));
        let mut order = order;
        for (name, kind, from) in wanted {
            let owner = name.clone();
            let node = b.sum(format!("out:{kind:?}:{name}"), &owner, "output", vec![from]);
            let lat = out_latency(&b.nodes[from]);
            b.nodes[node].arrival = stem_latency.max(lat);
            b.nodes[node].inputs[0].line = DelayLine::new(stem_latency.saturating_sub(lat));
            order.push(node);
            outputs.push(Output { name, kind, node });
        }

        let mut meters = 0;
        for n in &b.nodes {
            if let Some(t) = shown(n) {
                meters += t.meters.len() + usize::from(t.stage.def.auto.level);
            }
        }
        meters += outputs.len() * 2;
        let width = b.nodes.iter().map(|n| n.inputs.len()).max().unwrap_or(0);
        let ends = inputs.iter().enumerate().map(|(i, input)| (!input.is_return).then(|| tracks[i].post)).collect();
        Ok(Graph {
            ends,
            held: vec![None; b.nodes.len()],
            bufs: vec![ZERO; b.nodes.len()],
            ext: vec![ZERO; inputs.len()],
            scratch: vec![ZERO; width],
            inputs,
            outputs,
            nodes: b.nodes,
            order,
            stem_latency,
            latency,
            frame: 0,
            seam: Seam::default(),
            steps,
            ran: false,
            solved: 0,
            bar_samples,
            meters: vec![0.0; meters],
            errors: Vec::new(),
            analysis: None,
            whole_mix: session.whole_mix,
            listen: Listen { heard: None, lines: core::array::from_fn(|_| DelayLine::new(latency)) },
        })
    }

    /// From now on only what `node` (a tool of `track`), or without it the
    /// track's whole chain, changes is heard: output minus input, in time, on
    /// the track's output and the master. Every other output is silent. `None`
    /// switches it off. False when the track or tool is not there.
    pub fn listen(&mut self, what: Option<(&str, Option<usize>)>) -> bool {
        self.listen.heard = None;
        let Some((track, node)) = what else { return true };
        let named = |name: String| self.nodes.iter().position(|n| n.name == name);
        let (Some(source), Some(fader)) = (named(format!("t:{track}/src")), named(format!("t:{track}/fader"))) else { return false };
        let (from, to) = match node {
            None => (source, self.nodes[fader].inputs[0].from),
            Some(n) if self.nodes.get(n).is_some_and(|x| x.owner == track && matches!(x.op, Op::Tool(_))) => (self.nodes[n].inputs[0].from, n),
            Some(_) => return false,
        };
        let Some(post) = self.outputs.iter().position(|o| o.kind == OutputKind::Post && o.name == track) else { return false };
        let arrived = out_latency(&self.nodes[to]);
        let delays = [arrived - out_latency(&self.nodes[from]), self.stem_latency - arrived, self.latency - arrived];
        for (line, delay) in self.listen.lines.iter_mut().zip(delays) {
            line.retune(delay);
        }
        self.listen.heard = Some((from, to, post));
        true
    }

    fn only_the_change(&mut self) {
        let Some((from, to, post)) = self.listen.heard else { return };
        let [meet, track, master] = &mut self.listen.lines;
        let mut before = ZERO;
        meet.run(&self.bufs[from], &mut before);
        let mut change = self.bufs[to];
        for (v, &x) in change.iter_mut().zip(&before) {
            *v -= x;
        }
        let (mut on_track, mut on_master) = (ZERO, ZERO);
        track.run(&change, &mut on_track);
        master.run(&change, &mut on_master);
        for (k, out) in self.outputs.iter().enumerate() {
            self.bufs[out.node] = if k == post {
                on_track
            } else if out.kind == OutputKind::Master {
                on_master
            } else {
                ZERO
            };
        }
    }

    /// With `on`, the tools of the track at `input` are run elsewhere: its chain
    /// is left alone and its input is taken as the chain's finished sound, on the
    /// frames `tap` of another build of the same chain reads. A chain run here
    /// again starts clean, without what it heard before. Lasts until the next
    /// load. False when there is no such track.
    pub fn hold(&mut self, input: usize, on: bool) -> bool {
        let Some(Some(end)) = self.ends.get(input).copied() else { return false };
        let Some(source) = self.nodes.iter().position(|x| matches!(x.op, Op::Source(i) if i == input)) else { return false };
        // A chain's nodes follow its source; a track without tools has none.
        for n in source + 1..=end {
            if !on && self.held[n].is_some() {
                self.nodes[n].reset();
                self.bufs[n] = ZERO;
            }
            self.held[n] = on.then_some(input);
        }
        true
    }

    /// Where the chain of the track at `input` ends: its sound after its tools,
    /// delayed only by those tools, not yet lined up with the other tracks.
    pub fn tap(&self, input: usize) -> Option<&Buf> {
        self.ends.get(input).copied().flatten().map(|n| &self.bufs[n])
    }

    /// The delay of what `tap` reads: that of the tools on the track's chain.
    pub fn tap_delay(&self, input: usize) -> usize {
        self.ends.get(input).copied().flatten().map_or(0, |n| out_latency(&self.nodes[n]))
    }

    /// Whether any value is measured over the whole song.
    pub fn needs_measuring(&self) -> bool {
        self.nodes.iter().any(|n| match &n.op {
            Op::Tool(t) => !t.gone && !t.auto.lanes.is_empty(),
            Op::Duck(_) => true,
            _ => false,
        })
    }

    /// Whether any tool asks for a second measuring pass.
    pub fn measures_twice(&self) -> bool {
        self.nodes.iter().any(|n| matches!(&n.op, Op::Tool(t) if t.measures_twice()))
    }

    /// Every measuring tool records once more while it replays. A host that splits a song whose
    /// parts are measured apart calls this after the first `solve` of a part whose own tools do
    /// not ask for it, because another part of the song does.
    pub fn measure_again(&mut self) {
        for node in &mut self.nodes {
            if let Op::Tool(t) = &mut node.op {
                t.auto.again = t.auto.replay;
            }
        }
    }

    /// Processes the next 128 samples of `ext` into the output buffers.
    pub fn run(&mut self) {
        for k in 0..self.order.len() {
            let n = self.order[k];
            self.run_node(n);
        }
        self.only_the_change();
        self.ran = true;
        let was = self.frame;
        self.frame += BLOCK as i64;
        self.measure();
        let Seam { lo, hi, .. } = self.seam;
        if hi > lo && was < hi && self.frame >= hi {
            self.frame = lo + (self.frame - lo) % (hi - lo);
            self.seam.wrapped = true;
        }
    }

    /// Plays `lo..hi` round and round; `hi <= lo` for no loop.
    pub fn set_loop(&mut self, lo: i64, hi: i64) {
        self.seam = Seam { lo, hi, wrapped: false };
    }

    /// Moves the song position and keeps everything heard.
    pub fn jump(&mut self, frame: i64) {
        if frame < self.frame && self.seam.hi > self.seam.lo {
            self.seam.wrapped = true;
        }
        self.frame = frame;
    }

    fn run_node(&mut self, n: usize) {
        if let Some(input) = self.held[n] {
            if self.ends[input] == Some(n) {
                self.bufs[n] = self.ext[input];
            }
            return;
        }
        let frame = self.frame;
        let seam = self.seam;
        let node = &mut self.nodes[n];
        let pos = frame - node.arrival as i64;
        for (e, edge) in node.inputs.iter_mut().enumerate() {
            edge.line.run(&self.bufs[edge.from], &mut self.scratch[e]);
            if let Some(send) = &mut edge.send {
                apply_send(send, &mut self.scratch[e], pos, seam);
            }
        }
        let count = node.inputs.len();
        // Every kind of node writes the whole block.
        let out = &mut self.bufs[n];
        match &mut node.op {
            Op::Source(i) => {
                for (o, &x) in out.iter_mut().zip(&self.ext[*i]) {
                    *o = if x.is_finite() { x } else { 0.0 };
                }
            }
            // Adding zero turns -0.0 into 0.0, as the longer sum does.
            Op::Sum if count == 1 => {
                for (o, &x) in out.iter_mut().zip(&self.scratch[0]) {
                    *o = x + 0.0;
                }
            }
            Op::Sum => {
                let mut sum = [0.0f64; 2 * BLOCK];
                for src in &self.scratch[..count] {
                    for (v, &x) in sum.iter_mut().zip(src) {
                        *v += x as f64;
                    }
                }
                for (o, v) in out.iter_mut().zip(sum) {
                    *o = v as f32;
                }
            }
            // The sound they all heard, and what each of them changed in it. The
            // edges have brought every one of them into time.
            Op::Beside => {
                let mut sum = [0.0f64; 2 * BLOCK];
                for src in &self.scratch[1..count] {
                    for ((v, &x), &heard) in sum.iter_mut().zip(src).zip(&self.scratch[0]) {
                        *v += x as f64 - heard as f64;
                    }
                }
                for ((o, v), &heard) in out.iter_mut().zip(sum).zip(&self.scratch[0]) {
                    *o = (heard as f64 + v) as f32;
                }
            }
            Op::Fader(f) => f.run(&self.scratch[0], out, pos, seam),
            Op::Duck(d) => d.run(&self.scratch[0], &self.scratch[1], out),
            Op::Key(mix, _) => mix.run(&self.scratch[..count], out),
            Op::Tool(t) => {
                t.run(&self.scratch[..count], out, pos, seam);
                if let Some(at) = t.faulted {
                    if !self.errors.iter().any(|e| e.0 == node.name) {
                        self.errors.push((node.name.clone(), at));
                    }
                }
                if let Some(pad) = &mut node.pad {
                    let made = *out;
                    pad.run(&made, out);
                }
                if let Some(lead) = node.lead.as_mut().filter(|l| l.left > 0) {
                    lead.run(&self.scratch[..count], out, pos, seam);
                }
            }
        }
    }

    /// Nothing is being played any more, so the next build may take over at
    /// once and drop what was kept for the sake of the sound.
    pub fn rest(&mut self) {
        self.ran = false;
    }

    /// Says when a build that took over a playing one crosses over: once every
    /// new instance has filled up and every line holds what it will read, then
    /// behind each change as it comes down the lines.
    fn schedule(&mut self) {
        let mut wait = 0;
        for node in &self.nodes {
            if let Some(lead) = &node.lead {
                wait = wait.max(match &node.op {
                    // The pad lies behind the tool, so it fills as well.
                    Op::Tool(t) if lead.left == NEW => (if lead.sound { t.fill_as_sound() } else { t.fill() }) + node.latency - t.latency,
                    _ => lead.left.saturating_sub(FADE),
                });
            }
            for e in &node.inputs {
                if e.line.moving().is_some() {
                    wait = wait.max(e.line.lacks());
                }
            }
        }
        let wait = wait.next_multiple_of(BLOCK);
        // Samples after the switch at which a change leaves each node.
        let mut reach: Vec<Option<usize>> = vec![None; self.nodes.len()];
        for &n in &self.order {
            let node = &self.nodes[n];
            let through = node.inputs.iter().filter_map(|e| reach[e.from].map(|at| at + e.line.delay())).max();
            reach[n] = through.map(|at| at + node.latency).or_else(|| node.lead.as_ref().map(|_| 0));
        }
        for node in &mut self.nodes {
            for e in &mut node.inputs {
                let after = reach[e.from].map_or(0, |at| at + e.line.delay() + FADE);
                e.line.move_in(wait + after.next_multiple_of(BLOCK));
            }
            // One that is already crossing over goes on as it was.
            if let Some(lead) = node.lead.as_mut().filter(|l| l.left > FADE) {
                lead.left = wait + FADE;
            }
        }
    }

    fn measure(&mut self) {
        let start = self.frame - BLOCK as i64;
        let mut m = 0;
        for node in &self.nodes {
            if let Some(t) = shown(node) {
                for &v in &t.meters {
                    self.meters[m] = v;
                    m += 1;
                }
                if t.stage.def.auto.level {
                    self.meters[m] = t.auto.lanes[0].corr.get(((start.max(0)) / crate::auto::HOP) as usize).copied().unwrap_or(0.0);
                    m += 1;
                }
            }
        }
        for out in &self.outputs {
            let buf = &self.bufs[out.node];
            self.meters[m] = crate::meter::peak(&buf[..BLOCK]);
            self.meters[m + 1] = crate::meter::peak(&buf[BLOCK..]);
            m += 2;
        }
        if let Some(lanes) = &mut self.analysis {
            for (lane, out) in lanes.iter_mut().zip(&self.outputs) {
                let pos = start - if out.kind == OutputKind::Master { self.latency } else { self.stem_latency } as i64;
                let buf = &self.bufs[out.node];
                for i in 0..BLOCK {
                    lane.add_signal(pos + i as i64, buf[i], buf[BLOCK + i]);
                }
            }
        }
    }

    /// Moves to song position `frame` and forgets everything heard. Automatic
    /// values stored by `solve` stay.
    pub fn seek(&mut self, frame: i64) {
        self.frame = frame;
        self.seam.wrapped = false;
        self.ran = false;
        for node in &mut self.nodes {
            node.reset();
        }
        for b in self.bufs.iter_mut().chain(self.ext.iter_mut()) {
            *b = ZERO;
        }
        for line in &mut self.listen.lines {
            line.reset();
        }
        self.errors.clear();
    }

    pub fn tool_names(&self) -> Vec<(usize, &str)> {
        self.nodes.iter().enumerate().filter(|(_, n)| shown(n).is_some()).map(|(i, n)| (i, n.name.as_str())).collect()
    }

    pub fn tool(&self, node: usize) -> Option<&ToolNode> {
        match self.nodes.get(node).map(|n| &n.op) {
            Some(Op::Tool(t)) => Some(t),
            _ => None,
        }
    }

    pub fn tool_mut(&mut self, node: usize) -> Option<&mut ToolNode> {
        match self.nodes.get_mut(node).map(|n| &mut n.op) {
            Some(Op::Tool(t)) => Some(t),
            _ => None,
        }
    }

    /// A knob move. Automatic values of this tool and of everything it feeds
    /// are measured again from here.
    pub fn set(&mut self, node: usize, target: Target, value: f64) {
        if let Some(t) = self.tool_mut(node) {
            t.set(target, value);
            self.stale(node);
        }
    }

    /// A fader move on a track. `read` says whether the song's volume and pan
    /// automation still apply, or a person has taken one over.
    pub fn fader(&mut self, owner: &str, gain_db: f64, pan: f64, on: bool, read: [bool; 2]) -> bool {
        let name = format!("t:{owner}/fader");
        let Some(n) = self.nodes.iter().position(|x| x.name == name) else { return false };
        let mut changed = false;
        if let Op::Fader(f) = &mut self.nodes[n].op {
            changed = f.goal != [gain_db, pan, if on { 1.0 } else { 0.0 }] || f.read != read;
            f.read = read;
            f.set(gain_db, pan, on);
        }
        for node in &mut self.nodes {
            if node.owner == owner {
                if let Op::Tool(t) = &mut node.op {
                    if let Some(own) = &mut t.own {
                        (own.gain_db, own.on, own.read) = (gain_db, on, read[0]);
                    }
                }
            }
        }
        if changed {
            self.stale(n);
        }
        true
    }

    /// Stored automatic values downstream of `node` no longer match.
    fn stale(&mut self, node: usize) {
        let mut dirty = vec![false; self.nodes.len()];
        dirty[node] = true;
        let at = self.frame;
        for k in 0..self.order.len() {
            let n = self.order[k];
            if !dirty[n] && self.nodes[n].inputs.iter().any(|e| dirty[e.from]) {
                dirty[n] = true;
            }
            if dirty[n] {
                let pos = (at - self.nodes[n].arrival as i64).max(0);
                match &mut self.nodes[n].op {
                    Op::Tool(t) => t.auto.go_live(pos),
                    Op::Duck(d) => d.go_live(),
                    _ => {}
                }
            }
        }
    }

    /// For every node, how many tools that apply measured values lie on the
    /// longest way to it, keys and sends included. A tool of sound revision 2
    /// is measured only once all of those play their stored values; one of
    /// revision 1 is measured in the first pass, as it always was.
    fn ranks(&self) -> Vec<usize> {
        let mut behind = vec![0usize; self.nodes.len()];
        let mut ranks = vec![0usize; self.nodes.len()];
        for &n in &self.order {
            let before = self.nodes[n].inputs.iter().map(|e| behind[e.from]).max().unwrap_or(0);
            behind[n] = before;
            if let Op::Tool(t) = &self.nodes[n].op {
                if t.stage.sound >= 2 {
                    ranks[n] = before;
                }
                behind[n] += usize::from(t.applies_levels());
            }
        }
        ranks
    }

    /// Computes the stored automatic values from a measured pass. True when the
    /// song is to be heard once more and this called again.
    pub fn solve(&mut self) -> bool {
        let bar = self.bar_samples;
        // Tools are solved in the order of their ranks, one rank for each pass,
        // so each one hears what will really come before it.
        let ranks = self.ranks();
        let top = ranks.iter().copied().max().unwrap_or(0);
        let rank = self.solved.min(top);
        // A tool that only behaves as it will once values are stored asks for the
        // song to be heard again; then every tool of its rank measures again,
        // since what one does changes what the next one hears.
        let second = !self.nodes.iter().any(|n| matches!(&n.op, Op::Tool(t) if t.auto.again))
            && self.nodes.iter().zip(&ranks).any(|(n, &r)| r == rank && matches!(&n.op, Op::Tool(t) if t.measures_twice()));
        for (node, &its) in self.nodes.iter_mut().zip(&ranks) {
            match &mut node.op {
                Op::Tool(t) if its == rank => {
                    t.auto.solve(bar, t.quarter);
                    t.tool.solve(&mut t.auto);
                    t.auto.replay = !t.auto.lanes.is_empty();
                    t.auto.again = second && t.auto.replay;
                }
                Op::Duck(d) => d.solve(),
                _ => {}
            }
        }
        if !second {
            self.solved = rank + 1;
        }
        second || rank < top
    }

    /// (node name, loudest follower value, loudest key sample) of each older side-chain.
    pub fn peaks(&self) -> Vec<(&str, f64, f64)> {
        self.nodes
            .iter()
            .filter_map(|n| match &n.op {
                Op::Duck(d) => d.stored.map(|(a, b)| (n.name.as_str(), a, b)),
                _ => None,
            })
            .collect()
    }

    pub fn load_peak(&mut self, name: &str, loudest: f64, peak: f64) -> bool {
        match self.nodes.iter_mut().find(|n| n.name == name).map(|n| &mut n.op) {
            Some(Op::Duck(d)) => {
                if self.ran {
                    d.take_over((loudest, peak));
                } else {
                    d.stored = Some((loudest, peak));
                }
                true
            }
            _ => false,
        }
    }

    /// (tool node name, lane values, replaying) for every tool that measures.
    pub fn lanes(&self) -> Vec<(&str, &AutoBus)> {
        self.nodes
            .iter()
            .filter_map(|n| match &n.op {
                Op::Tool(t) if !t.gone && !t.auto.lanes.is_empty() => Some((n.name.as_str(), &t.auto)),
                _ => None,
            })
            .collect()
    }

    pub fn load_lane(&mut self, name: &str, lane: usize, corr: Vec<f32>, input: Vec<f32>, jumps: Vec<i64>, input_jumps: Vec<i64>) -> bool {
        for node in &mut self.nodes {
            if node.name != name {
                continue;
            }
            if let Op::Tool(t) = &mut node.op {
                let Some(l) = t.auto.lanes.get_mut(lane) else { return false };
                if self.ran {
                    l.take_over((self.frame - (node.arrival + node.latency) as i64).max(0), &corr, &input, &jumps, &input_jumps);
                } else {
                    l.store(&corr, &input, &jumps, &input_jumps);
                }
                t.auto.replay = true;
                return true;
            }
        }
        false
    }

    /// The names of the recordings the stages of this build use.
    pub fn sounds(&self) -> Vec<String> {
        self.nodes.iter().filter_map(|n| match &n.op { Op::Tool(t) => t.stage.file.clone(), _ => None }).collect()
    }

    /// Keeps the state of a previous build, so a change does not restart the
    /// song: tools with the same id keep running and delay lines keep their
    /// sound. While it plays, what is new or delayed differently crosses over
    /// once it has filled up, so nothing gaps or clicks.
    pub fn adopt(&mut self, mut old: Graph) {
        self.frame = old.frame;
        self.seam = old.seam;
        self.ran = old.ran;
        let playing = old.ran;
        let index: HashMap<String, usize> = old.nodes.iter().enumerate().map(|(i, n)| (n.name.clone(), i)).collect();
        let kin: Vec<(String, String)> = self.nodes.iter().map(|n| (n.name.clone(), n.owner.clone())).collect();
        let old_kin: Vec<(String, String)> = old.nodes.iter().map(|n| (n.name.clone(), n.owner.clone())).collect();
        let mut changed = vec![false; self.nodes.len()];
        for (i, node) in self.nodes.iter_mut().enumerate() {
            let Some(&j) = index.get(&node.name) else {
                changed[i] = true;
                if let Op::Tool(t) = &mut node.op {
                    if playing && node.latency > 0 {
                        node.lead = Some(Lead::new(None, t));
                    } else {
                        t.fade_in();
                    }
                }
                continue;
            };
            let prev = &mut old.nodes[j];
            if node.inputs.len() != prev.inputs.len() || node.inputs.iter().zip(&prev.inputs).any(|(a, b)| kin[a.from].0 != old_kin[b.from].0) {
                changed[i] = true;
            }
            // Each line takes over from the one that came from the same place,
            // or else from one of the same channel that has no other heir.
            let mut heir: Vec<Option<usize>> = vec![None; prev.inputs.len()];
            for same in [true, false] {
                for (k, e) in node.inputs.iter().enumerate() {
                    if heir.contains(&Some(k)) {
                        continue;
                    }
                    let found = (0..prev.inputs.len()).find(|&o| {
                        let was = &old_kin[prev.inputs[o].from];
                        heir[o].is_none() && if same { was.0 == kin[e.from].0 } else { was.1 == kin[e.from].1 && !kin.iter().any(|n| n.0 == was.0) }
                    });
                    if let Some(o) = found {
                        heir[o] = Some(k);
                    }
                }
            }
            for (o, k) in heir.iter().enumerate() {
                if let Some(k) = *k {
                    node.inputs[k].line.adopt(&mut prev.inputs[o].line, playing);
                }
            }
            if let (Op::Tool(a), Op::Tool(b)) = (&node.op, &prev.op) {
                let same_build = core::ptr::eq(a.stage.def, b.stage.def)
                    && a.stage.sound == b.stage.sound
                    && a.latency == b.latency
                    && a.stage.groups.iter().map(Vec::len).eq(b.stage.groups.iter().map(Vec::len))
                    && a.sound.as_ref().map(std::rc::Rc::as_ptr) == b.sound.as_ref().map(std::rc::Rc::as_ptr)
                    && a.stage.def.controls.iter().enumerate().all(|(k, c)| !c.structural || a.stage.values[k] == b.stage.values[k]);
                // What plays now: what still leads, or else the old instance.
                let leading = prev.lead.take().filter(|l| l.left > 0);
                if !same_build {
                    changed[i] = true;
                    let Op::Tool(a) = &mut node.op else { unreachable!() };
                    if !playing {
                        a.fade_in();
                        continue;
                    }
                    let tool = match leading {
                        Some(lead) => lead.tool,
                        None => match core::mem::replace(&mut prev.op, Op::Sum) {
                            Op::Tool(b) => Some((b, prev.pad.take())),
                            _ => unreachable!(),
                        },
                    };
                    node.lead = Some(Lead::new(tool, a));
                    continue;
                }
                if playing {
                    node.lead = leading.map(|l| {
                        let left = l.left;
                        let mut kept = Lead::new(l.tool, a);
                        kept.left = left;
                        kept
                    });
                    if let (Some(pad), Some(held)) = (&mut node.pad, &mut prev.pad) {
                        pad.adopt(held, playing);
                    }
                }
            }
            match (&mut node.op, &mut prev.op) {
                (Op::Fader(a), Op::Fader(b)) => {
                    let goal = a.goal;
                    a.read = b.read;
                    if goal != b.goal || a.gain_curve != b.gain_curve || a.pan_curve != b.pan_curve {
                        changed[i] = true;
                    }
                    a.gain_db = b.gain_db;
                    a.pan = b.pan;
                    a.on = b.on;
                    a.now = b.now;
                    a.fresh = b.fresh;
                    a.set(goal[0], goal[1], goal[2] > 0.5);
                }
                (Op::Key(a, ca), Op::Key(b, cb)) => {
                    if ca == cb {
                        core::mem::swap(a, b);
                    } else {
                        changed[i] = true;
                    }
                }
                (Op::Duck(a), Op::Duck(b)) => {
                    if a.same_follower(b) {
                        a.adopt(b);
                        if a.amount != b.amount {
                            changed[i] = true;
                        }
                    } else {
                        changed[i] = true;
                    }
                }
                (Op::Tool(a), Op::Tool(b)) => {
                    if !same_settings(&a.stage, &b.stage) || a.quarter != b.quarter {
                        changed[i] = true;
                    }
                    core::mem::swap(&mut a.tool, &mut b.tool);
                    a.unmade = false;
                    core::mem::swap(&mut a.dry, &mut b.dry);
                    if a.stage.notes != b.stage.notes || (a.quarter != b.quarter && !a.stage.notes.is_empty()) {
                        changed[i] = true;
                        a.load();
                    }
                    a.adopt(b);
                }
                _ => {}
            }
        }
        for i in 0..changed.len() {
            if changed[i] {
                self.stale(i);
            }
        }
        if playing {
            self.schedule();
        }
    }

    /// Tools still waiting for the instance `adopt` hands over.
    #[cfg(test)]
    pub fn unmade(&self) -> usize {
        self.nodes.iter().filter(|n| matches!(&n.op, Op::Tool(t) if t.unmade)).count()
    }

    #[cfg(any(test, feature = "testkit"))]
    pub fn plant(&mut self, fault: Fault) {
        match fault {
            Fault::DeclaredOrder => self.order = (0..self.nodes.len()).collect(),
            Fault::LateKey => {
                for node in &mut self.nodes {
                    let Op::Tool(t) = &node.op else { continue };
                    for e in t.key_edges.iter().flatten() {
                        let line = &mut node.inputs[*e].line;
                        *line = DelayLine::new(line.delay() + BLOCK);
                    }
                }
            }
        }
    }
}

fn same_settings(a: &Stage, b: &Stage) -> bool {
    a.std == b.std
        && a.values == b.values
        && a.link == b.link
        && a.ranges == b.ranges
        && a.key == b.key
        && a.lanes == b.lanes
        && a.groups.iter().flatten().zip(b.groups.iter().flatten()).all(|(x, y)| x.values == y.values && x.key == y.key)
}

fn set_key(node: &mut Node, slot: usize, key: usize) {
    let Op::Tool(t) = &mut node.op else { return };
    match t.key_edges[slot] {
        Some(e) => node.inputs[e] = edge(key),
        None => {
            t.key_edges[slot] = Some(node.inputs.len());
            node.inputs.push(edge(key));
        }
    }
}

fn apply_send(send: &mut Send, buf: &mut Buf, start: i64, seam: Seam) {
    let mut done = 0;
    while done < BLOCK {
        let (pos, run) = seam.at(start + done as i64);
        let n = (CHUNK - pos.rem_euclid(CHUNK as i64) as usize).min(BLOCK - done).min(run);
        let at = |s: i64, send: &Send| db_to_lin(if send.curve.is_empty() { send.db } else { send.curve.at(s as f64) });
        if send.fresh {
            send.now = at(pos - 1, send);
            send.fresh = false;
        }
        let was = send.now;
        send.now = at(pos + n as i64 - 1, send);
        let (a, b) = (was, send.now);
        for c in 0..2 {
            let at = c * BLOCK + done;
            let buf = &mut buf[at..at + n];
            if a == b {
                for x in buf {
                    *x = (*x as f64 * b) as f32;
                }
            } else {
                for (i, x) in buf.iter_mut().enumerate() {
                    *x = (*x as f64 * (a + (b - a) * ((i + 1) as f64 / n as f64))) as f32;
                }
            }
        }
        done += n;
    }
}

fn out_latency(n: &Node) -> usize {
    n.arrival + n.latency
}

/// Dependency order, or a plain message naming the circle.
fn sort(nodes: &[Node]) -> Result<Vec<usize>, String> {
    let mut waiting: Vec<usize> = nodes.iter().map(|n| n.inputs.len()).collect();
    let mut users: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
    for (i, n) in nodes.iter().enumerate() {
        for e in &n.inputs {
            users[e.from].push(i);
        }
    }
    let mut order: Vec<usize> = (0..nodes.len()).filter(|&i| waiting[i] == 0).collect();
    let mut head = 0;
    while head < order.len() {
        let n = order[head];
        head += 1;
        for &u in &users[n] {
            waiting[u] -= 1;
            if waiting[u] == 0 {
                order.push(u);
            }
        }
    }
    if order.len() == nodes.len() {
        return Ok(order);
    }
    Err(describe_circle(nodes, &waiting))
}

fn describe_circle(nodes: &[Node], waiting: &[usize]) -> String {
    // Every unsorted node has an unsorted input, so walking inputs finds a circle.
    let mut at = (0..nodes.len()).find(|&i| waiting[i] > 0).unwrap_or(0);
    let mut seen = vec![usize::MAX; nodes.len()];
    let mut path = Vec::new();
    while seen[at] == usize::MAX {
        seen[at] = path.len();
        path.push(at);
        at = nodes[at].inputs.iter().map(|e| e.from).find(|&f| waiting[f] > 0).expect("a circle");
    }
    let circle = &path[seen[at]..];
    let mut steps = Vec::new();
    for (k, &n) in circle.iter().enumerate() {
        if !matches!(nodes[n].op, Op::Key(..)) {
            continue;
        }
        let listener = &nodes[circle[(k + circle.len() - 1) % circle.len()]];
        let source = &nodes[circle[(k + 1) % circle.len()]];
        let heard = if matches!(nodes[n].op, Op::Key(..)) && nodes[n].name.starts_with("link:") {
            format!("{} is in {} with {}", listener.label, nodes[n].label, source.owner)
        } else {
            format!("{} listens to {}", listener.label, source.owner)
        };
        steps.push(heard);
    }
    steps.reverse();
    format!("A circle can't be played: {}. Remove one of these.", steps.join("; "))
}

fn delays(nodes: &mut [Node], order: &[usize]) {
    for &n in order {
        let arrival = nodes[n].inputs.iter().map(|e| out_latency(&nodes[e.from])).max().unwrap_or(0);
        nodes[n].arrival = arrival;
        for k in 0..nodes[n].inputs.len() {
            let from = nodes[n].inputs[k].from;
            let need = arrival - out_latency(&nodes[from]);
            nodes[n].inputs[k].line = DelayLine::new(need);
        }
    }
}
