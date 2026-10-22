//! The `--voice` controller: appendix A over stdin and stdout. One thread (the core) owns all state;
//! readers, device callbacks, the sidecar's reader and timers only post `Msg`s to it, so there is no
//! locking outside the queue and the output. The macOS helper's `Voice.swift` and `Speaker.swift` are
//! the reference, with these differences: there is no Apple STT (`listen.start` with `apple` fails with
//! `stt_unavailable`), and an engine the sidecar's `status` reported unavailable is skipped at once.

use crate::input::AudioInput;
use crate::native::{NativeEvent, NativeJob, NativeSynth};
use crate::pcm::{base64_decode, base64_encode, to_i16le, PcmBlock, STT_RATE};
use crate::playq::{AudioSink, PlayQueue};
use crate::proto::{
    engine_chain, parse_command, parse_line, Command, CommandError, Output, SpeakRequest, MAX_LINE_BYTES,
};
use crate::sidecar::{Exit, SidecarClient, SidecarState};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub enum Msg {
    Line(String),
    StdinClosed,
    Sidecar { generation: u64, event: Value },
    SidecarExit { generation: u64 },
    Native { epoch: u64, seq: u64, event: NativeEvent },
    Played(u64),
    Mic { token: u64, level: f32 },
}

enum Timer {
    Ttfa { segment_id: String },
    Transcribe { request_id: String },
}

enum Pending {
    Transcribe { listen_id: String, engine: String, stopped: Instant },
    Design { command_id: String },
    Install { command_id: String },
}

struct Listen {
    token: u64,
    id: String,
    engine: String,
    glossary: Vec<String>,
    collected: Arc<Mutex<Vec<f32>>>,
    stop_requested: bool,
    last_speech: Option<Instant>,
}

struct Job {
    uid: u64,
    id: String,
    request: SpeakRequest,
    next_index: usize,
    outstanding: usize,
    synth_done: bool,
    started: bool,
    finished: bool,
}

struct Run {
    job: u64,
    index: usize,
    chain: Vec<&'static str>,
    attempt: usize,
    attempt_start: Instant,
    committed: bool,
    finished: bool,
    last_reason: Option<String>,
    segment_id: String,
    native_seq: u64,
}

pub struct Devices {
    pub sink: Arc<dyn AudioSink>,
    pub queue: Arc<PlayQueue>,
    pub native: Arc<dyn NativeSynth>,
    pub input: Box<dyn AudioInput>,
    /// `Some` for real hardware: called once, before the first sound or capture.
    pub open_audio: Option<Box<dyn Fn(&Arc<PlayQueue>) -> Result<(), String> + Send>>,
}

pub struct Core {
    rx: Receiver<Msg>,
    tx: Sender<Msg>,
    out: Arc<Output>,
    devices: Devices,
    sidecar: SidecarClient,
    ttfa_budget: Duration,
    audio_started: bool,
    echo_reported: bool,
    listening: Option<Listen>,
    listen_token: u64,
    pending: HashMap<String, Pending>,
    jobs: Vec<Job>,
    current: Option<Run>,
    epoch: u64,
    counter: u64,
    seq: u64,
    uid: u64,
    token_seq: u64,
    token_owner: HashMap<u64, u64>,
    timers: Vec<(Instant, Timer)>,
}

const MAX_CAPTURE_SAMPLES: usize = 16000 * 120;

/// An absolute path on any OS the shell may run on, ending in `.wav`, without `..`.
pub fn usable_clip_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    let absolute = path.starts_with('/')
        || path.starts_with("\\\\")
        || (bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'));
    absolute && path.ends_with(".wav") && !path.split(['/', '\\']).any(|part| part == "..")
}

impl Core {
    pub fn new(
        rx: Receiver<Msg>,
        tx: Sender<Msg>,
        out: Arc<Output>,
        devices: Devices,
        sidecar: SidecarClient,
        ttfa_budget_ms: u64,
    ) -> Core {
        Core {
            rx,
            tx,
            out,
            devices,
            sidecar,
            ttfa_budget: Duration::from_millis(ttfa_budget_ms),
            audio_started: false,
            echo_reported: false,
            listening: None,
            listen_token: 0,
            pending: HashMap::new(),
            jobs: Vec::new(),
            current: None,
            epoch: 0,
            counter: 0,
            seq: 0,
            uid: 0,
            token_seq: 0,
            token_owner: HashMap::new(),
            timers: Vec::new(),
        }
    }

    pub fn run(mut self) {
        self.sidecar.start();
        loop {
            let now = Instant::now();
            let due: Vec<usize> = (0..self.timers.len()).filter(|i| self.timers[*i].0 <= now).collect();
            for index in due.into_iter().rev() {
                let (_, timer) = self.timers.remove(index);
                self.timer(timer);
            }
            let wait =
                self.timers.iter().map(|(at, _)| *at).min().map(|at| at.saturating_duration_since(Instant::now()));
            let message = match wait {
                Some(wait) => match self.rx.recv_timeout(wait) {
                    Ok(message) => message,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => break,
                },
                None => match self.rx.recv() {
                    Ok(message) => message,
                    Err(_) => break,
                },
            };
            if let Msg::StdinClosed = message {
                break;
            }
            self.handle(message);
        }
        // stdin closed: the shell is gone. Stop everything, including the sidecar.
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.stop_speaking();
        self.devices.input.stop();
        self.sidecar.shutdown();
    }

    fn after(&mut self, wait: Duration, timer: Timer) {
        self.timers.push((Instant::now() + wait, timer));
    }

    fn handle(&mut self, message: Msg) {
        match message {
            Msg::Line(line) => self.handle_line(&line),
            Msg::StdinClosed => {}
            Msg::Sidecar { generation, event } => {
                if self.sidecar.observe(generation, &event) {
                    self.sidecar_event(&event);
                }
            }
            Msg::SidecarExit { generation } => match self.sidecar.exited(generation) {
                Exit::Ignored => {}
                Exit::Restarted => self.sidecar_crashed(),
                Exit::Failed => {
                    self.sidecar_crashed();
                    self.out.error(None, "sidecar_failed", "the speech sidecar failed twice and will not be restarted");
                }
            },
            Msg::Native { epoch, seq, event } => self.native_event(epoch, seq, event),
            Msg::Played(token) => {
                if let Some(uid) = self.token_owner.remove(&token) {
                    if let Some(job) = self.jobs.iter_mut().find(|j| j.uid == uid) {
                        job.outstanding = job.outstanding.saturating_sub(1);
                    }
                    self.maybe_finish(uid);
                }
            }
            Msg::Mic { token, level } => {
                if let Some(state) = self.listening.as_mut().filter(|s| s.token == token) {
                    let quiet = state.last_speech.is_none_or(|at| at.elapsed() > Duration::from_secs(1));
                    if level > 0.02 && quiet {
                        state.last_speech = Some(Instant::now());
                        let id = state.id.clone();
                        self.out.event("speech.detected", Some(&id), json!({}));
                    }
                }
            }
        }
    }

    fn timer(&mut self, timer: Timer) {
        match timer {
            Timer::Ttfa { segment_id } => {
                let live =
                    self.current.as_ref().is_some_and(|r| r.segment_id == segment_id && !r.committed && !r.finished);
                if live {
                    self.sidecar.send(&json!({"cmd": "cancel", "segment_id": segment_id}));
                    self.fallback("ttfa_exceeded".into());
                }
            }
            Timer::Transcribe { request_id } => {
                if let Some(Pending::Transcribe { listen_id, .. }) = self.pending.remove(&request_id) {
                    self.out.error(Some(&listen_id), "stt_timeout", "the sidecar did not answer in time");
                }
            }
        }
    }

    // MARK: commands

    fn handle_line(&mut self, line: &str) {
        if line.len() > MAX_LINE_BYTES {
            self.out.error(None, "too_large", "a command line was too large");
            return;
        }
        let Some(object) = parse_line(line) else {
            self.out.error(None, "bad_json", "a command line was not a JSON object");
            return;
        };
        let Some(id) = object.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_string) else {
            self.out.error(None, "bad_request", "every command needs a string id");
            return;
        };
        let result = parse_command(&object).and_then(|command| self.dispatch(&id, command));
        if let Err(error) = result {
            self.out.fail(Some(&id), error.code, error.message);
        }
    }

    fn dispatch(&mut self, id: &str, command: Command) -> Result<(), CommandError> {
        match command {
            Command::Status => self.status(id),
            Command::ListenStart { engine, locale: _, glossary } => self.listen_start(id, engine, glossary)?,
            Command::ListenStop => self.listen_stop(id)?,
            Command::Speak(request) => {
                self.ensure_audio()?;
                self.devices.sink.set_volume(request.volume);
                self.speak(id, request);
                self.out.reply(id, json!({}));
            }
            Command::Stop => {
                self.stop_speaking();
                self.out.reply(id, json!({}));
            }
            Command::VoicesNative => {
                let voices = self.devices.native.voices();
                self.out.reply(id, json!({"voices": voices}));
            }
            Command::PersonaPrepare { persona_id, prompt } => self.prepare(id, &persona_id, &prompt)?,
            Command::ModelsInstall { names } => self.models_install(id, names)?,
        }
        Ok(())
    }

    fn ensure_audio(&mut self) -> Result<(), CommandError> {
        if self.audio_started {
            return Ok(());
        }
        if let Some(open) = &self.devices.open_audio {
            open(&self.devices.queue)
                .map_err(|_| CommandError { code: "audio_unavailable", message: "the audio engine could not start" })?;
        }
        self.audio_started = true;
        Ok(())
    }

    fn status(&mut self, id: &str) {
        let engines: Vec<&str> = if matches!(self.sidecar.state, SidecarState::Starting | SidecarState::Ready) {
            vec!["parakeet"]
        } else {
            vec![]
        };
        if self.sidecar.state == SidecarState::Ready {
            let request = self.sidecar.next_id("st");
            self.sidecar.send(&json!({"cmd": "status", "id": request}));
        }
        let models = json!(self.sidecar.models);
        self.out.reply(id, json!({"stt_engines": engines, "sidecar": self.sidecar.state.name(), "models": models}));
    }

    // MARK: listening

    fn listen_start(&mut self, id: &str, engine: String, glossary: Vec<String>) -> Result<(), CommandError> {
        // Barge-in: a new listen flushes whatever is being said first.
        self.stop_speaking();
        self.end_listening();
        self.listen_token += 1;
        if engine == "apple" {
            return Err(CommandError {
                code: "stt_unavailable",
                message: "the apple engine is only available on macOS",
            });
        }
        self.ensure_audio()?;
        let token = self.listen_token;
        let collected = Arc::new(Mutex::new(Vec::<f32>::new()));
        let (sink, tx) = (collected.clone(), self.tx.clone());
        let note = self.devices.input.start(Box::new(move |samples, level| {
            if let Ok(mut all) = sink.lock() {
                if all.len() < MAX_CAPTURE_SAMPLES {
                    all.extend_from_slice(samples);
                }
            }
            let _ = tx.send(Msg::Mic { token, level });
        }))?;
        if let Some(code) = note.filter(|_| !self.echo_reported) {
            self.echo_reported = true;
            self.out.error(
                None,
                code,
                "echo cancellation is off; hold the key to talk and use headphones for barge-in",
            );
        }
        self.listening = Some(Listen {
            token,
            id: id.to_string(),
            engine: engine.clone(),
            glossary,
            collected,
            stop_requested: false,
            last_speech: None,
        });
        self.out.reply(id, json!({"engine": engine}));
        Ok(())
    }

    fn listen_stop(&mut self, id: &str) -> Result<(), CommandError> {
        match self.listening.as_mut() {
            Some(state) if !state.stop_requested => state.stop_requested = true,
            _ => return Err(CommandError { code: "not_listening", message: "no listen session is active" }),
        }
        self.out.reply(id, json!({}));
        self.finish_listening();
        Ok(())
    }

    fn finish_listening(&mut self) {
        self.devices.input.stop();
        let Some(state) = self.listening.take() else { return };
        if self.sidecar.state != SidecarState::Ready {
            self.out.error(Some(&state.id), "sidecar_unavailable", "the speech sidecar is not ready");
            return;
        }
        let samples = state.collected.lock().map(|s| s.clone()).unwrap_or_default();
        let request_id = self.sidecar.next_id("t");
        self.pending.insert(
            request_id.clone(),
            Pending::Transcribe { listen_id: state.id.clone(), engine: state.engine.clone(), stopped: Instant::now() },
        );
        self.sidecar.send(&json!({
            "cmd": "transcribe", "id": request_id, "rate": STT_RATE as u32, "glossary": state.glossary,
            "pcm": base64_encode(&to_i16le(&samples)),
        }));
        self.after(Duration::from_secs(30), Timer::Transcribe { request_id });
    }

    fn end_listening(&mut self) {
        if self.listening.take().is_some() {
            self.devices.input.stop();
        }
    }

    // MARK: speaking

    fn speak(&mut self, id: &str, request: SpeakRequest) {
        self.uid += 1;
        self.jobs.push(Job {
            uid: self.uid,
            id: id.to_string(),
            request,
            next_index: 0,
            outstanding: 0,
            synth_done: false,
            started: false,
            finished: false,
        });
        if self.current.is_none() {
            self.start_next();
        }
    }

    /// Flushes playback and cancels pending synthesis. Interrupted jobs report `speak.done`.
    fn stop_speaking(&mut self) {
        self.epoch += 1;
        self.devices.native.cancel_all();
        if let Some(run) = self.current.take() {
            if run.segment_id.starts_with("seg") {
                self.sidecar.send(&json!({"cmd": "cancel", "segment_id": run.segment_id}));
            }
        }
        self.devices.sink.flush();
        self.token_owner.clear();
        for job in std::mem::take(&mut self.jobs) {
            if !job.finished {
                self.out.event("speak.done", Some(&job.id), json!({"interrupted": true}));
            }
        }
    }

    fn job(&self, uid: u64) -> Option<&Job> {
        self.jobs.iter().find(|j| j.uid == uid)
    }

    fn start_next(&mut self) {
        if self.current.is_some() {
            return;
        }
        let Some(position) = self.jobs.iter().position(|j| j.next_index < j.request.segments.len()) else { return };
        let job = &mut self.jobs[position];
        let index = job.next_index;
        let neutral = job.request.segments[index].neutral;
        let chain = engine_chain(neutral, &job.request.persona.strategy);
        job.next_index += 1;
        let (uid, id, first) = (job.uid, job.id.clone(), !job.started);
        job.started = true;
        self.current = Some(Run {
            job: uid,
            index,
            chain,
            attempt: 0,
            attempt_start: Instant::now(),
            committed: false,
            finished: false,
            last_reason: None,
            segment_id: String::new(),
            native_seq: 0,
        });
        if first {
            self.out.event("speak.started", Some(&id), json!({}));
        }
        self.attempt();
    }

    fn attempt(&mut self) {
        let Some(run) = self.current.as_mut() else { return };
        run.attempt_start = Instant::now();
        let engine = run.chain[run.attempt];
        let (uid, index) = (run.job, run.index);
        let Some(job) = self.job(uid) else { return };
        let segment_text = job.request.segments[index].text.clone();
        let persona = job.request.persona.clone();
        let native_voice = job.request.native_voice.clone();
        let neutral = job.request.segments[index].neutral;
        if engine == "native" {
            self.start_native(segment_text, native_voice, if neutral { 1.0 } else { persona.speed });
            return;
        }
        let reason = match self.sidecar.state {
            SidecarState::Absent => Some("sidecar_absent"),
            SidecarState::Failed => Some("sidecar_failed"),
            SidecarState::Starting => Some("sidecar_not_ready"),
            SidecarState::Ready if engine == "designed" && persona.ref_voice.as_deref().unwrap_or("").is_empty() => {
                Some("ref_voice_missing")
            }
            // The sidecar already said this engine cannot run (no Qwen on this platform, model not installed).
            SidecarState::Ready if !self.sidecar.engine_usable(engine) => Some("model_missing"),
            SidecarState::Ready => None,
        };
        if let Some(reason) = reason {
            self.fallback(reason.into());
            return;
        }
        self.counter += 1;
        let segment_id = format!("seg{}", self.counter);
        if let Some(run) = self.current.as_mut() {
            run.segment_id = segment_id.clone();
        }
        let mut command = json!({
            "cmd": "synth", "segment_id": segment_id, "text": segment_text, "strategy": engine, "speed": persona.speed,
        });
        if let Some(ref_voice) = persona.ref_voice {
            command["ref_voice"] = json!(ref_voice);
        }
        if let Some(instruct) = persona.instruct {
            command["instruct"] = json!(instruct);
        }
        if let Some(voice) = persona.kokoro_voice {
            command["kokoro_voice"] = json!(voice);
        }
        self.sidecar.send(&command);
        let budget = self.ttfa_budget;
        self.after(budget, Timer::Ttfa { segment_id });
    }

    fn fallback(&mut self, reason: String) {
        let Some(run) = self.current.as_mut() else { return };
        run.segment_id.clear();
        run.last_reason = Some(reason);
        run.attempt = (run.attempt + 1).min(run.chain.len() - 1); // native is always last; it cannot fall back
        self.attempt();
    }

    fn start_native(&mut self, text: String, voice: String, speed: f64) {
        self.counter += 1;
        self.seq += 1;
        let (seq, epoch) = (self.seq, self.epoch);
        if let Some(run) = self.current.as_mut() {
            run.segment_id = format!("nat{}", self.counter);
            run.native_seq = seq;
        }
        let tx = self.tx.clone();
        self.devices.native.speak(NativeJob {
            text,
            voice,
            speed,
            report: Arc::new(move |event| {
                let _ = tx.send(Msg::Native { epoch, seq, event });
            }),
        });
    }

    fn native_event(&mut self, epoch: u64, seq: u64, event: NativeEvent) {
        let live = epoch == self.epoch && self.current.as_ref().is_some_and(|r| r.native_seq == seq && !r.finished);
        if !live {
            return;
        }
        match event {
            NativeEvent::Started => self.commit("native"),
            NativeEvent::Block(block) => {
                self.commit("native");
                self.queue_block(block, "native");
            }
            NativeEvent::Done => {
                self.commit("native");
                self.finish_synth();
            }
            NativeEvent::Failed(code) => {
                let id = self.current.as_ref().and_then(|r| self.job(r.job)).map(|j| j.id.clone());
                self.out.error(id.as_deref(), code, "the system voice could not speak");
                self.finish_synth();
            }
        }
    }

    fn commit(&mut self, engine: &str) {
        let Some(job_uid) = self.current.as_ref().filter(|r| !r.committed).map(|r| r.job) else { return };
        let id = self.job(job_uid).map(|j| j.id.clone());
        let Some(run) = self.current.as_mut() else { return };
        run.committed = true;
        let mut fields =
            json!({"index": run.index, "engine": engine, "ttfa_ms": run.attempt_start.elapsed().as_millis() as u64});
        if let Some(reason) = &run.last_reason {
            fields["fallback_reason"] = json!(reason);
        }
        self.out.event("speak.segment", id.as_deref(), fields);
    }

    fn queue_block(&mut self, block: PcmBlock, engine: &str) {
        let Some(run) = self.current.as_ref() else { return };
        let (uid, tag) = (run.job, format!("{}:{engine}", run.index));
        let Some(job) = self.jobs.iter_mut().find(|j| j.uid == uid) else { return };
        job.outstanding += 1;
        self.token_seq += 1;
        self.token_owner.insert(self.token_seq, uid);
        self.devices.sink.enqueue(block, tag, self.token_seq);
    }

    fn finish_synth(&mut self) {
        let Some(run) = self.current.as_mut() else { return };
        if run.finished {
            return;
        }
        run.finished = true;
        let (uid, index) = (run.job, run.index);
        self.current = None;
        if let Some(job) = self.jobs.iter_mut().find(|j| j.uid == uid) {
            if index + 1 >= job.request.segments.len() {
                job.synth_done = true;
            }
        }
        self.maybe_finish(uid);
        self.start_next();
    }

    fn maybe_finish(&mut self, uid: u64) {
        let Some(job) = self.job(uid) else { return };
        if !job.synth_done || job.outstanding != 0 || job.finished {
            return;
        }
        let id = job.id.clone();
        self.out.event("speak.done", Some(&id), json!({}));
        self.jobs.retain(|j| j.uid != uid);
        if self.current.is_none() {
            self.start_next();
        }
    }

    // MARK: sidecar

    fn sidecar_crashed(&mut self) {
        let sidecar_run = self.current.as_ref().is_some_and(|r| r.segment_id.starts_with("seg") && !r.finished);
        if sidecar_run {
            if self.current.as_ref().is_some_and(|r| r.committed) {
                // No mid-segment switch: the rest of this segment is simply lost.
                let id = self.current.as_ref().and_then(|r| self.job(r.job)).map(|j| j.id.clone());
                self.out.error(id.as_deref(), "sidecar_crashed", "the sidecar stopped during a segment");
                self.finish_synth();
            } else {
                self.fallback("sidecar_crashed".into());
            }
        }
        for (_, entry) in std::mem::take(&mut self.pending) {
            match entry {
                Pending::Transcribe { listen_id, .. } => {
                    self.out.error(Some(&listen_id), "sidecar_crashed", "the sidecar stopped")
                }
                Pending::Design { command_id } | Pending::Install { command_id } => {
                    self.out.error(Some(&command_id), "sidecar_crashed", "the sidecar stopped")
                }
            }
        }
    }

    fn sidecar_event(&mut self, event: &Value) {
        let name = event.get("event").and_then(Value::as_str).unwrap_or("");
        if let Some(segment_id) = event.get("segment_id").and_then(Value::as_str) {
            self.sidecar_segment(name, segment_id, event);
            return;
        }
        let Some(request_id) = event.get("id").and_then(Value::as_str) else { return };
        let code = event.get("code").and_then(Value::as_str).unwrap_or("engine_failed").to_string();
        let message = event.get("message").and_then(Value::as_str).unwrap_or("").to_string();
        match (name, self.pending.get(request_id)) {
            ("transcript", Some(Pending::Transcribe { .. })) => {
                if let Some(Pending::Transcribe { listen_id, engine, stopped }) = self.pending.remove(request_id) {
                    let text = event.get("text").and_then(Value::as_str).unwrap_or("");
                    let ms = stopped.elapsed().as_millis() as u64;
                    self.out.event("listen.final", Some(&listen_id), json!({"text": text, "engine": engine, "ms": ms}));
                }
            }
            ("error", Some(Pending::Transcribe { .. })) => {
                if let Some(Pending::Transcribe { listen_id, .. }) = self.pending.remove(request_id) {
                    self.out.error(Some(&listen_id), &code, "the sidecar could not transcribe");
                }
            }
            ("designed", Some(Pending::Design { .. })) => {
                if let Some(Pending::Design { command_id }) = self.pending.remove(request_id) {
                    let path = event.get("path").and_then(Value::as_str).unwrap_or("");
                    if usable_clip_path(path) {
                        self.out.event("prepare.done", Some(&command_id), json!({"ref_voice": path}));
                    } else {
                        self.out.error(
                            Some(&command_id),
                            "bad_ref_voice",
                            "the sidecar returned an unusable clip path",
                        );
                    }
                }
            }
            ("error", Some(Pending::Design { .. })) => {
                if let Some(Pending::Design { command_id }) = self.pending.remove(request_id) {
                    let text = if message.is_empty() { "design failed" } else { &message };
                    self.out.error(Some(&command_id), &code, text);
                }
            }
            ("install.progress", Some(Pending::Install { command_id })) => {
                let fraction = event.get("fraction").and_then(Value::as_f64).unwrap_or(0.0);
                let name = event.get("name").and_then(Value::as_str).unwrap_or("");
                let command_id = command_id.clone();
                self.out.event("models.progress", Some(&command_id), json!({"name": name, "fraction": fraction}));
            }
            ("install.done", Some(Pending::Install { .. })) => {
                if let Some(Pending::Install { command_id }) = self.pending.remove(request_id) {
                    self.out.event("models.done", Some(&command_id), json!({"models": self.sidecar.models}));
                }
            }
            ("error", Some(Pending::Install { .. })) => {
                if let Some(Pending::Install { command_id }) = self.pending.remove(request_id) {
                    let text = if message.is_empty() { "install failed" } else { &message };
                    self.out.error(Some(&command_id), &code, text);
                }
            }
            _ => {}
        }
    }

    fn sidecar_segment(&mut self, name: &str, segment_id: &str, event: &Value) {
        let live = self.current.as_ref().is_some_and(|r| r.segment_id == segment_id && !r.finished);
        if !live {
            return;
        }
        match name {
            "pcm" => {
                let rate = event.get("rate").and_then(Value::as_f64);
                let bytes = event.get("data").and_then(Value::as_str).and_then(base64_decode);
                let (Some(rate), Some(bytes)) = (rate, bytes) else { return };
                let engine = self.current.as_ref().map(|r| r.chain[r.attempt]).unwrap_or("kokoro");
                self.commit(engine);
                if !bytes.is_empty() {
                    self.queue_block(PcmBlock::from_i16le(&bytes, rate), engine);
                }
                if event.get("final").and_then(Value::as_bool) == Some(true) {
                    self.finish_synth();
                }
            }
            "error" => {
                let code = event.get("code").and_then(Value::as_str).unwrap_or("engine_failed").to_string();
                if self.current.as_ref().is_some_and(|r| r.committed) {
                    let id = self.current.as_ref().and_then(|r| self.job(r.job)).map(|j| j.id.clone());
                    self.out.error(id.as_deref(), &code, "the engine failed during a segment");
                    self.finish_synth();
                } else {
                    self.fallback(code);
                }
            }
            _ => {}
        }
    }

    // MARK: persona.prepare and models.install

    fn prepare(&mut self, id: &str, persona_id: &str, prompt: &str) -> Result<(), CommandError> {
        if self.sidecar.state != SidecarState::Ready {
            let code =
                if self.sidecar.state == SidecarState::Absent { "sidecar_absent" } else { "sidecar_unavailable" };
            return Err(CommandError { code, message: "the speech sidecar is not ready" });
        }
        let request_id = self.sidecar.next_id("d");
        self.pending.insert(request_id.clone(), Pending::Design { command_id: id.to_string() });
        self.sidecar.send(&json!({"cmd": "design", "id": request_id, "persona_id": persona_id, "prompt": prompt}));
        self.out.reply(id, json!({}));
        self.out.event("prepare.progress", Some(id), json!({"stage": "designing"}));
        Ok(())
    }

    fn models_install(&mut self, id: &str, names: Vec<String>) -> Result<(), CommandError> {
        // `apple-stt` is macOS's own speech assets; there is nothing to install here.
        let (local, remote): (Vec<String>, Vec<String>) =
            names.into_iter().partition(|n| n == "apple-stt" || n.starts_with("apple-stt:"));
        if !remote.is_empty() && self.sidecar.state != SidecarState::Ready {
            let code =
                if self.sidecar.state == SidecarState::Absent { "sidecar_absent" } else { "sidecar_unavailable" };
            return Err(CommandError { code, message: "the speech sidecar is not ready" });
        }
        self.out.reply(id, json!({}));
        for _ in &local {
            self.out.event("models.progress", Some(id), json!({"name": "apple-stt", "fraction": 1.0}));
        }
        if remote.is_empty() {
            self.out.event("models.done", Some(id), json!({"models": self.sidecar.models}));
            return Ok(());
        }
        let request_id = self.sidecar.next_id("i");
        self.pending.insert(request_id.clone(), Pending::Install { command_id: id.to_string() });
        self.sidecar.send(&json!({"cmd": "install", "id": request_id, "names": remote}));
        Ok(())
    }
}
