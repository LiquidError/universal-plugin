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

    #[test]
    fn value_set_during_a_compile() {
        unsafe {
            // Each save compiles for a second and says when it has begun; the host sets slot 0 to 5000 then.
            let busy = "media('begun'); const t = Date.now(); while (Date.now() - t < 1000); function process(i, o) {}";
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
                let host = std::thread::spawn(move || {
                    let e = shared as *mut runtime::JSEngine;
                    let mut asked = [[0i8; types::JSE_MEDIA_NAME_MAX]; 1];
                    while JSEngineCopyMediaRequests(e, asked.as_mut_ptr(), 1) == 0 {
                        std::thread::sleep(std::time::Duration::from_millis(1));
                    }
                    JSEngineSetParamValue(e, 0, 5000.0);
                });
                render(e);
                host.join().unwrap();
                assert_eq!(error(e), "");
                assert_eq!(JSEngineGetParamValue(e, 0), want, "{}", decl);
                changed = false;
                assert!(JSEngineCopyParamDecls(e, decls.as_mut_ptr(), &mut changed));
                assert!(changed, "{}", decl);
                JSEngineDestroy(e);
            }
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
}
