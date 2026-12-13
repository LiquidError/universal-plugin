// Windows V8 JIT implementation of Extension/Sources/JSEngine.h.
// Modular layout:
//   - types.rs:     C ABI structs, constants, low-level string/atomic helpers
//   - watchdog.rs:  V8 platform init, generation-tokenized watchdog, TryCatch helpers
//   - callbacks.rs: Native JS globals (log, __declareParam, __mediaRequest, __mediaWrite)
//   - runtime.rs:   JSEngine context lifecycle, compile, media drain, audio block render
//   - ffi.rs:       extern "C" FFI exports and thread-safe JSEngineCheckSyntax

mod callbacks;
mod ffi;
mod runtime;
mod types;
mod watchdog;

pub use ffi::*;
pub use types::{JSEMediaWrite, JSEParamDecl};

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::path::PathBuf;
    use std::thread;

    #[test]
    fn multithread_audio_pool_and_syntax_check() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let rt_src = std::fs::read_to_string(root.join("Extension/Resources/runtime.js")).unwrap();
        let lib_src =
            std::fs::read_to_string(root.join("Extension/Resources/default-library/library.js"))
                .unwrap();
        let patch_src = r#"
const cutoff = param("Cutoff", { min: 100, max: 12000, default: 2400, unit: "Hz", curve: "log" });
const reso = param("Resonance", { min: 0.5, max: 10, default: 1 });
const release = param("Release", { min: 0.01, max: 4, default: 0.3, unit: "s" });
const level = param("Level", { min: 0, max: 1, default: 0.5 });

class MyVoice extends Voice {
  constructor() {
    super();
    const env = new ADSR(0.005, 0.2, 0.7, release);
    this.outL = this.pitch.saw().lpf(cutoff, reso).mul(env).mul(() => 0.2 * level.value);
  }
}
const synth = new Synth({ voice: MyVoice, maxVoices: 8 });
const out = synth.limit();
function onMidi(m) { synth.onMidi(m); }
function process(inputs, outputs) { outputs[0] = outputs[1] = out.value; }
"#;

        unsafe {
            let e = JSEngineCreate();
            assert!(!e.is_null());

            let rt_c = CString::new(rt_src).unwrap();
            let lib_c = CString::new(lib_src).unwrap();
            let lib_name_c = CString::new("library.js").unwrap();
            let patch_c = CString::new(patch_src).unwrap();

            JSEngineSetRuntimeSource(e, rt_c.as_ptr());
            JSEngineSetLibrarySource(e, lib_c.as_ptr(), lib_name_c.as_ptr());
            JSEngineSetPendingSource(e, patch_c.as_ptr());
            JSEngineAllocate(e, 48000.0, 512, 0, 2);

            // Simulate Ableton Live's multi-threaded audio worker pool:
            // run consecutive audio blocks across 12 distinct OS threads with varying stack sizes.
            let eng_addr = e as usize;
            for t in 0..12usize {
                let stack_bytes = (1 + (t % 4)) * 512 * 1024;
                let h = thread::Builder::new()
                    .name(format!("daw-audio-{}", t))
                    .stack_size(stack_bytes)
                    .spawn(move || {
                        let ptr = eng_addr as *mut runtime::JSEngine;
                        if t == 1 {
                            let note_on: [u8; 3] = [0x90, 60, 100];
                            JSEnginePushMIDI(ptr, 0, note_on.as_ptr(), 3);
                        }
                        for _ in 0..10 {
                            let ok = JSEngineProcess(ptr, 256);
                            assert!(ok, "JSEngineProcess failed on DAW audio thread {}", t);
                            JSEngineClearMIDI(ptr);
                        }
                    })
                    .unwrap();
                h.join().unwrap();
            }

            let mut status_buf = [0i8; 1024];
            let mut lib_buf = [0i8; 256];
            let mut log_buf = [0i8; 256];
            let mut is_err = false;
            JSEngineRepublishStatus(e);
            assert!(JSEngineCopyStatus(
                e,
                status_buf.as_mut_ptr(),
                status_buf.len(),
                &mut is_err,
                lib_buf.as_mut_ptr(),
                lib_buf.len(),
                log_buf.as_mut_ptr(),
                log_buf.len(),
            ));
            let status_str = std::ffi::CStr::from_ptr(status_buf.as_ptr())
                .to_string_lossy()
                .into_owned();
            assert!(!is_err, "unexpected engine error: {}", status_str);

            // Also stress JSEngineCheckSyntax concurrently across 8 OS threads
            let mut handles = Vec::new();
            for i in 0..8 {
                handles.push(thread::spawn(move || {
                    let good = CString::new("function process(i, o) { o[0] = 0; }").unwrap();
                    let bad = CString::new("function process( { broken").unwrap();
                    let url = CString::new("dsp.js").unwrap();
                    let mut err_buf = [0i8; 512];
                    assert!(JSEngineCheckSyntax(
                        good.as_ptr(),
                        true,
                        url.as_ptr(),
                        err_buf.as_mut_ptr(),
                        err_buf.len(),
                    ));
                    assert!(!JSEngineCheckSyntax(
                        bad.as_ptr(),
                        true,
                        url.as_ptr(),
                        err_buf.as_mut_ptr(),
                        err_buf.len(),
                    ));
                    let err_s = std::ffi::CStr::from_ptr(err_buf.as_ptr())
                        .to_string_lossy()
                        .into_owned();
                    assert!(!err_s.is_empty(), "expected syntax error on thread {}", i);
                }));
            }
            for h in handles {
                h.join().unwrap();
            }

            JSEngineDeallocate(e);
            JSEngineDestroy(e);
        }
    }

    // The tests below are for what tests/dsp can't show: engine state the renderer doesn't reach, or
    // behaviour the macOS engine doesn't share.

    unsafe fn engine(patch: &str) -> *mut runtime::JSEngine {
        let rt = std::fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../Extension/Resources/runtime.js"),
        )
        .unwrap();
        let e = JSEngineCreate();
        JSEngineSetRuntimeSource(e, CString::new(rt).unwrap().as_ptr());
        JSEngineAllocate(e, 48000.0, 64, 0, 1);
        save(e, patch);
        e
    }

    unsafe fn save(e: *mut runtime::JSEngine, patch: &str) {
        JSEngineSetPendingSource(e, CString::new(patch).unwrap().as_ptr());
    }

    /// Renders a block: the last output sample, or None when the patch didn't run.
    unsafe fn render(e: *mut runtime::JSEngine) -> Option<f32> {
        JSEngineProcess(e, 64).then(|| *JSEngineOutputChannel(e, 0).add(63))
    }

    /// The status if it is an error, else "".
    unsafe fn error(e: *mut runtime::JSEngine) -> String {
        let mut buf = [0i8; 1024];
        let mut is_err = false;
        JSEngineRepublishStatus(e);
        let null = std::ptr::null_mut();
        JSEngineCopyStatus(e, buf.as_mut_ptr(), buf.len(), &mut is_err, null, 0, null, 0);
        let text = std::ffi::CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned();
        if is_err { text } else { String::new() }
    }

    #[test]
    fn failed_compile_leaves_params_alone() {
        unsafe {
            let e = engine(
                "const c = param('Cutoff', { max: 100, default: 10 }), g = param('Gain', { default: 0.5 });
                 function process(i, o) { o[0] = c.target + g.target; }",
            );
            assert_eq!(render(e), Some(10.5));
            JSEngineSetParamValue(e, 0, 55.0);
            // Drive takes slot 0, Cutoff moves to slot 1, Gain is never reached.
            save(
                e,
                "param('Drive', { default: 0.2 }); param('Cutoff', { max: 20, default: 10 });
                 throw new Error('no');",
            );
            assert_eq!(render(e), Some(55.5));
            assert!(error(e).contains("previous version still running"));
            assert_eq!((JSEngineGetParamValue(e, 0), JSEngineGetParamValue(e, 1)), (55.0, 0.5));
            JSEngineSetParamValue(e, 0, 70.0);
            assert_eq!(render(e), Some(70.5));
            // The fixed save finds the values where the host left them.
            save(
                e,
                "const d = param('Drive', { default: 0.25 }), c = param('Cutoff', { max: 100, default: 10 });
                 function process(i, o) { o[0] = c.target + d.target; }",
            );
            assert_eq!(render(e), Some(70.25));
            assert_eq!((JSEngineGetParamValue(e, 0), JSEngineGetParamValue(e, 1)), (0.25, 70.0));
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn failed_compile_keeps_params_smoothed() {
        unsafe {
            let e = engine(
                "const c = param('Cutoff', { max: 100, default: 10 });
                 function process(i, o) { o[0] = c.value; }",
            );
            assert_eq!(render(e), Some(10.0));
            save(e, "param('Drive'); param('Cutoff', { max: 20 }); throw new Error('no');");
            assert_eq!(render(e), Some(10.0));
            JSEngineSetParamValue(e, 0, 60.0);
            // 64 frames into a 10 ms glide, then at its end.
            let v = render(e).unwrap();
            assert!(v > 15.0 && v < 20.0, "{}", v);
            for _ in 0..200 {
                render(e);
            }
            assert!((render(e).unwrap() - 60.0).abs() < 0.01);
            JSEngineDestroy(e);
        }
    }

    /// `first` plays and a save that fails after `failing` ran must leave it as it was: the output of
    /// the block after `then` is the same as without that save.
    unsafe fn failed_save(first: &str, failing: &str, then: impl Fn(*mut runtime::JSEngine), want: f32) {
        for fail in [false, true] {
            let e = engine(first);
            assert!(render(e).is_some(), "{}", error(e));
            if fail {
                save(e, &format!("{} function init() {{ throw new Error('no'); }}", failing));
                render(e);
                assert!(error(e).contains("previous version still running"), "{}", error(e));
            }
            then(e);
            assert_eq!(render(e), Some(want), "after a failed save: {}", fail);
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn failed_save_keeps_midi_transforms() {
        unsafe {
            failed_save(
                "let n = 0; midiTransform(m => { m.note += 12; return m; });
                 function onMidi(m) { n = m.note; } function process(i, o) { o[0] = n; }",
                "midiTransform(m => null); function process(i, o) {}",
                |e| JSEnginePushMIDI(e, 0, [0x90u8, 60, 100].as_ptr(), 3),
                72.0,
            );
        }
    }

    #[test]
    fn failed_save_keeps_signals() {
        unsafe {
            // What the library does: every frame, read the compile's signals.
            failed_save(
                "let n = 0; __rt.signals.push({ get value() { return ++n; } });
                 __rt.afterProcess = () => { for (const s of __rt.signals) s.value; };
                 function process(i, o) { const was = n; n = 0; o[0] = was; }",
                "__rt.signals.push({ value: 0 }, { value: 0 }); function process(i, o) {}",
                |_| (),
                1.0,
            );
        }
    }

    #[test]
    fn failed_save_keeps_reset() {
        unsafe {
            failed_save(
                "let n = 0; function reset() { n = 1; } function process(i, o) { o[0] = n; }",
                "function reset() { state.wrong = 1; } function process(i, o) {}",
                |e| JSEngineRequestHostReset(e),
                1.0,
            );
        }
    }

    #[test]
    fn failed_block_save_keeps_smoothing() {
        unsafe {
            let first = "const p = param('P', { max: 100 }); function process(i, o) { o[0] = p.value < 50 ? 1 : 2; }";
            failed_save(first, "function processBlock(i, o) {}", |e| JSEngineSetParamValue(e, 0, 100.0), 1.0);
        }
    }

    #[test]
    fn failed_save_keeps_handles_by_name() {
        unsafe {
            // A signal kept in `state` follows the knob through the next good save.
            let first = "state.k ??= param('K'); function process(i, o) {}";
            let next = "const k = param('K'); function process(i, o) { o[0] = k === state.k ? 1 : 2; }";
            failed_save(first, "param('Other'); function process(i, o) {}", |e| save(e, next), 1.0);
        }
    }

    unsafe fn set_library(e: *mut runtime::JSEngine, source: &str) {
        let name = CString::new("library.js").unwrap();
        JSEngineSetLibrarySource(e, CString::new(source).unwrap().as_ptr(), name.as_ptr());
    }

    #[test]
    fn failed_save_keeps_scopes() {
        unsafe {
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../Extension/Resources/default-library/library.js");
            let library = std::fs::read_to_string(path).unwrap();
            // Only its scope reads this source, once per frame.
            let first = "let n = 0; new Scope({ get value() { return ++n; } });
                         function process(i, o) { const was = n; n = 0; o[0] = was; }";
            for failing in ["", "signal(1).scope(); new Scope({ get value() { state.wrong = 1; return 0; } });"] {
                let e = engine(first);
                set_library(e, &library);
                assert_eq!(render(e), Some(1.0), "{}", error(e));
                save(e, &format!("{} function process() {{}} throw new Error('no');", failing));
                assert_eq!(render(e), Some(1.0), "{}", failing);
                assert!(error(e).contains("previous version still running"), "{}", error(e));
                // The next good save starts over, as ever.
                save(e, "function process(i, o) { o[0] = scopes().length + (state.wrong || 0); }");
                assert_eq!(render(e), Some(0.0), "{}", failing);
                JSEngineDestroy(e);
            }
        }
    }

    #[test]
    fn full_heap_in_a_media_callback() {
        unsafe {
            let (name, samples) = (CString::new("a.wav").unwrap(), [0.5f32; 3]);
            let deliver = |e| {
                JSEngineDeliverMedia(e, name.as_ptr(), 1, 3, 48000.0, [samples.as_ptr()].as_ptr(), std::ptr::null());
            };
            // Most of the heap is filled at the top level, which has the compile's 5 s: a callback has
            // 250 ms, and on CI's slower runner none of the three cases filled all of it in that time.
            let patch = |fill: &str| {
                format!(
                    "let runs = 0; const a = state.a = [];
                     for (let i = 0; i < 20000; i++) a.push(new Array(1000).fill(1.5));
                     const again = () => {{ log('ran on'); throw new Error('ran on'); }};
                     const fill = () => {{ if (runs++) again(); {} }};
                     {} function process() {{ if (runs) again(); }}",
                    FILL_HEAP, fill
                )
            };
            // What `state` holds can't be freed: nothing more runs in that context, and the status stays.
            let mut full = 0;
            for (fill, phase) in [
                ("media('a.wav').onLoad(fill); media.onChange(fill); function reset() { fill(); }", "media"),
                ("media.onChange(fill); function reset() { fill(); }", "media"),
                ("function reset() { fill(); }", "reset()"),
            ] {
                let e = engine(&patch(fill));
                assert_eq!(render(e), Some(0.0), "{}", error(e));
                deliver(e);
                deliver(e);
                JSEngineSetMediaFiles(e, CString::new("[\"a.wav\"]").unwrap().as_ptr());
                JSEngineRequestHostReset(e);
                assert_eq!(render(e), None);
                // (A slow machine gets to the time limit first: the context is still there then.)
                full += (*e).muted as u32;
                let log = (*e).status.lock().unwrap().log_text.clone();
                assert!(!(*e).muted || log.is_empty(), "{}: {}", fill, log);
                let text = error(e);
                assert!(!(*e).muted || text.starts_with(&format!("{} used more than 256 MB", phase)), "{}: {}", fill, text);
                // The listing that came with it is there in the next context.
                save(e, "function process(i, o) { o[0] = media.files.length; }");
                assert_eq!(render(e), Some(1.0), "{}", error(e));
                JSEngineDestroy(e);
            }
            // If every case ended at the time limit, the checks above checked nothing.
            assert!(full > 0, "no case filled the heap");
        }
    }

    #[test]
    fn init_sees_this_blocks_transport() {
        unsafe {
            let patch = "let at = 0; function init() { at = __transport[3]; } function process(i, o) { o[0] = at; }";
            let e = engine(patch);
            JSEngineSetTransport(e, true, 120.0, 1.0, 0.0, 0.0);
            assert_eq!(render(e), Some(1.0));
            save(e, patch); // into the context that is there
            JSEngineSetTransport(e, true, 120.0, 2.0, 0.0, 0.0);
            assert_eq!(render(e), Some(2.0));
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn media_requests_wait_for_the_host() {
        unsafe {
            let e = engine("for (let i = 0; i < 70; i++) media(i + '.wav'); function process() {}");
            assert!(render(e).is_some());
            let mut names = [[0i8; types::JSE_MEDIA_NAME_MAX]; 32];
            let mut asked = Vec::new();
            for want in [32, 32, 6, 0] {
                let n = JSEngineCopyMediaRequests(e, names.as_mut_ptr(), 32) as usize;
                assert_eq!(n, want);
                asked.extend(names[..n].iter().map(|b| types::cstr_buf_to_str(b).to_string()));
            }
            assert_eq!(asked, (0..70).map(|i| format!("{}.wav", i)).collect::<Vec<_>>());
            JSEngineDestroy(e);
            // Names made up in a loop stop at 1024 waiting.
            let e = engine("for (let i = 0; i < 1100; i++) media(i + '.wav'); function process() {}");
            assert!(render(e).is_some());
            let mut total = 0;
            loop {
                let n = JSEngineCopyMediaRequests(e, names.as_mut_ptr(), 32) as usize;
                if n == 0 { break; }
                total += n;
            }
            assert_eq!(total, 1024);
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn media_writes_have_a_limit() {
        unsafe {
            let e = engine(
                "const a = [new Float32Array(1)]; let n = 0;
                 function processBlock(i, o) { try { for (n = 0; n < 99; n++) media.write('x', a); } catch (e) {} o[0].fill(n); }",
            );
            // Full, still full, then what the host took is free again.
            for (want, take) in [(16, false), (0, true), (16, true), (16, true)] {
                assert_eq!(render(e), Some(want as f32), "{}", error(e));
                let mut w = if take { JSEngineTakeMediaWrites(e) } else { std::ptr::null_mut() };
                let mut n = 0;
                while !w.is_null() {
                    let next = (*w).next;
                    JSEngineFreeMediaWrite(w);
                    w = next;
                    n += 1;
                }
                assert_eq!(n, if take { 16 } else { 0 });
            }
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn value_set_during_a_compile() {
        unsafe {
            // A two-way handshake, bounded on both sides: the compile says it has begun (a media request)
            // and holds until the host has set slot 0 to 5000 and said so (probe slot 0, which nothing
            // else here uses); only then does it finish and its declarations go live. (4 s: under the
            // compile's 5 s limit, so a host that never answers fails with that message.)
            let busy = "media('begun'); const said = new Int32Array(__probes.buffer), t = Date.now();
                        while (Atomics.load(said, 0) === 0) if (Date.now() - t > 4000) throw new Error('the host never wrote');
                        function process(i, o) {}";
            let first = "param('Cutoff', { min: 20, max: 8000, default: 600 }); function process(i, o) {}";
            for (decl, want) in [
                // Meant for the param that was there, so it isn't the new one's value.
                ("param('Drive', { default: 0.25 });", 0.25),
                ("param('Cutoff', { min: 20, max: 1000 });", 1000.0),
                ("param('Cutoff', { min: 20, max: 9000 });", 5000.0),
                ("", 0.0),
            ] {
                let e = engine(first);
                render(e);
                let mut decls = [types::JSEParamDecl::default(); types::JSE_MAX_PARAMS];
                let mut changed = false;
                JSEngineCopyParamDecls(e, decls.as_mut_ptr(), &mut changed);
                save(e, &format!("{} {}", decl, busy));
                let shared = e as usize;
                let rendered = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                let done = rendered.clone();
                // true once it has written and said so; false if the compile never said it had begun.
                let host = std::thread::spawn(move || {
                    let e = shared as *mut runtime::JSEngine;
                    let mut asked = [[0i8; types::JSE_MEDIA_NAME_MAX]; 1];
                    let begun = std::time::Instant::now();
                    while JSEngineCopyMediaRequests(e, asked.as_mut_ptr(), 1) == 0 {
                        if done.load(std::sync::atomic::Ordering::Acquire) || begun.elapsed().as_secs() >= 10 {
                            return false;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(1));
                    }
                    JSEngineSetParamValue(e, 0, 5000.0);
                    let store = (*e).probe_store.lock().unwrap().clone().unwrap();
                    let said = store.data().unwrap().as_ptr() as *const std::sync::atomic::AtomicI32;
                    (*said).store(1, std::sync::atomic::Ordering::SeqCst);
                    true
                });
                render(e);
                rendered.store(true, std::sync::atomic::Ordering::Release);
                let wrote = host.join().unwrap();
                assert!(wrote, "the compile never began: {}", error(e));
                assert_eq!(error(e), "");
                assert_eq!(JSEngineGetParamValue(e, 0), want, "{}", decl);
                changed = false;
                assert!(JSEngineCopyParamDecls(e, decls.as_mut_ptr(), &mut changed));
                assert!(changed, "{}", decl);
                JSEngineDestroy(e);
            }
        }
    }

    /// What JSEngineCopyCompileResult says about `request`: outcome, status text, isError.
    unsafe fn result(e: *mut runtime::JSEngine, request: u64) -> (i32, String, bool) {
        let (mut status, mut is_err) = ([0i8; 1024], true);
        let outcome = JSEngineCopyCompileResult(e, request, status.as_mut_ptr(), status.len(), &mut is_err, std::ptr::null_mut(), 0);
        (outcome, std::ffi::CStr::from_ptr(status.as_ptr()).to_string_lossy().into_owned(), is_err)
    }

    unsafe fn library_error_of(e: *mut runtime::JSEngine, request: u64) -> String {
        let mut lib = [0i8; 1024];
        JSEngineCopyCompileResult(e, request, std::ptr::null_mut(), 0, std::ptr::null_mut(), lib.as_mut_ptr(), lib.len());
        std::ffi::CStr::from_ptr(lib.as_ptr()).to_string_lossy().into_owned()
    }

    #[test]
    fn compile_requests_are_answered_in_order() {
        unsafe {
            let e = engine("function process(i, o) { o[0] = 0.3; }");
            assert_eq!((JSEngineRequestedCompile(e), JSEngineCompletedCompile(e)), (1, 0));
            let channels = std::ptr::addr_of_mut!((*e).in_chans);
            let done = |want: u64| {
                assert_eq!((JSEngineRequestedCompile(e), JSEngineCompletedCompile(e)), (want, want - 1));
                render(e);
                assert_eq!(JSEngineCompletedCompile(e), want);
            };
            done(1);
            assert_eq!(error(e), "");
            let library = |src: &str| set_library(e, src);
            library("const one = 1;");
            done(2);
            library("const one = 1;"); // the same: nothing to do
            done(3);
            library("const = ;"); // refused
            done(4);
            save(e, "throw new Error('no');");
            done(5);
            assert!(error(e).contains("Error: no"), "{}", error(e));
            JSEngineRequestReset(e);
            done(6);
            save(e, &format!("function process() {{ const a = state.a = []; {} }}", FILL_HEAP)); // mutes
            done(7);
            save(e, "function process() {}");
            done(8);
            *channels = 1; // a channel the context has no buffer for: the worker panics
            save(e, "function process() {}");
            done(9);
            assert!(error(e).contains("audio engine error"), "{}", error(e));
            *channels = 0;
            // Two at once: the first gives way to the second, and both are done. Only the second ran.
            save(e, "throw new Error('old');");
            let replaced = JSEngineLastRequestFromThisThread(e);
            save(e, "function process(i, o) { o[0] = 0.6; }");
            let ran = JSEngineLastRequestFromThisThread(e);
            assert_eq!((replaced, ran), (10, 11));
            assert_eq!(result(e, replaced).0, JSE_COMPILE_PENDING);
            assert_eq!((JSEngineRequestedCompile(e), JSEngineCompletedCompile(e)), (11, 9));
            assert_eq!(render(e), Some(0.6));
            assert_eq!(JSEngineCompletedCompile(e), 11);
            assert_eq!(error(e), "");
            let (outcome, text, is_err) = result(e, replaced);
            assert_eq!(outcome, JSE_COMPILE_REPLACED, "{}", text);
            assert!(!is_err && !text.contains("old"), "{}", text);
            let (outcome, text, is_err) = result(e, ran);
            assert_eq!(outcome, JSE_COMPILE_DONE);
            assert!(!is_err && text.starts_with("compiled OK"), "{}", text);
            // The ones before: each ran in a block of its own, and says what it came to.
            assert_eq!(result(e, 5).0, JSE_COMPILE_DONE);
            assert!(result(e, 5).1.contains("Error: no") && result(e, 5).2, "{:?}", result(e, 5));
            // The eight newest blocks that took requests are kept: 3 to 9 one by one, then 10 and 11 in one.
            assert_eq!(result(e, 2).0, JSE_COMPILE_FORGOTTEN);
            assert_eq!(result(e, 3).0, JSE_COMPILE_DONE);
            // The refused library: its error, next to the patch's status then.
            assert_eq!(result(e, 4).0, JSE_COMPILE_DONE);
            assert!(!result(e, 4).2, "{:?}", result(e, 4));
            assert!(library_error_of(e, 4).contains("previous library is still running"));
            assert_eq!(result(e, 12).0, JSE_COMPILE_PENDING);
            // A block that can't get at the save leaves its number for the next one.
            save(e, "function process(i, o) { o[0] = 0.9; }");
            let held = (*e).pending.lock().unwrap();
            assert_eq!(render(e), Some(0.6));
            assert_eq!(JSEngineCompletedCompile(e), 11);
            drop(held);
            assert_eq!(render(e), Some(0.9));
            assert_eq!(JSEngineCompletedCompile(e), 12);
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn a_finished_compile_has_its_status() {
        unsafe {
            let e = engine("throw new Error('save 1.');");
            let shared = e as usize;
            let host = std::thread::spawn(move || {
                let e = shared as *mut runtime::JSEngine;
                for _ in 0..300 {
                    let n = JSEngineRequestedCompile(e);
                    let begun = std::time::Instant::now();
                    while JSEngineCompletedCompile(e) < n {
                        assert!(begun.elapsed().as_secs() < 20);
                        std::thread::yield_now();
                    }
                    let text = error(e);
                    assert!(text.contains(&format!("save {}.", n)), "{}: {}", n, text);
                    save(e, &format!("throw new Error('save {}.');", n + 1));
                }
            });
            while !host.is_finished() {
                render(e);
            }
            host.join().unwrap();
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn each_engine_keeps_this_threads_newest_request() {
        unsafe {
            // One thread saving to two instances: the second save must not take the first one's number.
            let a = JSEngineCreate();
            let b = JSEngineCreate();
            save(a, "function process() {}");
            let first = JSEngineLastRequestFromThisThread(a);
            save(b, "function process() {}");
            save(b, "function process() {}");
            assert_eq!(first, JSEngineRequestedCompile(a));
            assert_eq!(JSEngineLastRequestFromThisThread(a), first);
            assert_eq!(JSEngineLastRequestFromThisThread(b), JSEngineRequestedCompile(b));
            assert!(first != 0);
            // Another thread made none.
            let shared = a as usize;
            let other = std::thread::spawn(move || JSEngineLastRequestFromThisThread(shared as *mut runtime::JSEngine));
            assert_eq!(other.join().unwrap(), 0);
            JSEngineDestroy(a);
            JSEngineDestroy(b);
        }
    }

    #[test]
    fn midi_says_when_it_is_full() {
        unsafe {
            let count = "let n = 0; function onMidi(m) { n++; } function process(i, o) { o[0] = n; }";
            let e = JSEngineCreate();
            assert_eq!(JSEngineMIDIRoom(e), 0);
            JSEngineDestroy(e);
            let e = engine(count);
            let note = [0x90u8, 60, 100].as_ptr();
            assert!(!JSEngineTryQueueMIDI(e, note, 4));
            for _ in 0..types::JSE_MIDI_QUEUE {
                assert!(JSEngineTryQueueMIDI(e, note, 3));
            }
            assert!(!JSEngineTryQueueMIDI(e, note, 3));
            JSEngineDrainQueuedMIDI(e);
            assert!(JSEngineTryQueueMIDI(e, note, 3));
            let room = JSEngineMIDIRoom(e);
            assert_eq!(room as usize, types::JSE_MIDI_MAX_EVENTS - types::JSE_MIDI_QUEUE);
            for left in (0..room).rev() {
                JSEnginePushMIDI(e, 0, note, 3);
                assert_eq!(JSEngineMIDIRoom(e), left);
            }
            JSEnginePushMIDI(e, 0, note, 3); // no place
            assert_eq!(JSEngineMIDIRoom(e), 0);
            assert_eq!(render(e), Some(types::JSE_MIDI_MAX_EVENTS as f32));
            JSEngineClearMIDI(e);
            assert_eq!(JSEngineMIDIRoom(e) as usize, types::JSE_MIDI_MAX_EVENTS);
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn one_huge_array_stops_the_patch() {
        unsafe {
            let good = "function process(i, o) { o[0] = 0.3; }";
            let e = engine(good);
            assert_eq!(render(e), Some(0.3));
            for make in ["new Array(sampleRate * 60 * 15).fill(0)", "Array.from({ length: 1e8 }, () => 0)"] {
                save(e, &format!("const tape = {}; {}", make, good));
                assert_eq!(render(e), Some(0.3));
                let text = error(e);
                assert!(text.starts_with("compile used more than 256 MB"), "{}: {}", make, text);
                assert!(text.contains("previous version still running"), "{}", text);
            }
            let name = CString::new("library.js").unwrap();
            let library = CString::new("const tape = new Array(4e7).fill(0);").unwrap();
            JSEngineSetLibrarySource(e, library.as_ptr(), name.as_ptr());
            assert_eq!(render(e), None);
            assert!(error(e).starts_with("library used more than 256 MB"), "{}", error(e));
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn typed_arrays_have_a_limit() {
        unsafe {
            let good = "function process(i, o) { o[0] = 0.3; }";
            let e = engine(good);
            assert_eq!(render(e), Some(0.3));
            // Nothing holds on to these afterwards: no trace of them, however often.
            for _ in 0..3 {
                save(e, &format!("function init() {{ const a = []; for (;;) a.push(new Float32Array(1e6)); }} {}", good));
                assert_eq!(render(e), Some(0.3));
                let text = error(e);
                assert!(text.contains("init() error (dsp.js:1:"), "{}", text);
                assert!(text.contains("RangeError") && text.contains("more than 1024 MB in typed arrays"), "{}", text);
                assert!(text.contains("previous version still running"), "{}", text);
            }
            // Kept in `state`, 240 MB a block.
            save(e, "state.a = []; function process(i, o) { if (o[0] === 0) state.a.push(new Float32Array(1e6)); }");
            let mut blocks = 0;
            while render(e).is_some() {
                blocks += 1;
                assert!(blocks < 10);
            }
            assert!(error(e).contains("more than 1024 MB in typed arrays"), "{}", error(e));
            // Full: delivered samples still arrive, and so do the buffers of small arrays.
            save(e, "const m = media('a.wav'), b = new Float32Array(4).buffer;
                     function process(i, o) { o[0] = m.ready ? m.channels[0][2] : 0; }");
            assert_eq!(render(e), Some(0.0), "{}", error(e));
            let (name, samples) = (CString::new("a.wav").unwrap(), vec![0.5f32; 100_000]);
            JSEngineDeliverMedia(e, name.as_ptr(), 1, 100_000, 48000.0, [samples.as_ptr()].as_ptr(), std::ptr::null());
            assert_eq!(render(e), Some(0.5), "{}", error(e));
            // Restart gives it all back: a 60 s stereo recording fits.
            JSEngineRequestReset(e);
            save(e, "const l = new Float32Array(sampleRate * 60), r = new Float32Array(sampleRate * 60), x = new Float32Array(2e8);
                     function process(i, o) { l[0] = r[0] = 0.25; o[0] = l[0] + r[0]; }");
            assert_eq!(render(e), Some(0.5), "{}", error(e));
            JSEngineDestroy(e);
        }
    }

    const FILL_HEAP: &str = "for (;;) a.push(new Array(1000).fill(1.5));";

    #[test]
    fn full_heap_stops_the_patch() {
        unsafe {
            let good = "function process(i, o) { o[0] = 0.3; }";
            let in_init = format!("function init() {{ const a = []; {} }} function process() {{}}", FILL_HEAP);
            let kept = format!("const a = state.a = []; {} function process() {{}}", FILL_HEAP);
            let in_process = format!("function process() {{ const a = state.a = []; {} }}", FILL_HEAP);
            let in_text = format!(
                "function process() {{ throw {{ toString() {{ const a = []; {} }} }}; }}",
                FILL_HEAP
            );
            let e = engine(good);
            assert_eq!(render(e), Some(0.3));
            // What init() left can be freed: the previous version goes on, however often.
            for _ in 0..3 {
                save(e, &in_init);
                assert_eq!(render(e), Some(0.3));
                let text = error(e);
                assert!(text.contains("init() used more than 256 MB of memory"), "{}", text);
                assert!(text.contains("previous version still running"), "{}", text);
            }
            // What `state` holds can't: the context goes.
            for (bad, phase) in [(&kept, "compile"), (&in_process, "process()"), (&in_text, "process()")] {
                for _ in 0..3 {
                    save(e, bad);
                    assert_eq!(render(e), None);
                    assert_eq!(render(e), None);
                    let text = error(e);
                    // A slow machine gets to the time limit first: the block's, or the one for an exception's text.
                    let late = phase == "process()"
                        && (text.starts_with("process() ran for more than 250 ms") || text.contains("[object Object]"));
                    assert!(late || text.starts_with(&format!("{} used more than 256 MB", phase)), "{}", text);
                    assert!(text.contains("muted until the next save"), "{}", text);
                    if late {
                        JSEngineRequestReset(e); // the context is still there, with what `state` holds
                    }
                }
                save(e, good);
                assert_eq!(render(e), Some(0.3));
                assert_eq!(error(e), "");
            }
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn full_heap_stops_the_library() {
        unsafe {
            let e = engine("function process(i, o) { o[0] = 0.3; }");
            let library = |src: &str| {
                let name = CString::new("library.js").unwrap();
                JSEngineSetLibrarySource(e, CString::new(src).unwrap().as_ptr(), name.as_ptr());
            };
            // Freed afterwards: the patch runs without it.
            library(&format!("(function () {{ const a = []; {} }})();", FILL_HEAP));
            assert_eq!(render(e), Some(0.3));
            assert_eq!(error(e), "");
            // Held by a global: nothing can run in that context.
            library(&format!("const a = []; {}", FILL_HEAP));
            assert_eq!(render(e), None);
            assert!(error(e).starts_with("library used more than 256 MB"), "{}", error(e));
            library("const fine = 1;");
            assert_eq!(render(e), Some(0.3));
            assert_eq!(error(e), "");
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn strings_are_cut_after_a_whole_character() {
        let mut buf = [1i8; 6];
        for (s, want) in [("abcdef", "abcde"), ("abcd\u{e9}", "abcd"), ("ab\u{1f600}", "ab"), ("abc\u{e9}", "abc\u{e9}")] {
            types::write_cstr_buf(&mut buf, s);
            assert_eq!(types::cstr_buf_to_str(&buf), want);
        }
        types::write_cstr_buf(&mut buf[..2], "\u{e9}");
        assert_eq!(types::cstr_buf_to_str(&buf), "");
    }

    #[test]
    fn worker_panic_mutes_and_the_next_save_recovers() {
        unsafe {
            let e = engine("function process(i, o) { o[0] = 0.3; }");
            assert_eq!(render(e), Some(0.3));
            (*e).in_chans = 1; // a channel the context has no buffer for
            assert_eq!(render(e), None);
            assert!(error(e).contains("audio engine error: index out of bounds"), "{}", error(e));
            assert_eq!(render(e), None);
            (*e).in_chans = 0;
            assert_eq!(render(e), None);
            save(e, "function process(i, o) { o[0] = 0.6; }");
            assert_eq!(render(e), Some(0.6));
            assert_eq!(error(e), "");
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn save_stopped_inside_collect_leaves_signals_top_level() {
        unsafe {
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../Extension/Resources/default-library/library.js");
            let library = std::fs::read_to_string(path).unwrap();
            let e = engine("function process(i, o) { o[0] = 0.3; }");
            set_library(e, &library);
            assert_eq!(render(e), Some(0.3), "{}", error(e));
            // The time limit stops it inside Signal.collect(), as in a Voice's constructor: no finally runs.
            save(e, "Signal.collect(() => { for (;;); }); function process() {}");
            render(e);
            assert!(error(e).contains("compile stopped after 5 s"), "{}", error(e));
            // An unread top-level signal still runs: the sweep after each frame reads it.
            save(e, "let n = 0; new (class extends Signal { compute() { return ++n; } })();
                     function process(i, o) { o[0] = n; }");
            assert_eq!(render(e), Some(63.0), "{}", error(e));
            // A library that throws before declaring it leaves the name uninitialized: patches still run.
            set_library(e, "throw new Error('no'); let signalCollector = null;");
            save(e, "function process(i, o) { o[0] = 0.4; }");
            assert_eq!(render(e), Some(0.4), "{}", error(e));
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn native_callbacks_stop_with_the_watchdog() {
        unsafe {
            let spin = "const s = { toString() { for (;;); }, valueOf() { for (;;); }, get length() { for (;;); } };";
            for call in ["log(s, s)", "__mediaWrite(s, s, s)", "__mediaWrite('x', s, 1); log(s)"] {
                let e = engine(&format!("{} function process() {{ {}; }}", spin, call));
                assert_eq!(render(e), None);
                assert!(error(e).contains("ran for more than 250 ms"), "{}: {}", call, error(e));
                JSEngineDestroy(e);
            }
        }
    }

    #[test]
    fn endless_promise_jobs_mute() {
        unsafe {
            let e = engine("async function f() { for (;;) await 0; } function process() { f(); }");
            assert_eq!(render(e), None);
            assert!(error(e).contains("ran for more than 250 ms"));
            save(e, "function process(i, o) { o[0] = 0.3; }");
            assert_eq!(render(e), Some(0.3));
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn media_delivery_runs_no_array_setters() {
        unsafe {
            let e = engine(
                "Object.defineProperty(Array.prototype, 0, { set(v) { for (;;); } });
                 const m = media('a.wav'); function processBlock(i, o) { o[0].fill(m.frames); }",
            );
            assert_eq!(render(e), Some(0.0));
            let (name, samples) = (CString::new("a.wav").unwrap(), [0.5f32; 3]);
            JSEngineDeliverMedia(e, name.as_ptr(), 1, 3, 48000.0, [samples.as_ptr()].as_ptr(), std::ptr::null());
            assert_eq!(render(e), Some(3.0));
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn a_media_callback_error_isnt_the_saves_result() {
        unsafe {
            let e = engine("media('a.wav').onLoad(() => { throw new Error('old callback'); }); function process(i, o) {}");
            assert!(render(e).is_some(), "{}", error(e));
            let (name, samples) = (CString::new("a.wav").unwrap(), [0.5f32; 3]);
            JSEngineDeliverMedia(e, name.as_ptr(), 1, 3, 48000.0, [samples.as_ptr()].as_ptr(), std::ptr::null());
            save(e, "function process(i, o) { o[0] = 0.3; }"); // in the same block as the delivery
            let asked = JSEngineLastRequestFromThisThread(e);
            assert_eq!(render(e), Some(0.3));
            assert!(error(e).contains("old callback"), "the live status: {}", error(e));
            let (outcome, text, is_err) = result(e, asked);
            assert_eq!(outcome, JSE_COMPILE_DONE);
            assert!(!is_err && text.starts_with("compiled OK"), "{}", text);
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn the_number_taken_is_the_source_compiled() {
        unsafe {
            let e = engine("function process(i, o) { o[0] = 0; }");
            render(e);
            let shared = e as usize;
            let host = std::thread::spawn(move || {
                let e = shared as *mut runtime::JSEngine;
                for k in 1..=300 {
                    save(e, &format!("function process(i, o) {{ o[0] = {}; }}", k));
                    std::thread::yield_now();
                }
            });
            // Whatever the timing: a block that played save k has answered it.
            let mut seen = 0;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
            while !host.is_finished() || seen < 300 {
                assert!(std::time::Instant::now() < deadline, "save 300 never played (last {})", seen);
                let k = render(e).unwrap() as u64;
                if k > 0 {
                    let n = k + 1; // the engine's own save was 1
                    assert!(JSEngineCompletedCompile(e) >= n, "plays {} but done {}", n, JSEngineCompletedCompile(e));
                    let (outcome, text, _) = result(e, n);
                    // The block that played it is the newest that took a request: never forgotten yet.
                    assert!(outcome == JSE_COMPILE_DONE, "{}: {} {}", n, outcome, text);
                }
                seen = k;
            }
            host.join().unwrap();
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn midi_that_finds_the_block_full_stays_queued() {
        unsafe {
            let e = engine("let n = 0; function onMidi(m) { n++; } function process(i, o) { o[0] = n; }");
            let note = [0x90u8, 60, 100].as_ptr();
            while JSEngineMIDIRoom(e) > 0 {
                JSEnginePushMIDI(e, 0, note, 3);
            }
            for _ in 0..3 {
                assert!(JSEngineTryQueueMIDI(e, note, 3));
            }
            JSEngineDrainQueuedMIDI(e); // no room: they wait for the next block
            assert_eq!(render(e), Some(types::JSE_MIDI_MAX_EVENTS as f32));
            JSEngineClearMIDI(e);
            JSEngineDrainQueuedMIDI(e);
            assert_eq!(JSEngineMIDIRoom(e) as usize, types::JSE_MIDI_MAX_EVENTS - 3);
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn a_write_from_a_channel_getter_counts_toward_the_limit() {
        unsafe {
            let e = engine(
                "const a = [new Float32Array(1)]; let inner = false;
                 const sneaky = [0]; Object.defineProperty(sneaky, 0, { get() { if (!inner) { inner = true; media.write('in', a); } return a[0]; } });
                 function processBlock(i, o) {
                   for (let k = 0; k < 15; k++) media.write('x', a);
                   let refused = 0; try { media.write('out', sneaky); } catch (e) { refused = 1; }
                   o[0].fill(refused);
                 }",
            );
            assert_eq!(render(e), Some(1.0), "{}", error(e));
            let mut w = JSEngineTakeMediaWrites(e);
            let mut n = 0;
            while !w.is_null() {
                let next = (*w).next;
                JSEngineFreeMediaWrite(w);
                w = next;
                n += 1;
            }
            assert_eq!(n, types::JSE_MEDIA_MAX_PENDING_WRITES);
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn a_full_write_queue_refuses_before_running_a_getter() {
        unsafe {
            // 16 waiting: the 17th is refused with the queue's error, and its channel getter never runs.
            let e = engine(
                "const a = [new Float32Array(1)]; let ran = 0;
                 const watched = [0]; Object.defineProperty(watched, 0, { get() { ran = 1; throw new Error('getter'); } });
                 function processBlock(i, o) {
                   for (let k = 0; k < 16; k++) media.write('x', a);
                   let why = '';
                   try { media.write('out', watched); } catch (e) { why = String(e.message); }
                   o[0].fill(ran === 0 && why.includes('too many pending writes') ? 1 : 0);
                 }",
            );
            assert_eq!(render(e), Some(1.0), "{}", error(e));
            let mut w = JSEngineTakeMediaWrites(e);
            while !w.is_null() {
                let next = (*w).next;
                JSEngineFreeMediaWrite(w);
                w = next;
            }
            JSEngineDestroy(e);
        }
    }

    #[test]
    fn a_media_request_past_the_limit_says_so_and_asks_again() {
        unsafe {
            let patch = "for (let i = 0; i < 1025; i++) media(i + '.wav');
                         function process(i, o) { o[0] = media('1024.wav').error ? 1 : 0; }";
            let e = engine(patch);
            assert_eq!(render(e), Some(1.0), "{}", error(e));
            let mut names = [[0i8; types::JSE_MEDIA_NAME_MAX]; 64];
            let mut total = 0;
            loop {
                let n = JSEngineCopyMediaRequests(e, names.as_mut_ptr(), 64) as usize;
                if n == 0 { break; }
                total += n;
            }
            assert_eq!(total, 1024);
            save(e, patch); // the next compile asks for the one that didn't fit, and only that one
            assert_eq!(render(e), Some(0.0), "{}", error(e));
            assert_eq!(JSEngineCopyMediaRequests(e, names.as_mut_ptr(), 64), 1);
            assert_eq!(types::cstr_buf_to_str(&names[0]), "1024.wav");
            JSEngineDestroy(e);
        }
    }

    unsafe fn library_error(e: *mut runtime::JSEngine) -> String {
        let (mut status, mut lib) = ([0i8; 1024], [0i8; 1024]);
        let mut is_err = false;
        JSEngineRepublishStatus(e);
        let null = std::ptr::null_mut();
        JSEngineCopyStatus(e, status.as_mut_ptr(), status.len(), &mut is_err, lib.as_mut_ptr(), lib.len(), null, 0);
        std::ffi::CStr::from_ptr(lib.as_ptr()).to_string_lossy().into_owned()
    }

    #[test]
    fn the_running_library_again_clears_a_refused_ones_error() {
        unsafe {
            for (a, own) in [("const one = 1;", ""), ("throw new Error('its own');", "its own")] {
                let e = engine("function process(i, o) { o[0] = 0.3; }");
                set_library(e, a);
                render(e);
                assert!(library_error(e).contains(own), "{}", library_error(e));
                set_library(e, "const = ;");
                render(e);
                assert!(library_error(e).contains("previous library is still running"), "{}", library_error(e));
                set_library(e, a);
                assert_eq!(render(e), Some(0.3));
                let text = library_error(e);
                if own.is_empty() { assert_eq!(text, ""); } else { assert!(text.contains(own) && !text.contains("previous library"), "{}", text); }
                JSEngineDestroy(e);
            }
        }
    }

    #[test]
    fn a_frozen_scopes_list_doesnt_stop_the_rollback() {
        unsafe {
            let e = engine("const p = param('P', { max: 100 }); function process(i, o) { o[0] = p.value < 50 ? 1 : 2; }");
            set_library(e, "function scopes() { return Object.freeze([]); }");
            assert_eq!(render(e), Some(1.0), "{}", error(e));
            save(e, "function processBlock(i, o) {} function init() { throw new Error('no'); }");
            render(e);
            assert!(error(e).contains("previous version still running"), "{}", error(e));
            JSEngineSetParamValue(e, 0, 100.0);
            assert_eq!(render(e), Some(1.0), "smoothed as before the failed save");
            JSEngineDestroy(e);
        }
    }
}
