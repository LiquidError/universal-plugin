// Core JSEngine struct and V8 context / compile / render lifecycle.

use std::os::raw::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use crate::callbacks::*;
use crate::types::*;
use crate::watchdog::*;

#[cfg(windows)]
extern "system" {
    fn GetCurrentThread() -> *mut c_void;
    fn SetThreadPriority(hThread: *mut c_void, nPriority: i32) -> i32;
}

#[cfg(windows)]
const THREAD_PRIORITY_TIME_CRITICAL: i32 = 15;

enum WorkerCmd {
    Process { engine: usize, frames: u32 },
    Teardown { engine: usize },
    Shutdown { engine: usize },
}

struct WorkerSlot {
    cmd: Option<WorkerCmd>,
    done: bool,
    result: bool,
}

/// Dedicated pinned OS thread that owns a `JSEngine`'s `v8::Isolate` for its entire lifetime.
/// DAWs like Ableton Live invoke VST3 `process()` from a multi-threaded audio worker pool;
/// keeping V8 pinned to one OS thread ensures V8's `StackGuard` stack limit always matches
/// the running thread's stack and avoids cross-thread isolate UB without `v8::Locker`.
pub struct V8Worker {
    shared: Arc<(Mutex<WorkerSlot>, Condvar, Condvar)>,
    call_lock: Mutex<()>,
    thread: Option<JoinHandle<()>>,
}

impl V8Worker {
    pub fn spawn() -> Self {
        let shared = Arc::new((
            Mutex::new(WorkerSlot {
                cmd: None,
                done: true,
                result: false,
            }),
            Condvar::new(),
            Condvar::new(),
        ));
        let bg = shared.clone();
        let thread = thread::Builder::new()
            .name("up-v8-audio".into())
            .stack_size(4 * 1024 * 1024)
            .spawn(move || {
                #[cfg(windows)]
                unsafe {
                    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
                }
                let (ref mu, ref req_cv, ref done_cv) = *bg;
                loop {
                    let cmd = {
                        let mut slot = mu.lock().unwrap();
                        while slot.cmd.is_none() {
                            slot = req_cv.wait(slot).unwrap();
                        }
                        slot.cmd.take().unwrap()
                    };
                    match cmd {
                        WorkerCmd::Process { engine, frames } => {
                            let res = unsafe {
                                (&mut *(engine as *mut JSEngine)).process_block_on_worker(frames)
                            };
                            let mut slot = mu.lock().unwrap();
                            slot.result = res;
                            slot.done = true;
                            done_cv.notify_one();
                        }
                        WorkerCmd::Teardown { engine } => {
                            unsafe {
                                (&mut *(engine as *mut JSEngine)).teardown_context_on_worker();
                            }
                            let mut slot = mu.lock().unwrap();
                            slot.result = true;
                            slot.done = true;
                            done_cv.notify_one();
                        }
                        WorkerCmd::Shutdown { engine } => {
                            unsafe {
                                (&mut *(engine as *mut JSEngine)).teardown_context_on_worker();
                            }
                            let mut slot = mu.lock().unwrap();
                            slot.result = true;
                            slot.done = true;
                            done_cv.notify_one();
                            break;
                        }
                    }
                }
            })
            .expect("failed to spawn up-v8-audio worker thread");

        Self {
            shared,
            call_lock: Mutex::new(()),
            thread: Some(thread),
        }
    }

    fn dispatch(&self, cmd: WorkerCmd) -> bool {
        let _call = self.call_lock.lock().unwrap();
        let (ref mu, ref req_cv, ref done_cv) = *self.shared;
        let mut slot = mu.lock().unwrap();
        slot.done = false;
        slot.cmd = Some(cmd);
        req_cv.notify_one();
        while !slot.done {
            slot = done_cv.wait(slot).unwrap();
        }
        slot.result
    }

    pub fn process(&self, engine: usize, frames: u32) -> bool {
        self.dispatch(WorkerCmd::Process { engine, frames })
    }

    pub fn teardown(&self, engine: usize) {
        let _ = self.dispatch(WorkerCmd::Teardown { engine });
    }

    pub fn shutdown(&mut self, engine: usize) {
        if self.thread.is_some() {
            let _ = self.dispatch(WorkerCmd::Shutdown { engine });
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }
}

pub struct PendingSource {
    pub source: String,
    pub decls: Option<[JSEParamDecl; JSE_MAX_PARAMS]>,
}

pub struct PendingLibrary {
    pub source: String,
    pub name: String,
}

pub struct MediaDelivery {
    pub name: String,
    pub error: String,
    pub channels: u32,
    pub frames: u32,
    pub sample_rate: f64,
    pub data: Vec<Vec<f32>>,
}

pub struct StatusState {
    pub dirty: bool,
    pub is_error: bool,
    pub status_text: String,
    pub library_text: String,
    pub log_text: String,
    pub decls_dirty: bool,
    pub decls_values_changed: bool,
    pub published_decls: [JSEParamDecl; JSE_MAX_PARAMS],
    pub media_requests: Vec<String>,
}

impl Default for StatusState {
    fn default() -> Self {
        Self {
            dirty: true,
            is_error: false,
            status_text: "Waiting for first render\u{2026}".to_string(),
            library_text: String::new(),
            log_text: String::new(),
            decls_dirty: false,
            decls_values_changed: false,
            published_decls: [JSEParamDecl::default(); JSE_MAX_PARAMS],
            media_requests: Vec::new(),
        }
    }
}

#[derive(Default)]
pub struct V8Runtime {
    pub isolate: Option<v8::OwnedIsolate>, // owned & kept entered exclusively on `worker` thread
    pub context: Option<v8::Global<v8::Context>>,
    pub rt: Option<v8::Global<v8::Object>>,
    pub fn_host_reset: Option<v8::Global<v8::Function>>,
    pub fn_init: Option<v8::Global<v8::Function>>,
    pub fn_process: Option<v8::Global<v8::Function>>,
    pub fn_reset: Option<v8::Global<v8::Function>>,
    pub fn_deliver_media: Option<v8::Global<v8::Function>>,
    pub fn_set_media_files: Option<v8::Global<v8::Function>>,
    pub js_inputs: Option<v8::Global<v8::Array>>,
    pub js_outputs: Option<v8::Global<v8::Array>>,
    pub js_midi: Option<v8::Global<v8::Uint8Array>>,
    pub in_stores: Vec<v8::SharedRef<v8::BackingStore>>,
    pub out_stores: Vec<v8::SharedRef<v8::BackingStore>>,
    pub midi_store: Option<v8::SharedRef<v8::BackingStore>>,
    pub params_store: Option<v8::SharedRef<v8::BackingStore>>,
    pub transport_store: Option<v8::SharedRef<v8::BackingStore>>,
}

pub struct JSEngine {
    pub worker: V8Worker,
    pub watchdog: Arc<WatchdogShared>,
    pub watchdog_thread: Option<JoinHandle<()>>,

    pub v8rt: V8Runtime,
    pub ctx_usable: bool,
    pub process_valid: bool,
    pub needs_rebuild: bool,
    pub allocated: bool,
    pub ctx_compiles: u32,

    pub load_recent: AtomicU32,
    pub load_peak: AtomicU32,

    pub current_source: Option<String>,
    pub runtime_source: Option<String>,
    pub library_source: Option<String>,
    pub library_name: Option<String>,
    pub media_files_json: Option<String>,

    pub sample_rate: f64,
    pub max_frames: u32,
    pub in_chans: u32,
    pub out_chans: u32,
    pub in_buf: [Vec<f32>; JSE_MAX_CHANNELS],
    pub out_buf: [Vec<f32>; JSE_MAX_CHANNELS],
    pub midi_buf: Vec<u8>,
    pub midi_count: u32,

    pub staging_decls: [JSEParamDecl; JSE_MAX_PARAMS],
    pub decls_open: bool,
    pub staging_values_changed: bool,
    pub prev_names: [String; JSE_MAX_PARAMS],
    pub prev_values: [f32; JSE_MAX_PARAMS],

    // Cross-thread state (render thread uses try_lock to stay non-blocking)
    pub pending_source: Mutex<Option<PendingSource>>,
    pub pending_library: Mutex<Option<PendingLibrary>>,
    pub media_deliveries: Mutex<Vec<MediaDelivery>>,
    pub pending_media_files: Mutex<Option<String>>,
    pub media_writes: AtomicPtr<JSEMediaWrite>,
    pub pending_media_writes_count: AtomicUsize,

    pub pending_reset: AtomicBool,
    pub pending_host_reset: AtomicBool,

    // MPSC MIDI queue (multiple producers UI/ControlServer guarded by midi_producer_lock;
    // single render-thread consumer reads lock-free via acquire/release)
    pub midi_producer_lock: Mutex<()>,
    pub midi_queue: [[u8; 4]; JSE_MIDI_QUEUE],
    pub midi_queue_head: AtomicU32,
    pub midi_queue_tail: AtomicU32,

    pub param_values: [AtomicU32; JSE_MAX_PARAMS],
    pub transport: [f64; JSE_TRANSPORT_FIELDS],
    pub probe_store: Mutex<Option<v8::SharedRef<v8::BackingStore>>>,
    pub status: Mutex<StatusState>,
}

unsafe impl Send for JSEngine {}
unsafe impl Sync for JSEngine {}

fn set_global_number(
    scope: &mut v8::HandleScope,
    global: v8::Local<v8::Object>,
    name: &str,
    val: f64,
) {
    let k = v8::String::new(scope, name).unwrap();
    let v = v8::Number::new(scope, val);
    global.set(scope, k.into(), v.into());
}

fn set_global_fn(
    scope: &mut v8::HandleScope,
    global: v8::Local<v8::Object>,
    name: &str,
    engine_ptr: *mut c_void,
    cb: impl v8::MapFnTo<v8::FunctionCallback>,
) {
    let ext = v8::External::new(scope, engine_ptr);
    let f = v8::Function::builder(cb)
        .data(ext.into())
        .build(scope)
        .unwrap();
    let k = v8::String::new(scope, name).unwrap();
    global.set(scope, k.into(), f.into());
}

fn get_fn_prop<'s>(
    scope: &mut v8::HandleScope<'s>,
    obj: v8::Local<v8::Object>,
    name: &str,
) -> Option<v8::Local<'s, v8::Function>> {
    let k = v8::String::new(scope, name)?;
    let v = obj.get(scope, k.into())?;
    v8::Local::<v8::Function>::try_from(v).ok()
}

impl JSEngine {
    pub fn status_setc(&self, library: bool, is_error: bool, text: String) {
        if let Ok(mut st) = self.status.lock() {
            if library {
                st.library_text = text;
            } else {
                st.status_text = text;
                st.is_error = is_error;
            }
            st.dirty = true;
        }
    }

    pub fn status_set(&self, is_error: bool, text: String) {
        self.status_setc(false, is_error, text);
    }

    pub fn library_status_clear(&self) {
        if let Ok(mut st) = self.status.lock() {
            if !st.library_text.is_empty() {
                st.library_text.clear();
                st.dirty = true;
            }
        }
    }

    pub fn log_append(&self, line: &str) {
        if let Ok(mut st) = self.status.lock() {
            if st.log_text.len() + line.len() + 2 < JSE_LOG_CAP {
                st.log_text.push_str(line);
                st.log_text.push('\n');
                st.dirty = true;
            }
        }
    }

    pub fn apply_param_rule(&mut self, i: usize, d: &JSEParamDecl) -> bool {
        let cur = load_f32(&self.param_values[i]);
        let d_name = cstr_buf_to_str(&d.name);
        let mut want = d.def;
        for j in 0..JSE_MAX_PARAMS {
            if !self.prev_names[j].is_empty() && self.prev_names[j] == d_name {
                let v = self.prev_values[j];
                want = v.clamp(d.min, d.max);
                break;
            }
        }
        if let Some(ref bs) = self.v8rt.params_store {
            if let Some(data_ptr) = bs.data() {
                unsafe {
                    *(data_ptr.as_ptr() as *mut f32).add(i) = want;
                }
            }
        }
        if want == cur {
            return false;
        }
        store_f32(&self.param_values[i], want);
        true
    }

    pub fn commit_param_decls(&mut self) {
        for i in 0..JSE_MAX_PARAMS {
            let d = &self.staging_decls[i];
            self.prev_names[i] = if d.used {
                cstr_buf_to_str(&d.name).to_string()
            } else {
                String::new()
            };
            if !d.used && load_f32(&self.param_values[i]) != 0.0 {
                store_f32(&self.param_values[i], 0.0);
                if let Some(ref bs) = self.v8rt.params_store {
                    if let Some(data_ptr) = bs.data() {
                        unsafe {
                            *(data_ptr.as_ptr() as *mut f32).add(i) = 0.0;
                        }
                    }
                }
                self.staging_values_changed = true;
            }
        }
        if let Ok(mut st) = self.status.lock() {
            st.published_decls = self.staging_decls;
            st.decls_dirty = true;
            st.decls_values_changed = st.decls_values_changed || self.staging_values_changed;
        }
        self.staging_values_changed = false;
    }

    pub fn teardown_context(&mut self) {
        let ptr = self as *mut JSEngine as usize;
        self.worker.teardown(ptr);
    }

    pub fn teardown_context_on_worker(&mut self) {
        self.watchdog.set_handle(None);
        if let Ok(mut ps) = self.probe_store.lock() {
            *ps = None;
        }

        if let Some(isolate) = self.v8rt.isolate.take() {
            // Already entered on this pinned worker thread; drop all Globals before isolate.
            self.v8rt.fn_init = None;
            self.v8rt.fn_process = None;
            self.v8rt.fn_reset = None;
            self.v8rt.fn_host_reset = None;
            self.v8rt.fn_deliver_media = None;
            self.v8rt.fn_set_media_files = None;
            self.v8rt.rt = None;
            self.v8rt.js_inputs = None;
            self.v8rt.js_outputs = None;
            self.v8rt.js_midi = None;
            self.v8rt.context = None;
            self.v8rt.in_stores.clear();
            self.v8rt.out_stores.clear();
            self.v8rt.midi_store = None;
            self.v8rt.params_store = None;
            self.v8rt.transport_store = None;
            drop(isolate);
        }

        self.ctx_usable = false;
        self.process_valid = false;
        self.ctx_compiles = 0;
    }

    pub fn sync_params_to_v8(&self) {
        if let Some(ref bs) = self.v8rt.params_store {
            if let Some(p) = bs.data() {
                unsafe {
                    let fp = p.as_ptr() as *mut f32;
                    for i in 0..JSE_MAX_PARAMS {
                        *fp.add(i) = load_f32(&self.param_values[i]);
                    }
                }
            }
        }
    }

    pub fn sync_transport_to_v8(&self) {
        if let Some(p) = self.v8rt.transport_store.as_ref().and_then(|bs| bs.data()) {
            unsafe {
                ptr::copy_nonoverlapping(self.transport.as_ptr(), p.as_ptr() as *mut f64, JSE_TRANSPORT_FIELDS);
            }
        }
    }

    pub fn create_context(&mut self) -> bool {
        self.teardown_context_on_worker();
        if !self.allocated {
            return false;
        }
        ensure_v8_initialized();

        let params = v8::CreateParams::default().heap_limits(0, JSE_V8_MAX_HEAP_BYTES);
        let mut isolate = v8::Isolate::new(params);
        self.watchdog.set_handle(Some(isolate.thread_safe_handle()));

        let ok = {
            let scope = &mut v8::HandleScope::new(&mut isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            let global = context.global(scope);
            let engine_ptr = self as *mut JSEngine as *mut c_void;

            set_global_number(scope, global, "sampleRate", self.sample_rate);
            set_global_number(scope, global, "maxFrames", self.max_frames as f64);
            set_global_number(scope, global, "numInputs", self.in_chans as f64);
            set_global_number(scope, global, "numOutputs", self.out_chans as f64);

            set_global_fn(scope, global, "log", engine_ptr, cb_log);
            set_global_fn(scope, global, "__declareParam", engine_ptr, cb_declare_param);
            set_global_fn(scope, global, "__mediaRequest", engine_ptr, cb_media_request);
            set_global_fn(scope, global, "__mediaWrite", engine_ptr, cb_media_write);

            let mut in_stores = Vec::with_capacity(self.in_chans as usize);
            let js_inputs = v8::Array::new(scope, self.in_chans as i32);
            for ch in 0..self.in_chans {
                let ab = v8::ArrayBuffer::new(scope, (self.max_frames as usize) * 4);
                in_stores.push(ab.get_backing_store());
                let ta = v8::Float32Array::new(scope, ab, 0, self.max_frames as usize).unwrap();
                js_inputs.set_index(scope, ch, ta.into());
            }

            let mut out_stores = Vec::with_capacity(self.out_chans as usize);
            let js_outputs = v8::Array::new(scope, self.out_chans as i32);
            for ch in 0..self.out_chans {
                let ab = v8::ArrayBuffer::new(scope, (self.max_frames as usize) * 4);
                out_stores.push(ab.get_backing_store());
                let ta = v8::Float32Array::new(scope, ab, 0, self.max_frames as usize).unwrap();
                js_outputs.set_index(scope, ch, ta.into());
            }

            let midi_cap = JSE_MIDI_MAX_EVENTS * JSE_MIDI_RECORD_SIZE;
            let midi_ab = v8::ArrayBuffer::new(scope, midi_cap);
            let midi_store = midi_ab.get_backing_store();
            let js_midi = v8::Uint8Array::new(scope, midi_ab, 0, midi_cap).unwrap();

            let params_ab = v8::ArrayBuffer::new(scope, JSE_MAX_PARAMS * 4);
            let params_store = params_ab.get_backing_store();
            let js_params = v8::Float32Array::new(scope, params_ab, 0, JSE_MAX_PARAMS).unwrap();
            let k_params = v8::String::new(scope, "__params").unwrap();
            global.set(scope, k_params.into(), js_params.into());

            let transport_ab = v8::ArrayBuffer::new(scope, JSE_TRANSPORT_FIELDS * 8);
            let transport_store = transport_ab.get_backing_store();
            let js_transport = v8::Float64Array::new(scope, transport_ab, 0, JSE_TRANSPORT_FIELDS).unwrap();
            let k_transport = v8::String::new(scope, "__transport").unwrap();
            global.set(scope, k_transport.into(), js_transport.into());

            let probes_ab = v8::ArrayBuffer::new(scope, JSE_MAX_PROBES * 4);
            let probes_store = probes_ab.get_backing_store();
            let js_probes = v8::Float32Array::new(scope, probes_ab, 0, JSE_MAX_PROBES).unwrap();
            let k_probes = v8::String::new(scope, "__probes").unwrap();
            global.set(scope, k_probes.into(), js_probes.into());
            if let Ok(mut ps) = self.probe_store.lock() {
                *ps = Some(probes_store);
            }

            self.v8rt.in_stores = in_stores;
            self.v8rt.out_stores = out_stores;
            self.v8rt.midi_store = Some(midi_store);
            self.v8rt.params_store = Some(params_store);
            self.sync_params_to_v8();
            self.v8rt.transport_store = Some(transport_store);
            self.sync_transport_to_v8();
            self.v8rt.js_inputs = Some(v8::Global::new(scope, js_inputs));
            self.v8rt.js_outputs = Some(v8::Global::new(scope, js_outputs));
            self.v8rt.js_midi = Some(v8::Global::new(scope, js_midi));
            self.v8rt.context = Some(v8::Global::new(scope, context));

            let rt_src = self
                .runtime_source
                .as_deref()
                .unwrap_or(FALLBACK_RUNTIME)
                .to_string();
            match run_watched(scope, &self.watchdog, JSE_LIMIT_COMPILE, "runtime", None, |tc| {
                eval_script(tc, &rt_src, "runtime.js")
            }) {
                Err(msg) => {
                    self.status_set(true, msg);
                    false
                }
                Ok(_) => self.finish_context_init(scope, global),
            }
        };

        self.v8rt.isolate = Some(isolate);
        ok
    }

    fn finish_context_init(
        &mut self,
        scope: &mut v8::HandleScope,
        global: v8::Local<v8::Object>,
    ) -> bool {
        let k_rt = v8::String::new(scope, "__rt").unwrap();
        let rt_obj = global
            .get(scope, k_rt.into())
            .and_then(|v| v8::Local::<v8::Object>::try_from(v).ok());
        let rt = match rt_obj {
            Some(o) => o,
            None => {
                self.status_set(
                    true,
                    "runtime error: runtime.js did not define __rt".to_string(),
                );
                return false;
            }
        };

        let fn_host_reset = get_fn_prop(scope, rt, "onHostReset");
        let fn_deliver_media = get_fn_prop(scope, rt, "deliverMedia");
        let fn_set_media_files = get_fn_prop(scope, rt, "setMediaFiles");

        if let (Some(f), Some(ref json)) = (fn_set_media_files, &self.media_files_json) {
            let arg = v8::String::new(scope, json).unwrap();
            let _ = f.call(scope, rt.into(), &[arg.into()]);
        }

        self.v8rt.rt = Some(v8::Global::new(scope, rt));
        self.v8rt.fn_host_reset = fn_host_reset.map(|f| v8::Global::new(scope, f));
        self.v8rt.fn_deliver_media = fn_deliver_media.map(|f| v8::Global::new(scope, f));
        self.v8rt.fn_set_media_files = fn_set_media_files.map(|f| v8::Global::new(scope, f));
        self.ctx_usable = true;

        if let Some(lib_src) = self.library_source.clone() {
            if !lib_src.is_empty() {
                let lib_name = self
                    .library_name
                    .clone()
                    .unwrap_or_else(|| "library.js".to_string());
                if let Err(msg) = run_watched(
                    scope,
                    &self.watchdog,
                    JSE_LIMIT_COMPILE,
                    "library",
                    Some(" \u{2014} the patch runs without it"),
                    |tc| eval_script(tc, &lib_src, &lib_name),
                ) {
                    self.status_setc(true, true, msg);
                    return true;
                }
            }
        }
        self.library_status_clear();
        true
    }

    pub fn compile_in_scope(&mut self, isolate: &mut v8::OwnedIsolate) {
        let src = match self.current_source.clone() {
            Some(s) => s,
            None => return,
        };
        if !self.ctx_usable {
            return;
        }
        let ctx_global = match self.v8rt.context.as_ref() {
            Some(c) => c.clone(),
            None => return,
        };

        let mut wrapped =
            String::with_capacity(JSE_WRAP_PREFIX.len() + src.len() + JSE_WRAP_SUFFIX.len());
        wrapped.push_str(JSE_WRAP_PREFIX);
        wrapped.push_str(&src);
        wrapped.push_str(JSE_WRAP_SUFFIX);

        let keep = if self.process_valid {
            " \u{2014} previous version still running"
        } else {
            ""
        };

        self.staging_decls = [JSEParamDecl::default(); JSE_MAX_PARAMS];
        for i in 0..JSE_MAX_PARAMS {
            self.prev_values[i] = load_f32(&self.param_values[i]);
        }
        self.sync_params_to_v8();
        self.staging_values_changed = false;
        self.decls_open = true;

        let compiled_hooks = {
            let scope = &mut v8::HandleScope::new(isolate);
            let ctx = v8::Local::new(scope, &ctx_global);
            let scope = &mut v8::ContextScope::new(scope, ctx);

            match run_watched(
                scope,
                &self.watchdog,
                JSE_LIMIT_COMPILE,
                "compile",
                Some(keep),
                |tc| eval_script(tc, &wrapped, "dsp.js"),
            ) {
                Err(msg) => {
                    self.status_set(true, msg);
                    None
                }
                Ok(result_val) => self.extract_and_init_hooks(scope, result_val, keep),
            }
        };

        self.decls_open = false;
        let (new_init, new_process, new_reset) = match compiled_hooks {
            Some(h) => h,
            None => return,
        };

        self.v8rt.fn_init = new_init;
        self.v8rt.fn_process = Some(new_process);
        self.v8rt.fn_reset = new_reset;
        self.process_valid = true;
        self.ctx_compiles += 1;
        self.commit_param_decls();

        let n_params = self.staging_decls.iter().filter(|d| d.used).count();
        self.status_set(
            false,
            format!(
                "compiled OK \u{2014} {}, {} param{}, {:.0} Hz, {} in / {} out, blocks up to {} frames",
                if self.ctx_compiles == 1 { "fresh state" } else { "state kept" },
                n_params,
                if n_params == 1 { "" } else { "s" },
                self.sample_rate,
                self.in_chans,
                self.out_chans,
                self.max_frames
            ),
        );
    }

    fn extract_and_init_hooks(
        &mut self,
        scope: &mut v8::HandleScope,
        result_val: v8::Local<v8::Value>,
        keep: &str,
    ) -> Option<(
        Option<v8::Global<v8::Function>>,
        v8::Global<v8::Function>,
        Option<v8::Global<v8::Function>>,
    )> {
        let hooks = match v8::Local::<v8::Object>::try_from(result_val).ok() {
            Some(h) => h,
            None => {
                self.status_set(
                    true,
                    format!("compile error: runtime did not return hooks{}", keep),
                );
                return None;
            }
        };
        let new_init = get_fn_prop(scope, hooks, "init");
        let new_process = match get_fn_prop(scope, hooks, "process") {
            Some(p) => p,
            None => {
                self.status_set(
                    true,
                    format!(
                        "compile error: no process(inputs, outputs) or processBlock(...) defined{}",
                        keep
                    ),
                );
                return None;
            }
        };
        let new_reset = get_fn_prop(scope, hooks, "reset");

        if let Some(init_fn) = new_init {
            let sr = self.sample_rate;
            let mf = self.max_frames as f64;
            if let Err(msg) = run_watched(
                scope,
                &self.watchdog,
                JSE_LIMIT_COMPILE,
                "init()",
                Some(keep),
                |tc| {
                    let undef = v8::undefined(tc).into();
                    let a0 = v8::Number::new(tc, sr).into();
                    let a1 = v8::Number::new(tc, mf).into();
                    init_fn.call(tc, undef, &[a0, a1])
                },
            ) {
                self.status_set(true, msg);
                return None;
            }
        }

        Some((
            new_init.map(|f| v8::Global::new(scope, f)),
            v8::Global::new(scope, new_process),
            new_reset.map(|f| v8::Global::new(scope, f)),
        ))
    }

    pub fn drain_media_in_scope(&mut self, isolate: &mut v8::OwnedIsolate) {
        let deliveries: Vec<MediaDelivery> = self
            .media_deliveries
            .try_lock()
            .ok()
            .map(|mut q| std::mem::take(&mut *q))
            .unwrap_or_default();
        let files_json = self
            .pending_media_files
            .try_lock()
            .ok()
            .and_then(|mut g| g.take());

        if deliveries.is_empty() && files_json.is_none() {
            return;
        }
        let ctx_global = match self.v8rt.context.as_ref() {
            Some(c) => c.clone(),
            None => return,
        };

        let scope = &mut v8::HandleScope::new(isolate);
        let ctx = v8::Local::new(scope, &ctx_global);
        let scope = &mut v8::ContextScope::new(scope, ctx);

        if !deliveries.is_empty() {
            if let (Some(fn_del_g), Some(rt_g)) =
                (self.v8rt.fn_deliver_media.as_ref(), self.v8rt.rt.as_ref())
            {
                let fn_del = v8::Local::new(scope, fn_del_g);
                let rt = v8::Local::new(scope, rt_g);
                for d in deliveries {
                    let chans_arr = v8::Array::new(scope, d.channels as i32);
                    for c in 0..(d.channels as usize) {
                        let samples = &d.data[c];
                        let ab = v8::ArrayBuffer::new(scope, samples.len() * 4);
                        if let Some(p) = ab.get_backing_store().data() {
                            if !samples.is_empty() {
                                unsafe {
                                    ptr::copy_nonoverlapping(
                                        samples.as_ptr(),
                                        p.as_ptr() as *mut f32,
                                        samples.len(),
                                    );
                                }
                            }
                        }
                        let ta = v8::Float32Array::new(scope, ab, 0, samples.len()).unwrap();
                        chans_arr.set_index(scope, c as u32, ta.into());
                    }
                    let name_s = v8::String::new(scope, &d.name).unwrap();
                    let err_s = v8::String::new(scope, &d.error).unwrap();
                    let sr_n = v8::Number::new(scope, d.sample_rate);
                    let fr_n = v8::Number::new(scope, d.frames as f64);

                    if let Err(msg) = run_watched(
                        scope,
                        &self.watchdog,
                        JSE_LIMIT_BLOCK,
                        "media",
                        None,
                        |tc| {
                            fn_del.call(
                                tc,
                                rt.into(),
                                &[
                                    name_s.into(),
                                    chans_arr.into(),
                                    sr_n.into(),
                                    fr_n.into(),
                                    err_s.into(),
                                ],
                            )
                        },
                    ) {
                        self.status_set(true, msg);
                    }
                }
            }
        }

        if let Some(files) = files_json {
            self.media_files_json = Some(files.clone());
            if let (Some(fn_set_g), Some(rt_g)) =
                (self.v8rt.fn_set_media_files.as_ref(), self.v8rt.rt.as_ref())
            {
                let fn_set = v8::Local::new(scope, fn_set_g);
                let rt = v8::Local::new(scope, rt_g);
                let s = v8::String::new(scope, &files).unwrap();
                if let Err(msg) =
                    run_watched(scope, &self.watchdog, JSE_LIMIT_BLOCK, "media", None, |tc| {
                        fn_set.call(tc, rt.into(), &[s.into()])
                    })
                {
                    self.status_set(true, msg);
                }
            }
        }
    }

    pub fn check_library_syntax_in_scope(
        &mut self,
        isolate: &mut v8::OwnedIsolate,
        source: &str,
        url_name: &str,
    ) -> bool {
        let ctx_global = match self.v8rt.context.as_ref() {
            Some(c) => c.clone(),
            None => return true,
        };
        let scope = &mut v8::HandleScope::new(isolate);
        let ctx = v8::Local::new(scope, &ctx_global);
        let scope = &mut v8::ContextScope::new(scope, ctx);
        let tc = &mut v8::TryCatch::new(scope);
        let ok = compile_script_only(tc, source, url_name).is_some();
        if !ok {
            let msg = format_trycatch(
                tc,
                "library",
                Some(" \u{2014} the previous library is still running"),
            );
            self.status_setc(true, true, msg);
        }
        ok
    }

    pub fn process_block(&mut self, frames_req: u32) -> bool {
        if !self.allocated {
            return false;
        }
        let ptr = self as *mut JSEngine as usize;
        self.worker.process(ptr, frames_req)
    }

    pub fn process_block_on_worker(&mut self, frames_req: u32) -> bool {
        if !self.allocated {
            return false;
        }
        let frames = frames_req.min(self.max_frames);

        if self.pending_reset.swap(false, Ordering::AcqRel) {
            self.teardown_context_on_worker();
            self.needs_rebuild = true;
        }

        // Non-blocking try_lock on cross-thread control channels
        if let Some(lp) = self.pending_library.try_lock().ok().and_then(|mut g| g.take()) {
            let same = match &self.library_source {
                Some(cur) => cur == &lp.source,
                None => lp.source.is_empty(),
            };
            if same {
                self.library_name = Some(lp.name);
                if let Ok(mut st) = self.status.lock() {
                    st.dirty = true;
                }
            } else if !lp.source.is_empty() && self.v8rt.isolate.is_some() && self.ctx_usable {
                let mut isolate = self.v8rt.isolate.take().unwrap();
                let syntax_ok =
                    self.check_library_syntax_in_scope(&mut isolate, &lp.source, &lp.name);
                self.v8rt.isolate = Some(isolate);
                if syntax_ok {
                    self.library_source = Some(lp.source);
                    self.library_name = Some(lp.name);
                    self.teardown_context_on_worker();
                    self.needs_rebuild = true;
                }
            } else {
                self.library_source = if lp.source.is_empty() {
                    None
                } else {
                    Some(lp.source)
                };
                self.library_name = Some(lp.name);
                self.teardown_context_on_worker();
                self.needs_rebuild = true;
            }
        }

        if let Some(p) = self.pending_source.try_lock().ok().and_then(|mut g| g.take()) {
            self.current_source = Some(p.source);
            if let Some(decls) = p.decls {
                for i in 0..JSE_MAX_PARAMS {
                    self.prev_names[i] = if decls[i].used {
                        cstr_buf_to_str(&decls[i].name).to_string()
                    } else {
                        String::new()
                    };
                }
            }
            self.needs_rebuild = true;
        }

        if self.v8rt.isolate.is_none() && !self.create_context() {
            return false;
        }

        let mut isolate = match self.v8rt.isolate.take() {
            Some(i) => i,
            None => return false,
        };
        if isolate.is_execution_terminating() {
            isolate.cancel_terminate_execution();
        }

        if self.needs_rebuild {
            self.needs_rebuild = false;
            self.compile_in_scope(&mut isolate);
        }

        if self.ctx_usable {
            self.drain_media_in_scope(&mut isolate);
        }

        if self.pending_host_reset.swap(false, Ordering::AcqRel) && self.ctx_usable {
            if let (Some(ctx_g), Some(fn_hr_g), Some(rt_g)) = (
                self.v8rt.context.as_ref(),
                self.v8rt.fn_host_reset.as_ref(),
                self.v8rt.rt.as_ref(),
            ) {
                let scope = &mut v8::HandleScope::new(&mut isolate);
                let ctx = v8::Local::new(scope, ctx_g);
                let scope = &mut v8::ContextScope::new(scope, ctx);
                let fn_hr = v8::Local::new(scope, fn_hr_g);
                let rt = v8::Local::new(scope, rt_g);
                if let Err(msg) = run_watched(
                    scope,
                    &self.watchdog,
                    JSE_LIMIT_BLOCK,
                    "reset()",
                    None,
                    |tc| fn_hr.call(tc, rt.into(), &[]),
                ) {
                    self.status_set(true, msg);
                }
            }
        }

        if !self.process_valid || self.v8rt.fn_process.is_none() {
            self.v8rt.isolate = Some(isolate);
            return false;
        }

        // Copy audio inputs, midi, and params into V8 backing stores
        let nf = frames as usize;
        unsafe {
            for ch in 0..(self.in_chans as usize) {
                if let Some(p) = self.v8rt.in_stores[ch].data() {
                    if nf > 0 {
                        ptr::copy_nonoverlapping(self.in_buf[ch].as_ptr(), p.as_ptr() as *mut f32, nf);
                    }
                }
            }
            for ch in 0..(self.out_chans as usize) {
                if let Some(p) = self.v8rt.out_stores[ch].data() {
                    if nf > 0 {
                        ptr::write_bytes(p.as_ptr() as *mut f32, 0, nf);
                    }
                }
            }
            let midi_bytes = (self.midi_count as usize) * JSE_MIDI_RECORD_SIZE;
            if midi_bytes > 0 {
                if let Some(ref ms) = self.v8rt.midi_store {
                    if let Some(p) = ms.data() {
                        ptr::copy_nonoverlapping(self.midi_buf.as_ptr(), p.as_ptr() as *mut u8, midi_bytes);
                    }
                }
            }
        }
        self.sync_params_to_v8();
        self.sync_transport_to_v8();

        // Execute process(inputs, outputs, frames, midi, midiCount) without cloning Globals
        let t0 = Instant::now();
        let proc_res = {
            let scope = &mut v8::HandleScope::new(&mut isolate);
            let ctx = v8::Local::new(scope, self.v8rt.context.as_ref().unwrap());
            let scope = &mut v8::ContextScope::new(scope, ctx);
            let fn_proc = v8::Local::new(scope, self.v8rt.fn_process.as_ref().unwrap());
            let js_in = v8::Local::new(scope, self.v8rt.js_inputs.as_ref().unwrap());
            let js_out = v8::Local::new(scope, self.v8rt.js_outputs.as_ref().unwrap());
            let js_midi = v8::Local::new(scope, self.v8rt.js_midi.as_ref().unwrap());
            let midi_count = self.midi_count;

            run_watched(
                scope,
                &self.watchdog,
                JSE_LIMIT_BLOCK,
                "process()",
                Some(" \u{2014} muted until the next save"),
                |tc| {
                    let undef = v8::undefined(tc).into();
                    let fr_val = v8::Number::new(tc, frames as f64).into();
                    let mc_val = v8::Number::new(tc, midi_count as f64).into();
                    fn_proc.call(
                        tc,
                        undef,
                        &[js_in.into(), js_out.into(), fr_val, js_midi.into(), mc_val],
                    )
                },
            )
        };
        let spent = t0.elapsed().as_secs_f64();

        if let Err(msg) = proc_res {
            self.status_set(true, msg);
            self.process_valid = false;
            self.v8rt.isolate = Some(isolate);
            return false;
        }

        unsafe {
            for ch in 0..(self.out_chans as usize) {
                if let Some(p) = self.v8rt.out_stores[ch].data() {
                    if nf > 0 {
                        ptr::copy_nonoverlapping(p.as_ptr() as *const f32, self.out_buf[ch].as_mut_ptr(), nf);
                    }
                }
            }
        }

        if frames > 0 && self.sample_rate > 0.0 {
            let load = (spent / ((frames as f64) / self.sample_rate)) as f32;
            let mut recent = load_f32(&self.load_recent);
            recent += (load - recent) * 0.1;
            store_f32(&self.load_recent, recent);
            let mut peak = load_f32(&self.load_peak);
            peak = if load > peak { load } else { peak * 0.995 };
            store_f32(&self.load_peak, peak);
        }

        self.v8rt.isolate = Some(isolate);
        true
    }
}
