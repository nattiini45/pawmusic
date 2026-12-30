//! Test helpers a tool worker can use alone: build a song, run it the way the
//! hosts do, and check the rules every tool must keep. Each check returns an
//! error message, so a planted fake can show that it fails.

use std::collections::HashMap;

use crate::graph::{Fault, Graph, OutputKind, BLOCK};
use crate::json;
use crate::session;
use crate::tool::RATE;

pub type Stereo = [Vec<f32>; 2];

pub fn stereo(n: usize, f: impl Fn(usize) -> (f32, f32)) -> Stereo {
    let mut out = [Vec::with_capacity(n), Vec::with_capacity(n)];
    for i in 0..n {
        let (l, r) = f(i);
        out[0].push(l);
        out[1].push(r);
    }
    out
}

pub fn sine(n: usize, hz: f64, db: f64) -> Stereo {
    let a = crate::math::db_to_lin(db);
    stereo(n, |i| {
        let v = (a * (2.0 * crate::math::PI * hz * i as f64 / RATE).sin()) as f32;
        (v, v)
    })
}

/// Repeatable noise between -1 and 1 times `db`.
pub fn noise(n: usize, seed: u32, db: f64) -> Stereo {
    let a = crate::math::db_to_lin(db) as f32;
    let mut z = seed.wrapping_mul(2654435761) | 1;
    let mut next = move || {
        z ^= z << 13;
        z ^= z >> 17;
        z ^= z << 5;
        (z as f32 / 2147483648.0 - 1.0) * a
    };
    let mut out = [vec![0.0; n], vec![0.0; n]];
    for i in 0..n {
        out[0][i] = next();
        out[1][i] = next();
    }
    out
}

pub fn build(song: &str) -> Result<Graph, String> {
    Graph::build(&session::read(&json::parse(song)?)?)
}

#[derive(Clone, Copy, Default)]
pub struct Options {
    /// Song sample to start at.
    pub start: usize,
    pub fault: Option<Fault>,
    /// Skip the measuring pass and use the running estimate only.
    pub live_only: bool,
}

/// Every output, with the delay removed, `frames` long from `start`.
pub struct Run {
    pub outputs: HashMap<(OutputKind, String), Stereo>,
    pub latency: usize,
    pub stem_latency: usize,
}

impl Run {
    pub fn get(&self, kind: OutputKind, name: &str) -> &Stereo {
        &self.outputs[&(kind, name.to_string())]
    }
    pub fn post(&self, name: &str) -> &Stereo {
        self.get(OutputKind::Post, name)
    }
    pub fn master(&self) -> &Stereo {
        self.get(OutputKind::Master, "Master")
    }
}

fn pass(graph: &mut Graph, inputs: &[(&str, &Stereo)], start: usize, frames: usize) -> HashMap<(OutputKind, String), Stereo> {
    graph.seek(start as i64);
    let sources: Vec<Option<&Stereo>> = graph.inputs.iter().map(|i| inputs.iter().find(|(n, _)| *n == i.name).map(|(_, s)| *s)).collect();
    let total = frames + graph.latency.max(graph.stem_latency);
    let mut out: Vec<Stereo> = graph.outputs.iter().map(|_| [Vec::with_capacity(total + BLOCK), Vec::with_capacity(total + BLOCK)]).collect();
    let mut at = start;
    while at < start + total {
        for (k, source) in sources.iter().enumerate() {
            for c in 0..2 {
                for i in 0..BLOCK {
                    graph.ext[k][c * BLOCK + i] = source.and_then(|s| s[c].get(at + i).copied()).unwrap_or(0.0);
                }
            }
        }
        graph.run();
        for (o, output) in graph.outputs.iter().enumerate() {
            let buf = &graph.bufs[output.node];
            out[o][0].extend_from_slice(&buf[..BLOCK]);
            out[o][1].extend_from_slice(&buf[BLOCK..]);
        }
        at += BLOCK;
    }
    graph
        .outputs
        .iter()
        .zip(out)
        .map(|(o, s)| {
            let skip = if o.kind == OutputKind::Master { graph.latency } else { graph.stem_latency };
            let cut = |v: &Vec<f32>| v[skip..skip + frames].to_vec();
            ((o.kind, o.name.clone()), [cut(&s[0]), cut(&s[1])])
        })
        .collect()
}

/// Runs a song the way the export does: a measuring pass from the start when a
/// tool has automatic values, then the values stored, then the render from
/// `options.start`.
pub fn render(song: &str, inputs: &[(&str, &Stereo)], frames: usize, options: Options) -> Result<Run, String> {
    let mut graph = build(song)?;
    if let Some(f) = options.fault {
        graph.plant(f);
    }
    if !options.live_only && graph.needs_measuring() {
        let end = inputs.iter().map(|(_, s)| s[0].len()).max().unwrap_or(0).max(options.start + frames);
        pass(&mut graph, inputs, 0, end);
        while graph.solve() {
            pass(&mut graph, inputs, 0, end);
        }
    }
    let outputs = pass(&mut graph, inputs, options.start, frames);
    Ok(Run { outputs, latency: graph.latency, stem_latency: graph.stem_latency })
}

/// A song with one track "T" holding one tool, and a key track "K" when `keyed`.
pub fn one_tool(kind: &str, params: &str, extra: &str, keyed: bool) -> String {
    let key = if keyed { r#","key":{"track":"K"}"# } else { "" };
    let extra = if extra.is_empty() { String::new() } else { format!(",{extra}") };
    let k = if keyed { r#","K":{}"# } else { "" };
    format!(r#"{{"bpm":120,"tracks":{{"T":{{"fx":[{{"fx":"{kind}","id":"x","params":{params}{key}{extra}}}]}}{k}}}}}"#)
}

pub fn max_difference(a: &Stereo, b: &Stereo) -> (f32, usize) {
    let mut worst = (0.0, 0);
    for c in 0..2 {
        for (i, (x, y)) in a[c].iter().zip(&b[c]).enumerate() {
            let d = (x - y).abs();
            if d > worst.0 || !d.is_finite() {
                worst = (d, i);
            }
        }
    }
    worst
}

fn same(a: &Stereo, b: &Stereo, within: f32, what: &str) -> Result<(), String> {
    let (d, at) = max_difference(a, b);
    if d <= within && a[0].len() == b[0].len() {
        Ok(())
    } else {
        Err(format!("{what}: differs by {d} at sample {at}"))
    }
}

/// Bypass is the input, delayed by the reported delay, to the sample.
pub fn check_bypass(kind: &str, params: &str) -> Result<(), String> {
    let x = noise(9600, 1, -6.0);
    let song = one_tool(kind, params, r#""bypass":true"#, false);
    let run = render(&song, &[("T", &x)], 9600, Options::default())?;
    same(run.post("T"), &x, 0.0, "bypass")
}

/// With settings that should change nothing, the change is at or below -120 dBFS.
pub fn check_neutral(kind: &str, neutral: &str) -> Result<(), String> {
    let x = noise(9600, 2, -6.0);
    let run = render(&one_tool(kind, neutral, r#""auto_level":false"#, false), &[("T", &x)], 9600, Options::default())
        .or_else(|_| render(&one_tool(kind, neutral, "", false), &[("T", &x)], 9600, Options::default()))?;
    same(run.post("T"), &x, 1e-6, "neutral")
}

/// An impulse comes out exactly where the reported delay says (with neutral settings).
pub fn check_delay(kind: &str, neutral: &str) -> Result<(), String> {
    let x = stereo(4800, |i| if i == 1000 { (0.5, 0.5) } else { (0.0, 0.0) });
    let run = render(&one_tool(kind, neutral, "", false), &[("T", &x)], 4800, Options::default())?;
    let y = &run.post("T")[0];
    let peak = (0..y.len()).max_by(|&a, &b| y[a].abs().total_cmp(&y[b].abs())).unwrap_or(0);
    if peak == 1000 {
        Ok(())
    } else {
        Err(format!("delay: the impulse arrived {} samples off", peak as i64 - 1000))
    }
}

/// Starting in the middle gives the same result as a jump there, after playing
/// something else first: nothing is left over.
pub fn check_start_position(kind: &str, params: &str) -> Result<(), String> {
    let x = noise(24000, 3, -12.0);
    let song = one_tool(kind, params, "", false);
    let mut used = build(&song)?;
    pass(&mut used, &[("T", &noise(24000, 9, 0.0))], 0, 12000);
    let jumped = pass(&mut used, &[("T", &x)], 9600, 9600);
    let mut fresh = build(&song)?;
    let started = pass(&mut fresh, &[("T", &x)], 9600, 9600);
    same(&jumped[&(OutputKind::Post, "T".into())], &started[&(OutputKind::Post, "T".into())], 0.0, "start position")
}

/// Silence, full level, DC, tiny values and one bad number give finite output,
/// and silence decays to exact zero.
pub fn check_bad_input(kind: &str, params: &str, tail: usize) -> Result<(), String> {
    let x = stereo(4800 + tail, |i| match i {
        0..=479 => (1.0, -1.0),
        480..=959 => (0.5, 0.5),
        960..=1439 => (1e-40, -1e-40),
        1440 => (f32::NAN, f32::INFINITY),
        1441..=2399 => (0.9, -0.9),
        _ => (0.0, 0.0),
    });
    let run = render(&one_tool(kind, params, "", false), &[("T", &x)], 4800 + tail, Options::default())?;
    let y = run.post("T");
    for c in 0..2 {
        if let Some(i) = y[c].iter().position(|v| !v.is_finite()) {
            return Err(format!("bad input: output {} at sample {i}", y[c][i]));
        }
        if let Some(i) = y[c][tail + 2400..].iter().position(|&v| v != 0.0) {
            return Err(format!("bad input: not silent {i} samples after the tail"));
        }
    }
    Ok(())
}

/// Moving a control across its range in 50 ms adds no step above -60 dBFS
/// beyond what the sound itself does.
pub fn check_sweep(kind: &str, params: &str, control: &str, from: f64, to: f64) -> Result<(), String> {
    let x = sine(48000, 220.0, -6.0);
    let song = one_tool(kind, params, "", false);
    let lane = |a: f64, b: f64| {
        let points = format!("[[0.25,{a}],[0.275,{b}]]");
        song.replacen("\"T\":{", &format!("\"T\":{{\"automation\":{{\"fx\":[{{\"tool\":\"x\",\"param\":\"{control}\",\"points\":{points}}}]}},"), 1)
    };
    let step = |y: &Stereo| y[0].windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0f32, f32::max);
    let moving = render(&lane(from, to), &[("T", &x)], 48000, Options::default())?;
    let low = render(&lane(from, from), &[("T", &x)], 48000, Options::default())?;
    let high = render(&lane(to, to), &[("T", &x)], 48000, Options::default())?;
    let worst = step(moving.post("T"));
    let allowed = step(low.post("T")).max(step(high.post("T"))) + 0.001;
    if worst <= allowed {
        Ok(())
    } else {
        Err(format!("sweep: a step of {worst}, the sound itself needs {allowed}"))
    }
}
