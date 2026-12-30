//! The tool contract. A tool is one file in `tools/`: a control table, a fixed
//! delay, and `reset`, `update` and `process`. The core does everything else:
//! automation, smoothing, bypass, mix, Mid/Side/Left/Right, automatic level,
//! key routing, delay matching, meters. See `engine/CONTRACT.md`.

/// Longest piece of audio one `process` call gets. Pieces are cut on a fixed
/// grid of the song position, so the block size of the host never changes the sound.
pub const CHUNK: usize = 16;

use crate::data::StageData;

/// The core runs at this rate. Automatic level uses filters defined for it.
pub const RATE: f64 = 48000.0;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scale {
    /// A straight range.
    Linear,
    /// A range that reads as ratios (frequency, time). `min` must be above zero.
    Log,
    /// 0 or 1.
    Switch,
    /// One of `values`; the number is the index.
    Choice,
}

#[derive(Clone, Copy, Debug)]
pub struct Control {
    /// Stable key in the song file and in automation. Never rename one.
    pub name: &'static str,
    pub label: &'static str,
    pub unit: &'static str,
    pub min: f64,
    pub max: f64,
    pub default: f64,
    pub step: f64,
    pub scale: Scale,
    /// Names for `Scale::Choice`, in index order.
    pub values: &'static [&'static str],
    pub automatable: bool,
    /// Changing it builds a fresh instance; it may change the delay.
    pub structural: bool,
    /// One plain sentence.
    pub help: &'static str,
    /// For a choice between sounds: what each value is heard as, in the order of `values`.
    pub lines: &'static [&'static str],
    /// The plain name of each value, where the value's own word is not one.
    pub names: &'static [&'static str],
    /// Another choice the names and lines depend on: they then hold one row per value of it, in its order.
    pub follows: &'static str,
}

/// The value of a choice that plays the version of the tool before it, sample for
/// sample and with that version's defaults.
pub const EARLIER: &str = "earlier";

impl Control {
    const fn base(name: &'static str, label: &'static str, help: &'static str) -> Control {
        Control { name, label, unit: "", min: 0.0, max: 1.0, default: 0.0, step: 0.01, scale: Scale::Linear, values: &[], automatable: true, structural: false, help, lines: &[], names: &[], follows: "" }
    }
    pub const fn linear(name: &'static str, label: &'static str, unit: &'static str, min: f64, max: f64, default: f64, step: f64, help: &'static str) -> Control {
        let mut c = Control::base(name, label, help);
        c.unit = unit;
        c.min = min;
        c.max = max;
        c.default = default;
        c.step = step;
        c
    }
    pub const fn log(name: &'static str, label: &'static str, unit: &'static str, min: f64, max: f64, default: f64, step: f64, help: &'static str) -> Control {
        let mut c = Control::linear(name, label, unit, min, max, default, step, help);
        c.scale = Scale::Log;
        c
    }
    pub const fn switch(name: &'static str, label: &'static str, default: bool, help: &'static str) -> Control {
        let mut c = Control::base(name, label, help);
        c.scale = Scale::Switch;
        c.default = if default { 1.0 } else { 0.0 };
        c.step = 1.0;
        c
    }
    pub const fn choice(name: &'static str, label: &'static str, values: &'static [&'static str], default: usize, help: &'static str) -> Control {
        let mut c = Control::base(name, label, help);
        c.scale = Scale::Choice;
        c.values = values;
        c.max = values.len() as f64 - 1.0;
        c.default = default as f64;
        c.step = 1.0;
        c
    }
    pub const fn heard_as(mut self, lines: &'static [&'static str]) -> Control {
        assert!(!lines.is_empty() && lines.len() % self.values.len() == 0);
        self.lines = lines;
        self
    }
    pub const fn named(mut self, names: &'static [&'static str]) -> Control {
        assert!(!names.is_empty() && names.len() % self.values.len() == 0);
        self.names = names;
        self
    }
    pub const fn follows(mut self, other: &'static str) -> Control {
        self.follows = other;
        self
    }
    pub const fn fixed(mut self) -> Control {
        self.automatable = false;
        self
    }
    pub const fn structural(mut self) -> Control {
        self.structural = true;
        self.automatable = false;
        self
    }
}

/// A repeated set of controls, such as EQ bands. Items in the song file are
/// objects with an `id` and the controls by name; automation names them
/// `<group>.<id>.<control>`.
#[derive(Clone, Copy, Debug)]
pub struct Group {
    pub name: &'static str,
    pub label: &'static str,
    /// The most items the tool itself supports. This is a property of the tool,
    /// never of tracks or connections, which have no limit.
    pub max: usize,
    pub controls: &'static [Control],
    /// Each item can take its own key input (`"key"` inside the item).
    pub keyed: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    /// Offered to people and agents.
    Ready,
    /// The worked example. It runs, but Studio and agents do not list it.
    Reference,
    /// A reserved line. Songs that use it are refused until its owner builds it.
    Stub,
}

#[derive(Clone, Copy, Debug)]
pub struct Auto {
    /// The core measures loudness before and after and can hold them equal.
    /// Adds the `auto_level` and `out_db` controls.
    pub level: bool,
    /// New instances start with `auto_level` on.
    pub default_on: bool,
    /// Extra before/after pairs the tool records itself, such as one per band.
    pub lanes: usize,
}

impl Auto {
    pub const NONE: Auto = Auto { level: false, default_on: false, lanes: 0 };
    pub const LEVEL: Auto = Auto { level: true, default_on: true, lanes: 0 };
}

#[derive(Clone, Copy)]
pub struct Def {
    pub kind: &'static str,
    /// Raise it when the sound of the tool changes, and keep the old entry.
    pub version: u32,
    pub label: &'static str,
    pub status: Status,
    pub controls: &'static [Control],
    pub groups: &'static [Group],
    /// The tool accepts a main key (side-chain) input, and linked groups.
    pub key: bool,
    /// Names of the values the tool writes into `Io::meters`.
    pub meters: &'static [&'static str],
    pub auto: Auto,
    pub make: fn(&Params) -> Box<dyn Tool>,
}

pub trait Tool {
    /// Fixed delay in samples for this instance. Only structural controls may
    /// change it, never a moving control.
    fn latency(&self) -> usize {
        0
    }
    /// Samples a fresh instance must hear before it may take over from the same
    /// tool set to another of its sounds: a tail that is still building up would
    /// leave a hole.
    fn build_up(&self) -> usize {
        0
    }
    /// Forget everything heard so far.
    fn reset(&mut self);
    /// Called before `process` whenever a control value changed. Do not allocate.
    fn update(&mut self, _params: &Params) {}
    /// Process `io.left` / `io.right` in place; at most `CHUNK` samples. No
    /// allocation, no locks. Output is delayed by exactly `latency()`.
    fn process(&mut self, io: &mut Io);
    /// Called once after each measuring pass, when the automatic values are
    /// solved: a tool that keeps a value of the whole song (a loudness target)
    /// turns its measured lanes into it here. `paw_lanes` carries it to another
    /// instance.
    fn solve(&mut self, _auto: &mut crate::auto::AutoBus) {}
    /// True for a tool that splits, sets a level per band and records what it
    /// sends out with `AutoBus::record_split`.
    fn splits(&self) -> bool {
        false
    }
    /// True when the tool only behaves as it will in playback once the values of
    /// a whole pass are stored: it places something from them, or follows the
    /// stored loudness. The song is then measured twice.
    fn measures_twice(&self, _params: &Params) -> bool {
        false
    }
    /// True when silent input can only give silent output from here on: every
    /// delayed or ringing sample is gone and hearing more silence changes
    /// nothing. The core then leaves `process` out until sound arrives. A tool
    /// that answers yes has already set its meters to their resting values.
    fn settled(&self) -> bool {
        false
    }
    /// The stage's recording and notes, handed over once after `make` and
    /// again when its notes change. Allocate here, never in `process`.
    fn load(&mut self, _data: &StageData) {}
    /// Turns `piece`, sound as the tool was or was not given it, the way the
    /// tool turns sound it leaves alone: through its splits, with nothing done
    /// to the bands. The core blends Mix, channel scopes and ranges with this
    /// and not with the sound as it came, which would cancel around a split.
    /// False when the tool turns nothing, and `piece` is as it was. Called
    /// after `process` on a piece in time with its output; each `slot` below
    /// `TURNS` keeps filters of its own, for one kind of sound.
    fn unchanged(&mut self, _slot: usize, _piece: &mut [[f32; CHUNK]; 2], _n: usize) -> bool {
        false
    }
}

/// The sounds the core asks `unchanged` for: all of it, what the channel scope
/// keeps from the tool, and the part the ranges give it.
pub const TURNS: usize = 3;

/// Control values: the current value at the end of this piece and the value at
/// its start, so a tool can move gains on every sample.
#[derive(Clone, Debug, Default)]
pub struct Params {
    pub(crate) now: Vec<f64>,
    pub(crate) was: Vec<f64>,
    /// Start of each group in `now`, its item width and item count.
    pub(crate) groups: Vec<(usize, usize, usize)>,
}

impl Params {
    /// Builds values outside the core, for a tool's own unit tests.
    pub fn new(top: Vec<f64>, groups: Vec<(usize, Vec<Vec<f64>>)>) -> Params {
        let mut now = top;
        let mut layout = Vec::new();
        for (width, items) in groups {
            layout.push((now.len(), width, items.len()));
            for item in items {
                now.extend(item);
            }
        }
        Params { was: now.clone(), now, groups: layout }
    }
    #[inline]
    pub fn get(&self, control: usize) -> f64 {
        self.now[control]
    }
    #[inline]
    pub fn was(&self, control: usize) -> f64 {
        self.was[control]
    }
    #[inline]
    pub fn count(&self, group: usize) -> usize {
        self.groups[group].2
    }
    #[inline]
    pub fn item(&self, group: usize, index: usize, control: usize) -> f64 {
        let (start, width, _) = self.groups[group];
        self.now[start + index * width + control]
    }
    #[inline]
    pub fn item_was(&self, group: usize, index: usize, control: usize) -> f64 {
        let (start, width, _) = self.groups[group];
        self.was[start + index * width + control]
    }
}

/// One piece of audio for a tool.
pub struct Io<'a> {
    pub left: &'a mut [f32],
    pub right: &'a mut [f32],
    pub params: &'a Params,
    /// Key inputs: slot 0 is the main key, then one per item of each keyed
    /// group, in group and item order. `None` when nothing is connected.
    pub(crate) keys: &'a [Option<[f32; CHUNK * 2]>],
    /// Values to show; one per name in `Def::meters`.
    pub meters: &'a mut [f32],
    pub auto: &'a mut crate::auto::AutoBus,
    /// Song position in samples of the first output sample of this piece.
    pub frame: i64,
    /// Samples per quarter note at the song's tempo, for times in note values.
    pub quarter: f64,
    /// Fader level in dB, at `frame`, of the track whose chain the tool is in:
    /// volume automation included, -120 while muted or left out by a solo. 0 on
    /// returns and the master.
    pub own_gain_db: f64,
}

impl Io<'_> {
    #[inline]
    pub fn len(&self) -> usize {
        self.left.len()
    }
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.left.is_empty()
    }
    /// Value of a control at sample `i` of this piece, moving evenly.
    #[inline]
    pub fn ramp(&self, control: usize, i: usize) -> f64 {
        let a = self.params.was(control);
        let b = self.params.get(control);
        a + (b - a) * ((i + 1) as f64 / self.left.len() as f64)
    }
    /// The main key, already delay-matched to `left`/`right`.
    #[inline]
    pub fn key(&self) -> Option<(&[f32], &[f32])> {
        self.key_slot(0)
    }
    /// The key of one item of a keyed group, such as one band.
    #[inline]
    pub fn item_key(&self, group: usize, index: usize) -> Option<(&[f32], &[f32])> {
        self.key_slot(1 + (0..group).map(|g| self.params.count(g)).sum::<usize>() + index)
    }
    #[inline]
    pub fn key_slot(&self, slot: usize) -> Option<(&[f32], &[f32])> {
        let n = self.left.len();
        self.keys.get(slot)?.as_ref().map(|k| (&k[..n], &k[CHUNK..CHUNK + n]))
    }
}
