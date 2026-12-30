//! The plain functions hosts call. Strings go in as (address, length) in core
//! memory from `paw_alloc`, and come out through one text buffer.

use crate::auto::HOP;
use crate::graph::{Graph, BLOCK};
use crate::json::{self, n, obj, s, Value};
use crate::session::{self, check_range, resolve, STD};
use crate::tool::{Control, Def, Scale, Status, CHUNK, EARLIER, RATE};
use crate::tools;

pub const ABI: u32 = 1;

struct Engine {
    graph: Option<Graph>,
    text: Vec<u8>,
    numbers: Vec<f64>,
}

static mut ENGINE: Option<Engine> = None;

#[allow(static_mut_refs)]
fn engine() -> &'static mut Engine {
    // The core is single threaded: every instance has its own memory.
    unsafe { ENGINE.get_or_insert_with(|| Engine { graph: None, text: Vec::new(), numbers: Vec::new() }) }
}

fn say(text: String) -> *const u8 {
    let e = engine();
    e.text = text.into_bytes();
    e.text.as_ptr()
}

unsafe fn read<'a>(ptr: *const u8, len: usize) -> Result<&'a str, String> {
    core::str::from_utf8(core::slice::from_raw_parts(ptr, len)).map_err(|_| "Not UTF-8".to_string())
}

fn scale_name(s: Scale) -> &'static str {
    match s {
        Scale::Linear => "linear",
        Scale::Log => "log",
        Scale::Switch => "switch",
        Scale::Choice => "choice",
    }
}

fn control(c: &Control) -> Value {
    let mut items = vec![
        ("name", s(c.name)),
        ("label", s(c.label)),
        ("unit", s(c.unit)),
        ("min", n(c.min)),
        ("max", n(c.max)),
        ("default", n(c.default)),
        ("step", n(c.step)),
        ("scale", s(scale_name(c.scale))),
        ("automatable", Value::Bool(c.automatable)),
        ("structural", Value::Bool(c.structural)),
        ("help", s(c.help)),
    ];
    if !c.values.is_empty() {
        items.push(("values", Value::Arr(c.values.iter().map(|v| s(v)).collect())));
    }
    if !c.lines.is_empty() {
        items.push(("lines", Value::Arr(c.lines.iter().map(|v| s(v)).collect())));
    }
    if !c.names.is_empty() {
        items.push(("names", Value::Arr(c.names.iter().map(|v| s(v)).collect())));
    }
    if !c.follows.is_empty() {
        items.push(("follows", s(c.follows)));
    }
    obj(items)
}

/// Where `earlier` starts from other values than this version does.
fn earlier_defaults(d: &Def) -> Vec<(&'static str, Value)> {
    if !d.controls.iter().any(|c| c.values.contains(&EARLIER)) {
        return Vec::new();
    }
    let Some(before) = tools::find(d.kind, d.version - 1) else { return Vec::new() };
    let differs = |c: &&Control| d.controls.iter().any(|now| now.name == c.name && now.default != c.default);
    before.controls.iter().filter(differs).map(|c| (c.name, n(c.default))).collect()
}

/// The tool and control table, as `engine/tools.json` stores it.
pub fn describe() -> String {
    let tool_list: Vec<Value> = tools::all()
        .map(|d| {
            obj(vec![
                ("kind", s(d.kind)),
                ("version", n(d.version as f64)),
                ("since", n(tools::since(d.kind, d.version) as f64)),
                ("label", s(d.label)),
                ("status", s(match d.status {
                    Status::Ready => "ready",
                    Status::Reference => "reference",
                    Status::Stub => "stub",
                })),
                ("controls", Value::Arr(d.controls.iter().map(control).collect())),
                ("earlier_defaults", obj(earlier_defaults(d))),
                ("groups", Value::Arr(d.groups.iter().map(|g| obj(vec![
                    ("name", s(g.name)),
                    ("label", s(g.label)),
                    ("max", n(g.max as f64)),
                    ("keyed", Value::Bool(g.keyed)),
                    ("controls", Value::Arr(g.controls.iter().map(control).collect())),
                ])).collect())),
                ("key", Value::Bool(d.key)),
                ("meters", Value::Arr(d.meters.iter().map(|m| s(m)).collect())),
                ("auto_level", Value::Bool(d.auto.level)),
                ("auto_level_default", Value::Bool(d.auto.level && d.auto.default_on)),
            ])
        })
        .collect();
    json::text(&obj(vec![
        ("abi", n(ABI as f64)),
        ("rate", n(RATE)),
        ("block", n(BLOCK as f64)),
        ("chunk", n(CHUNK as f64)),
        ("sound", n(tools::SOUND as f64)),
        ("standard", Value::Arr(STD.iter().map(|c| control(c)).collect())),
        ("tools", Value::Arr(tool_list)),
        ("strings", obj(["modelled", "recorded"].into_iter().map(|engine| (engine, Value::Arr(crate::strings::controls(engine).map(control).collect()))).collect())),
        ("instruments", Value::Arr(crate::synth::CONTROLS.iter().map(control).collect())),
    ]))
}

#[no_mangle]
pub extern "C" fn paw_abi() -> u32 {
    ABI
}

#[no_mangle]
pub extern "C" fn paw_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// # Safety
/// `ptr` and `len` come from `paw_alloc`.
#[no_mangle]
pub unsafe extern "C" fn paw_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

/// Length of the text the last call returned.
#[no_mangle]
pub extern "C" fn paw_text_len() -> usize {
    engine().text.len()
}

#[no_mangle]
pub extern "C" fn paw_describe() -> *const u8 {
    say(describe())
}

/// Builds the graph for a song (`song.json`'s `song` object). A build already
/// loaded hands over its running state. Returns 0, or 1 with the reason in the
/// text buffer; on failure the previous graph keeps playing.
///
/// # Safety
/// `ptr` and `len` name UTF-8 in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_load(ptr: *const u8, len: usize) -> u32 {
    let built = read(ptr, len)
        .and_then(json::parse)
        .and_then(|v| session::read(&v))
        .and_then(|session| Graph::prepare(&session, engine().graph.as_ref()));
    match built {
        Ok(mut graph) => {
            let e = engine();
            if let Some(old) = e.graph.take() {
                graph.adopt(old);
            }
            crate::data::keep(&graph.sounds());
            graph.room();
            e.graph = Some(graph);
            say(String::new());
            0
        }
        Err(reason) => {
            say(reason);
            1
        }
    }
}

/// Registers interleaved stereo at 48 kHz under a name a stage's `file` uses,
/// before the song is loaded. Sounds no loaded stage names are forgotten at the
/// next load. Returns 0, or 1 with the reason in the text buffer.
///
/// # Safety
/// `name` and `len` name UTF-8, `data` holds `frames * 2` floats, all in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_sound(name: *const u8, len: usize, data: *const u8, frames: usize) -> u32 {
    let result = read(name, len).and_then(|name| {
        // One frame too many is enough for the refusal.
        let samples: Vec<f32> = (0..frames.min(crate::data::LONGEST + 1) * 2).map(|i| core::ptr::read_unaligned(data.add(4 * i).cast::<f32>())).collect();
        crate::data::register(name, &samples)
    });
    match result {
        Ok(()) => 0,
        Err(e) => {
            say(e);
            1
        }
    }
}

/// Drops the graph, so the next load starts fresh.
#[no_mangle]
pub extern "C" fn paw_unload() {
    engine().graph = None;
}

/// The text of the last failed load.
#[no_mangle]
pub extern "C" fn paw_message() -> *const u8 {
    engine().text.as_ptr()
}

fn layout_of(g: &Graph) -> Value {
    let inputs = g.inputs.iter().map(|i| obj(vec![("name", s(&i.name)), ("kind", s(if i.is_return { "return" } else { "track" }))])).collect();
    let outputs = g.outputs.iter().map(|o| obj(vec![("name", s(&o.name)), ("kind", s(o.kind.name()))])).collect();
    let mut at = 0;
    let tool_list = g
        .tool_names()
        .iter()
        .map(|&(i, name)| {
            let t = g.tool(i).expect("a tool node");
            let mut meters: Vec<&str> = t.stage.def.meters.to_vec();
            if t.stage.def.auto.level {
                meters.push("auto_db");
            }
            let at_here = at;
            at += meters.len();
            obj(vec![
                ("node", n(i as f64)),
                ("name", s(name)),
                ("id", s(&t.stage.id)),
                ("kind", s(t.stage.def.kind)),
                ("version", n(t.stage.def.version as f64)),
                ("latency", n(t.latency as f64)),
                ("meter_at", n(at_here as f64)),
                ("meters", Value::Arr(meters.iter().map(|m| s(m)).collect())),
            ])
        })
        .collect();
    obj(vec![
        ("latency", n(g.latency as f64)),
        ("whole_mix", Value::Bool(g.whole_mix)),
        ("stem_latency", n(g.stem_latency as f64)),
        ("inputs", Value::Arr(inputs)),
        ("outputs", Value::Arr(outputs)),
        ("tools", Value::Arr(tool_list)),
        ("output_meter_at", n(at as f64)),
        ("meter_count", n(g.meters.len() as f64)),
    ])
}

#[no_mangle]
pub extern "C" fn paw_layout() -> *const u8 {
    let text = engine().graph.as_ref().map(|g| json::text(&layout_of(g))).unwrap_or_else(|| "null".into());
    say(text)
}

#[no_mangle]
pub extern "C" fn paw_input(index: usize) -> *mut f32 {
    engine().graph.as_mut().and_then(|g| g.ext.get_mut(index)).map_or(core::ptr::null_mut(), |b| b.as_mut_ptr())
}

/// With `on` 1 the tools of the track at input `input` are left alone and its
/// input is taken as their finished sound, as `paw_tap` of another instance
/// gives it on the same frames. Lasts until the next load. Returns 0, or 1 when
/// there is no such track.
#[no_mangle]
pub extern "C" fn paw_hold(input: usize, on: u32) -> u32 {
    u32::from(!engine().graph.as_mut().is_some_and(|g| g.hold(input, on != 0)))
}

/// The block of the track at input `input` after its tools, delayed by those
/// tools only; null when there is no such track.
#[no_mangle]
pub extern "C" fn paw_tap(input: usize) -> *const f32 {
    engine().graph.as_ref().and_then(|g| g.tap(input)).map_or(core::ptr::null(), |b| b.as_ptr())
}

/// How many samples `paw_tap` of this input lags, from the tools on its chain.
#[no_mangle]
pub extern "C" fn paw_tap_delay(input: usize) -> usize {
    engine().graph.as_ref().map_or(0, |g| g.tap_delay(input))
}

#[no_mangle]
pub extern "C" fn paw_output(index: usize) -> *const f32 {
    let Some(g) = engine().graph.as_ref() else { return core::ptr::null() };
    g.outputs.get(index).map_or(core::ptr::null(), |o| g.bufs[o.node].as_ptr())
}

/// Processes one block of 128 samples.
#[no_mangle]
pub extern "C" fn paw_run() {
    if let Some(g) = engine().graph.as_mut() {
        g.run();
    }
}

#[no_mangle]
pub extern "C" fn paw_seek(frame: f64) {
    if let Some(g) = engine().graph.as_mut() {
        g.seek(frame as i64);
    }
}

/// Nothing is being played any more: the next load takes over at once.
#[no_mangle]
pub extern "C" fn paw_rest() {
    if let Some(g) = engine().graph.as_mut() {
        g.rest();
    }
}

/// Moves the song position and keeps everything heard, for a loop that wraps.
#[no_mangle]
pub extern "C" fn paw_jump(frame: f64) {
    if let Some(g) = engine().graph.as_mut() {
        g.jump(frame as i64);
    }
}

/// Song samples `lo..hi` play round and round (`hi <= lo`: no loop). Set after
/// `paw_seek`; the core then wraps each part when its delayed sound gets there.
#[no_mangle]
pub extern "C" fn paw_loop(lo: f64, hi: f64) {
    if let Some(g) = engine().graph.as_mut() {
        g.set_loop(lo as i64, hi as i64);
    }
}

#[no_mangle]
pub extern "C" fn paw_position() -> f64 {
    engine().graph.as_ref().map_or(0.0, |g| g.frame as f64)
}

/// A knob move on tool node `node`: the control by its automation name.
/// Returns 0, or 1 with the reason in the text buffer.
///
/// # Safety
/// `ptr` and `len` name UTF-8 in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_set(node: usize, ptr: *const u8, len: usize, value: f64) -> u32 {
    let result = (|| -> Result<(), String> {
        let name = read(ptr, len)?;
        let g = engine().graph.as_mut().ok_or("Nothing is loaded")?;
        let t = g.tool(node).ok_or("There is no such tool")?;
        let (target, c) = resolve(&t.stage, name).ok_or_else(|| format!("{} has no control '{name}'", t.stage.def.label))?;
        if c.structural {
            return Err(format!("'{name}' changes the build; load the song again"));
        }
        check_range(c, value, name)?;
        g.set(node, target, value);
        Ok(())
    })();
    match result {
        Ok(()) => 0,
        Err(e) => {
            say(e);
            1
        }
    }
}

/// A fader move on a track, by input index. `read` bit 1 keeps the song's volume
/// automation, bit 2 its pan automation.
#[no_mangle]
pub extern "C" fn paw_fader(input: usize, gain_db: f64, pan: f64, on: u32, read: u32) -> u32 {
    let Some(g) = engine().graph.as_mut() else { return 1 };
    let Some(name) = g.inputs.get(input).filter(|i| !i.is_return).map(|i| i.name.clone()) else { return 1 };
    u32::from(!g.fader(&name, gain_db, pan.clamp(-1.0, 1.0), on != 0, [read & 1 != 0, read & 2 != 0]))
}

/// Preview only: with `on`, only what tool node `node` of the track at input
/// `input` changes is heard, or with `node` -1 what the track's whole chain
/// changes. Returns 0, or 1 when there is no such track or tool.
#[no_mangle]
pub extern "C" fn paw_listen(input: usize, node: i32, on: u32) -> u32 {
    let Some(g) = engine().graph.as_mut() else { return 1 };
    if on == 0 {
        g.listen(None);
        return 0;
    }
    let Some(name) = g.inputs.get(input).filter(|i| !i.is_return).map(|i| i.name.clone()) else { return 1 };
    u32::from(!g.listen(Some((&name, usize::try_from(node).ok()))))
}

#[no_mangle]
pub extern "C" fn paw_meters() -> *const f32 {
    engine().graph.as_ref().map_or(core::ptr::null(), |g| g.meters.as_ptr())
}

/// Turns measuring of loudness over the song on or off (`paw_analysis`).
#[no_mangle]
pub extern "C" fn paw_analyze(on: u32) {
    if let Some(g) = engine().graph.as_mut() {
        g.analysis = (on != 0).then(|| vec![Default::default(); g.outputs.len()]);
    }
}

/// Loudness in LUFS per 100 ms step of every output.
#[no_mangle]
pub extern "C" fn paw_analysis() -> *const u8 {
    let text = engine()
        .graph
        .as_ref()
        .and_then(|g| {
            let lanes = g.analysis.as_ref()?;
            let items = lanes.iter().zip(&g.outputs).map(|(l, o)| obj(vec![
                ("name", s(&o.name)),
                ("kind", s(o.kind.name())),
                ("lufs", Value::Arr(l.loudness().into_iter().map(|v| n(v as f64)).collect())),
            ])).collect();
            Some(json::text(&obj(vec![("hop", n(HOP as f64)), ("outputs", Value::Arr(items))])))
        })
        .unwrap_or_else(|| "null".into());
    say(text)
}

/// Turns the values measured so far into the stored ones and replays them.
/// Returns 1 when the song should be heard once more from its start and this
/// called again, else 0.
#[no_mangle]
pub extern "C" fn paw_solve() -> u32 {
    engine().graph.as_mut().map_or(0, |g| u32::from(g.solve()))
}

/// The stored automatic values, for another instance of the core to replay.
#[no_mangle]
pub extern "C" fn paw_lanes() -> *const u8 {
    let text = engine()
        .graph
        .as_ref()
        .map(|g| {
            let list = g.lanes().into_iter().flat_map(|(name, bus)| {
                bus.lanes.iter().enumerate().map(move |(i, l)| obj(vec![
                    ("name", s(name)),
                    ("lane", n(i as f64)),
                    ("corr", Value::Arr(l.corr.iter().map(|&v| n(v as f64)).collect())),
                    ("input", Value::Arr(l.input.iter().map(|&v| n(v as f64)).collect())),
                    ("jumps", Value::Arr(l.jumps.iter().map(|&v| n(v as f64)).collect())),
                    ("input_jumps", Value::Arr(l.input_jumps.iter().map(|&v| n(v as f64)).collect())),
                ]))
            }).collect();
            let peaks = g.peaks().into_iter().map(|(name, loudest, peak)| obj(vec![("name", s(name)), ("loudest", n(loudest)), ("peak", n(peak))])).collect();
            json::text(&obj(vec![("hop", n(HOP as f64)), ("lanes", Value::Arr(list)), ("peaks", Value::Arr(peaks))]))
        })
        .unwrap_or_else(|| "null".into());
    say(text)
}

/// # Safety
/// `ptr` and `len` name UTF-8 in core memory.
#[no_mangle]
pub unsafe extern "C" fn paw_lanes_load(ptr: *const u8, len: usize) -> u32 {
    let result = read(ptr, len).and_then(json::parse).and_then(|v| {
        let g = engine().graph.as_mut().ok_or_else(|| "Nothing is loaded".to_string())?;
        let values = |v: &Value| v.arr().iter().map(|x| x.num().unwrap_or(0.0) as f32).collect::<Vec<f32>>();
        for l in v.get("lanes").arr() {
            let name = l.get("name").str().unwrap_or("");
            let lane = l.get("lane").num().unwrap_or(0.0) as usize;
            let positions = |v: &Value| v.arr().iter().filter_map(Value::num).map(|x| x as i64).collect::<Vec<i64>>();
            if !g.load_lane(name, lane, values(l.get("corr")), values(l.get("input")), positions(l.get("jumps")), positions(l.get("input_jumps"))) {
                return Err(format!("The stored values don't fit this song: {name}"));
            }
        }
        for p in v.get("peaks").arr() {
            let name = p.get("name").str().unwrap_or("");
            if !g.load_peak(name, p.get("loudest").num().unwrap_or(0.0), p.get("peak").num().unwrap_or(0.0)) {
                return Err(format!("The stored values don't fit this song: {name}"));
            }
        }
        Ok(())
    });
    match result {
        Ok(()) => 0,
        Err(e) => {
            say(e);
            1
        }
    }
}

/// Room for `count` numbers, for `paw_lane_load`.
#[no_mangle]
pub extern "C" fn paw_numbers(count: usize) -> *mut f64 {
    let e = engine();
    e.numbers.clear();
    e.numbers.resize(count, 0.0);
    e.numbers.as_mut_ptr()
}

/// `paw_lanes_load` for one lane, from numbers instead of text, which takes
/// no time on the audio thread. `paw_numbers` holds `steps` corrections, then
/// as many input levels, then `jumps` positions, then those of the input
/// level; the text is the tool's name.
#[no_mangle]
pub unsafe extern "C" fn paw_lane_load(ptr: *const u8, len: usize, lane: usize, steps: usize, jumps: usize) -> u32 {
    let result = read(ptr, len).and_then(|name| {
        let e = engine();
        let fits = steps.checked_mul(2).and_then(|n| n.checked_add(jumps)).is_some_and(|n| n <= e.numbers.len());
        if !fits {
            return Err("The stored values are cut off".to_string());
        }
        let (values, at) = e.numbers.split_at(2 * steps);
        let single = |v: &[f64]| v.iter().map(|&x| x as f32).collect::<Vec<f32>>();
        let (corr, input) = values.split_at(steps);
        let (at, levels) = at.split_at(jumps);
        let positions = |v: &[f64]| v.iter().map(|&x| x as i64).collect::<Vec<i64>>();
        let g = e.graph.as_mut().ok_or_else(|| "Nothing is loaded".to_string())?;
        if !g.load_lane(name, lane, single(corr), single(input), positions(at), positions(levels)) {
            return Err(format!("The stored values don't fit this song: {name}"));
        }
        Ok(())
    });
    match result {
        Ok(()) => 0,
        Err(e) => {
            say(e);
            1
        }
    }
}

/// Whether the loaded song has any value to measure over its whole length.
#[no_mangle]
pub extern "C" fn paw_needs_measuring() -> u32 {
    engine().graph.as_ref().map_or(0, |g| u32::from(g.needs_measuring()))
}

/// Whether any tool of the loaded song asks for the measuring pass to be heard twice.
#[no_mangle]
pub extern "C" fn paw_measures_twice() -> u32 {
    engine().graph.as_ref().map_or(0, |g| u32::from(g.measures_twice()))
}

/// Hear the next pass as a second measuring pass: replay the stored values and record again.
#[no_mangle]
pub extern "C" fn paw_measure_again() {
    if let Some(g) = engine().graph.as_mut() {
        g.measure_again();
    }
}

/// How many tools `paw_errors` would list; safe to ask every few blocks.
#[no_mangle]
pub extern "C" fn paw_error_count() -> usize {
    engine().graph.as_ref().map_or(0, |g| g.errors.len())
}

/// Tools that produced a bad number and were bypassed: [{name, frame}].
#[no_mangle]
pub extern "C" fn paw_errors() -> *const u8 {
    let list = engine()
        .graph
        .as_ref()
        .map(|g| g.errors.iter().map(|(name, frame)| obj(vec![("name", s(name)), ("frame", n(*frame as f64))])).collect())
        .unwrap_or_default();
    say(json::text(&Value::Arr(list)))
}
