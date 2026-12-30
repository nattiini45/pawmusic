//! String Detail. Pick contact excites a short, moving band of friction and
//! a reflection from the bridge. Fret movement precedes a connected change
//! of pitch. Neither event can sound on its own without the player's signal.
use crate::data::StageData;
use crate::math::{exp2_fast, flush};
use crate::tool::{Auto, Control, Def, Io, Params, Status, Tool, RATE};

const PICK: usize = 0;
const FRET: usize = 1;
const RING: usize = 2;
const HARD: usize = 3;
const VAR: usize = 4;
const CONTROLS: &[Control] = &[
    Control::linear(
        "pick_pct",
        "Pick contact",
        "%",
        0.,
        100.,
        32.,
        1.,
        "Short rasp where the pick leaves the string. Follows the force of each stroke.",
    ),
    Control::linear(
        "fret_pct",
        "Fret movement",
        "%",
        0.,
        100.,
        20.,
        1.,
        "A brief sliding sound before a nearby change of fret on a linked MIDI part.",
    ),
    Control::linear(
        "ring_pct",
        "String reflection",
        "%",
        0.,
        100.,
        28.,
        1.,
        "Blends in a short reflection tuned to the played string.",
    ),
    Control::linear(
        "hardness_pct",
        "Pick hardness",
        "%",
        0.,
        100.,
        45.,
        1.,
        "Moves the contact sound from the round edge to the bright tip.",
    ),
    Control::linear(
        "variation_pct",
        "Stroke variation",
        "%",
        0.,
        100.,
        60.,
        1.,
        "Varies pick angle and contact point from stroke to stroke.",
    ),
];

#[derive(Clone, Copy)]
struct Stroke {
    start: i64,
    strength: f64,
    period: f64,
    shift: f64,
    angle: f64,
}

// A stable texture even after a jump. Both sides share the same contact.
#[inline]
fn grain(frame: i64) -> f64 {
    let mut x = (frame as u32).wrapping_add(0x9e3779b9);
    x = (x ^ (x >> 16)).wrapping_mul(0x7feb352d);
    x = (x ^ (x >> 15)).wrapping_mul(0x846ca68b);
    (x ^ (x >> 16)) as f64 / 2147483648.0 - 1.0
}

#[derive(Default)]
struct Band {
    low: f64,
    band: f64,
}
impl Band {
    // Trapezoidal state-variable filter, output at unity gain at resonance.
    fn tick(&mut self, x: f64, g: f64, width: f64) -> f64 {
        let v = (self.band + g * (x - self.low)) / (1.0 + g * (g + width));
        self.low = flush(self.low + 2.0 * g * v);
        self.band = flush(2.0 * v - self.band);
        width * v
    }
}

const SIZE: usize = 1024;
struct Side {
    line: [f32; SIZE],
    level: f64,
    body: f64,
}
impl Side {
    fn new() -> Self {
        Self {
            line: [0.; SIZE],
            level: 0.,
            body: 0.,
        }
    }
    fn tap(&self, at: usize, delay: f64) -> f64 {
        let n = delay as usize;
        let j = (at + SIZE - n) & (SIZE - 1);
        let x = self.line[j] as f64;
        x + (self.line[(j + SIZE - 1) & (SIZE - 1)] as f64 - x) * (delay - n as f64)
    }
}

#[derive(Default)]
struct Contact {
    pick: Band,
    slide: Band,
    fast: f64,
    slow: f64,
    attack: f64,
    angle: f64,
    period: f64,
    last: Option<i64>,
}

struct Strings {
    strokes: Vec<Stroke>,
    side: [Side; 2],
    contact: Contact,
    quiet: usize,
}

impl Tool for Strings {
    fn reset(&mut self) {
        self.contact = Contact::default();
        for s in &mut self.side {
            s.line.fill(0.);
            s.level = 0.;
            s.body = 0.;
        }
        self.quiet = 0;
    }

    fn settled(&self) -> bool {
        self.quiet >= 12000
    }

    fn load(&mut self, data: &StageData) {
        self.strokes.clear();
        for (i, n) in data.notes.iter().enumerate() {
            let mut shift = 0.;
            if i > 0 {
                let prev = data.notes[i - 1];
                let distance = n.pitch - prev.pitch;
                // Don't put slides on repeated notes, chords, rests or string skips.
                if (0.5..=5.).contains(&distance.abs())
                    && n.start >= prev.end - 480
                    && n.start - prev.end < 3840
                    && n.start - prev.start > 2880
                {
                    shift = distance.signum() * (0.42 + 0.115 * distance.abs());
                }
            }
            self.strokes.push(Stroke {
                start: n.start,
                strength: (n.velocity / 127.).powi(2),
                period: (RATE / 440. * exp2_fast((69. - n.pitch) / 12.)).clamp(8., 950.),
                shift,
                angle: grain(n.start + i as i64) * 0.5 + if i % 2 == 0 { 0.5 } else { -0.5 },
            });
        }
    }

    fn process(&mut self, io: &mut Io) {
        let guided = !self.strokes.is_empty();
        let mut next = self.strokes.partition_point(|s| s.start < io.frame);
        let c = &mut self.contact;
        const DECAY: f64 = 0.9979188352992993; // exp(-1 / (10 ms * 48 kHz))
        for i in 0..io.len() {
            let t = io.frame + i as i64;
            let x = [io.left[i], io.right[i]];
            let peak = x[0].abs().max(x[1].abs()) as f64;
            if peak == 0. {
                self.quiet += 1;
                if self.quiet == 12000 {
                    // The delay line has already been overwritten with zeros.
                    *c = Contact::default();
                    for s in &mut self.side {
                        s.level = 0.;
                        s.body = 0.;
                    }
                }
                if self.quiet >= 12000 {
                    self.quiet = 12000;
                    continue;
                }
            } else {
                self.quiet = 0;
            }

            if guided {
                while self.strokes.get(next).is_some_and(|s| s.start <= t) {
                    next += 1;
                }
                if next != 0 {
                    let s = &self.strokes[next - 1];
                    if c.last != Some(s.start) && t - s.start < 4800 {
                        // Recover the age of a stroke after a seek or silent preroll.
                        c.attack = s.strength
                            * exp2_fast((s.start - t) as f64 * core::f64::consts::LOG2_E / 480.);
                        c.angle = s.angle;
                        c.period = s.period;
                        c.last = Some(s.start);
                    }
                }
            } else {
                // Audio-only fallback. A sustained note must not keep re-triggering.
                c.fast =
                    flush(c.fast + (peak - c.fast) * if peak > c.fast { 0.065 } else { 0.0025 });
                c.slow = flush(c.slow + (c.fast - c.slow) * 0.001);
                if c.fast > 1.85 * c.slow + 0.00005 && c.last.is_none_or(|last| t - last > 2250) {
                    c.last = Some(t);
                    c.angle = grain(t);
                    c.period = RATE / 165.;
                    c.attack = 0.72;
                }
            }
            let angle = c.angle * io.ramp(VAR, i) * 0.01;
            let hard = io.ramp(HARD, i) * 0.01;
            let age = c
                .last
                .map_or(0., |start| ((t - start) as f64 / 64.).min(1.));
            let hit = c.attack * age * (1. + 0.22 * angle);
            c.attack = flush(c.attack * DECAY);
            let mut slide = 0.;
            let mut sweep = 0.;
            if let Some(s) = self.strokes.get(next) {
                let u = (s.start - t) as f64 / 2160.;
                if u <= 1. && s.shift != 0. {
                    slide = 4. * u * (1. - u) * s.shift.abs() * s.strength;
                    sweep = (0.5 - u) * s.shift;
                }
            }
            // Never pre-excite the filters during silence. Otherwise a seek
            // through a rest could change the very first pick after it.
            let noise = if peak > 0. { grain(t) } else { 0. };
            let rasp = c.pick.tick(
                noise,
                0.115 + 0.175 * hard + 0.058 * hit + 0.036 * angle,
                0.58,
            );
            let rub = c
                .slide
                .tick(noise, 0.113 + 0.064 * sweep + 0.024 * hard, 0.135);
            let friction = io.ramp(PICK, i) * 0.01 * hit * rasp * 1.6
                + io.ramp(FRET, i) * 0.01 * slide * rub * 1.65;
            let ring = io.ramp(RING, i) * 0.01;
            let at = (t as usize) & (SIZE - 1);
            // The outgoing wave and an inverted bridge reflection form a pick
            // position notch. Fade the moving tap with the contact envelope.
            let delay = c.period * (0.18 + angle * 0.055);
            let mut y = x;
            for k in 0..2 {
                let s = &mut self.side[k];
                let v = x[k] as f64;
                s.level = flush(
                    s.level + (v.abs() - s.level) * if v.abs() > s.level { 0.038 } else { 0.002 },
                );
                s.body = flush(s.body + 0.26 * (v - s.body));
                s.line[at] = s.body as f32;
                let reflection = if c.period > 0. {
                    let bridge = s.tap(at, delay);
                    let round_trip = s.tap(at, c.period);
                    ring * (0.48 * hit * (s.body - bridge) + 0.32 * hit * (round_trip - s.body))
                } else {
                    0.
                };
                y[k] = (v + s.level * friction + reflection) as f32;
            }
            io.left[i] = y[0];
            io.right[i] = y[1];
        }
    }
}

fn make(_: &Params) -> Box<dyn Tool> {
    Box::new(Strings {
        strokes: Vec::new(),
        side: [Side::new(), Side::new()],
        contact: Contact::default(),
        quiet: 0,
    })
}
pub const DEFS: &[Def] = &[Def {
    kind: "paw:string_detail",
    version: 1,
    label: "String Detail",
    status: Status::Ready,
    controls: CONTROLS,
    groups: &[],
    key: false,
    meters: &[],
    auto: Auto {
        level: true,
        default_on: false,
        lanes: 0,
    },
    make,
}];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::*;

    const KIND: &str = "paw:string_detail";
    const OFF: &str = r#"{"pick_pct":0,"fret_pct":0,"ring_pct":0}"#;

    #[test]
    fn contract() {
        check_bypass(KIND, "{}").unwrap();
        check_neutral(KIND, OFF).unwrap();
        check_delay(KIND, OFF).unwrap();
        check_start_position(KIND, "{}").unwrap();
        check_bad_input(KIND, "{}", 14400).unwrap();
        for ctrl in CONTROLS {
            check_sweep(KIND, "{}", ctrl.name, 0., 100.).unwrap();
        }
    }

    fn listen(x: &Stereo, params: &str, notes: &str, start: usize) -> Stereo {
        let extra = format!(r#""notes":{notes},"auto_level":false"#);
        let s = one_tool(KIND, params, &extra, false);
        render(
            &s,
            &[("T", x)],
            x[0].len() - start,
            Options {
                start,
                ..Default::default()
            },
        )
        .unwrap()
        .post("T")
        .clone()
    }

    #[test]
    fn fret_moves_only_between_connected_different_notes() {
        let x = sine(24000, 196., -10.);
        let fret = r#"{"pick_pct":0,"ring_pct":0,"fret_pct":100}"#;
        for notes in [
            "[[0,0.49,55,90],[0.5,0.5,55,110]]",
            "[[0,0.1,55,90],[0.5,0.5,57,110]]",
            "[[0,0.49,55,90],[0.5,0.5,62,110]]",
        ] {
            assert_eq!(listen(&x, fret, notes, 0), x);
        }
        let y = listen(&x, fret, "[[0,0.49,55,90],[0.5,0.5,57,110]]", 0);
        assert!(max_difference(&x, &y).0 > 0.01);
        assert_eq!(&x[0][..9840], &y[0][..9840]);
        assert_eq!(&x[0][12000..], &y[0][12000..]);
    }

    #[test]
    fn picks_follow_velocity_and_leave_space() {
        let mut x = sine(36000, 220., -12.);
        x[1].fill(0.);
        x[0][..18000].fill(0.);
        let notes = "[[0.75,0.25,57,50],[1,0.25,57,120]]";
        let y = listen(&x, "{}", notes, 0);
        assert_eq!(y, listen(&x, "{}", notes, 0));
        assert!(y[1].iter().all(|v| *v == 0.));
        assert_eq!(&x[0][..18000], &y[0][..18000]);
        let delta = |at: usize| {
            (at..at + 1000)
                .map(|i| (y[0][i] - x[0][i]).abs())
                .fold(0f32, f32::max)
        };
        assert!(delta(18000) > 0.001);
        assert!(delta(24000) > delta(18000) * 2.);
        assert!(delta(33000) < 0.00001);
        let jumped = listen(&x, "{}", notes, 15000);
        assert!(y[0][15000..] == jumped[0]);
    }

    #[test]
    fn audio_mode_and_dry_controls() {
        let x = sine(24000, 196., -12.);
        assert!(max_difference(&x, &listen(&x, "{}", "[]", 0)).0 > 0.001);
        assert_eq!(x, listen(&x, OFF, "[[0,0.5,55,90],[0.5,0.5,57,110]]", 0));
    }
}
