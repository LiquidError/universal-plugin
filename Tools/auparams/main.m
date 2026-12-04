//
//  auparams — hosts the registered plug-in through the AUv2 C API, the way Ableton Live and
//  Logic Pro do (AudioComponentInstantiate, kAudioUnitProperty_ParameterList, AUEventListener),
//  and checks that what the plug-in does with its parameters reaches such a host.
//
//  Why it exists: the plug-in replaces its AUParameterTree when a patch declares different
//  parameters. Apple's AUv3-to-AUv2 bridge forwards no "parameter list changed" for that, and
//  from then on drops the plug-in's own parameter changes until the host asks for the list
//  again — so a knob moved in the plug-in's window was never recorded as automation and never
//  learned by Live's Configure. The plug-in therefore follows each replacement with "the
//  preset changed", which Live answers by reading the list again. This host does what Live
//  does (found by reading Live 12's handler for that notification): it reads the list once at
//  load, listens, and on "preset changed" reads the list again. Nothing else.
//
//  auparams [aumu|aumf|aufx] [deaf]
//
//  Loads a patch whose ui() moves its first parameter every 400 ms, shows the view (the UI
//  realm only runs in a visible page) and counts the events that arrive; then loads a patch
//  with other parameters and counts again. `deaf` ignores "preset changed": that shows what
//  the bridge does by itself (the second count is 0). A window appears for ~14 s.
//
//  Last, it sets a parameter the way Live does for a knob at its middle: the plug-in shows
//  every parameter as a position, 0..1, because AudioToolbox keeps the ranges it read first
//  (AUParameterValueFromLinear after a patch change would use the old patch's).
//  It also counts, at load, the parameters Live would list in its device by itself (the rule
//  is in listedByLive): the plug-in's "Parameters exported to the DAW" setting, 16 unless changed (0 =
//  None: nothing listed, Configure by hand). The count must not move when the patch changes.
//  AUPARAMS_VERBOSE=1 prints every event as it arrives. (WebKit slows a covered window's
//  timers to one a second: fewer moves counted, none lost.)
//
#import <Cocoa/Cocoa.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudioKit/CoreAudioKit.h>

static AudioUnit au; static NSWindow *win; static NSViewController *vc; static AUEventListenerRef listener;
static double t0; static BOOL deaf; static int phase, counts[3][3], presetNotes, listNotes, listedAtLoad;
static AudioUnitParameterID ids[256]; static UInt32 idCount;
static double now(void) { return CFAbsoluteTimeGetCurrent() - t0; }
#define P(...) do { printf("%6.2f  ", now()); printf(__VA_ARGS__); printf("\n"); fflush(stdout); } while (0)

static NSString *patch(NSString *a, NSString *b) {
    return [NSString stringWithFormat:@"// auparams\n"
            "const a = param(\"%@\", { min: 0, max: 1, default: 0.5 });\n"
            "const b = param(\"%@\", { min: 20, max: 2000, default: 220, unit: \"Hz\", curve: \"log\" });\n"
            "function process(inputs, outputs) { outputs[0] = outputs[1] = 0; }\n"
            "function ui(root) { let n = 0; clearInterval(state.t); state.t = setInterval(() => { a.value = (n++ %% 10) / 10; }, 400); }\n", a, b];
}

static NSString *readList(void) {   // what Live does at load and on "preset changed"
    UInt32 size = sizeof(ids);
    if (AudioUnitGetProperty(au, kAudioUnitProperty_ParameterList, kAudioUnitScope_Global, 0, ids, &size)) return @"(no list)";
    idCount = size / sizeof(AudioUnitParameterID);
    NSMutableArray *names = [NSMutableArray array];
    for (UInt32 i = 0; i < idCount && i < 3; i++) {
        AudioUnitParameterInfo info = { 0 }; UInt32 s = sizeof(info);
        if (AudioUnitGetProperty(au, kAudioUnitProperty_ParameterInfo, kAudioUnitScope_Global, ids[i], &info, &s)) continue;
        [names addObject:(__bridge NSString *)info.cfNameString ?: @"?"];
        if ((info.flags & kAudioUnitParameterFlag_CFNameRelease) && info.cfNameString) CFRelease(info.cfNameString);
    }
    return [NSString stringWithFormat:@"%u parameters, the first: %@", (unsigned)idCount, [names componentsJoinedByString:@", "]];
}

// Live's own listing when it creates the device (read from Live 12's binary): it counts the
// parameters that are readable, writable, min < max and neither ExpertMode nor NonRealTime,
// and lists them all if there are 1 to 64 (-_PluginAutoPopulateThreshold, default 64).
// Otherwise it lists none and the user has to Configure. It never adds one later.
static int listedByLive(void) {
    int n = 0;
    for (UInt32 i = 0; i < idCount; i++) {
        AudioUnitParameterInfo info = { 0 }; UInt32 s = sizeof(info);
        if (AudioUnitGetProperty(au, kAudioUnitProperty_ParameterInfo, kAudioUnitScope_Global, ids[i], &info, &s)) continue;
        if ((info.flags & kAudioUnitParameterFlag_CFNameRelease) && info.cfNameString) CFRelease(info.cfNameString);
        BOOL usable = (info.flags & kAudioUnitParameterFlag_IsReadable) && (info.flags & kAudioUnitParameterFlag_IsWritable) && info.minValue < info.maxValue;
        if (usable && !(info.flags & (kAudioUnitParameterFlag_ExpertMode | kAudioUnitParameterFlag_NonRealTime))) n++;
    }
    return n;
}

static void loadPatch(NSString *src) {
    CFPropertyListRef info = NULL; UInt32 s = sizeof(info);
    AudioUnitGetProperty(au, kAudioUnitProperty_ClassInfo, kAudioUnitScope_Global, 0, &info, &s);
    NSMutableDictionary *st = [(__bridge_transfer NSDictionary *)info mutableCopy] ?: [NSMutableDictionary dictionary];
    st[@"dspSource"] = src;
    [st removeObjectForKey:@"patchFile"]; [st removeObjectForKey:@"paramDecls"];
    CFPropertyListRef out = (__bridge CFPropertyListRef)st;
    AudioUnitSetProperty(au, kAudioUnitProperty_ClassInfo, kAudioUnitScope_Global, 0, &out, sizeof(out));
}

static OSStatus silence(void *ref, AudioUnitRenderActionFlags *f, const AudioTimeStamp *ts, UInt32 bus, UInt32 frames, AudioBufferList *io) {
    for (UInt32 i = 0; i < io->mNumberBuffers; i++) memset(io->mBuffers[i].mData, 0, io->mBuffers[i].mDataByteSize);
    return noErr;
}

static void after(double seconds, dispatch_block_t block) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)), dispatch_get_main_queue(), block);
}

int main(int argc, char **argv) {
    @autoreleasepool {
        NSString *type = argc > 1 ? @(argv[1]) : @"aumu";
        deaf = argc > 2 && !strcmp(argv[2], "deaf");
        t0 = CFAbsoluteTimeGetCurrent();
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        AudioComponentDescription d = { 0 };
        d.componentType = type.length == 4 ? CFSwapInt32BigToHost(*(const uint32_t *)type.UTF8String) : 'aumu';
        d.componentSubType = 'Unpi'; d.componentManufacturer = 'InSw';
        AudioComponent comp = AudioComponentFindNext(NULL, &d);
        if (!comp) { P("the component is not registered (./build.sh)"); return 2; }
        AudioComponentInstantiate(comp, kAudioComponentInstantiation_LoadOutOfProcess, ^(AudioComponentInstance inst, OSStatus st) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (!inst) { P("instantiate failed: %d", (int)st); exit(2); }
                au = inst;
                P("at load: %s", readList().UTF8String);
                listedAtLoad = listedByLive();
                P("Live would list %d of them by itself%s", listedAtLoad, listedAtLoad ? "" : " (the plug-in's setting is None)");
                AUEventListenerCreateWithDispatchQueue(&listener, 0.05f, 0.05f, dispatch_get_main_queue(), ^(void *obj, const AudioUnitEvent *ev, UInt64 host, AudioUnitParameterValue v) {
                    if (ev->mEventType == kAudioUnitEvent_PropertyChange) {
                        if (ev->mArgument.mProperty.mPropertyID == kAudioUnitProperty_ParameterList) listNotes++;
                        if (ev->mArgument.mProperty.mPropertyID != kAudioUnitProperty_PresentPreset) return;
                        presetNotes++;
                        if (deaf) P("\"preset changed\" (ignored)");
                        else P("\"preset changed\": read the list again: %s", readList().UTF8String);
                        return;
                    }
                    int kind = ev->mEventType == kAudioUnitEvent_BeginParameterChangeGesture ? 0 : ev->mEventType == kAudioUnitEvent_ParameterValueChange ? 1 : 2;
                    counts[phase][kind]++;
                    if (getenv("AUPARAMS_VERBOSE")) P("   %s %.3g", kind == 0 ? "touch" : kind == 1 ? "value" : "release", v);
                });
                for (UInt32 i = 0; i < idCount; i++) {   // the IDs never change: p0…p63
                    AudioUnitEvent ev = { 0 };
                    ev.mArgument.mParameter.mAudioUnit = au; ev.mArgument.mParameter.mParameterID = ids[i];
                    ev.mArgument.mParameter.mScope = kAudioUnitScope_Global;
                    ev.mEventType = kAudioUnitEvent_ParameterValueChange; AUEventListenerAddEventType(listener, NULL, &ev);
                    ev.mEventType = kAudioUnitEvent_BeginParameterChangeGesture; AUEventListenerAddEventType(listener, NULL, &ev);
                    ev.mEventType = kAudioUnitEvent_EndParameterChangeGesture; AUEventListenerAddEventType(listener, NULL, &ev);
                }
                for (NSNumber *prop in @[@(kAudioUnitProperty_PresentPreset), @(kAudioUnitProperty_ParameterList)]) {
                    AudioUnitEvent ev = { 0 };
                    ev.mEventType = kAudioUnitEvent_PropertyChange;
                    ev.mArgument.mProperty.mAudioUnit = au; ev.mArgument.mProperty.mPropertyID = prop.unsignedIntValue;
                    ev.mArgument.mProperty.mScope = kAudioUnitScope_Global;
                    AUEventListenerAddEventType(listener, NULL, &ev);
                }
                if (d.componentType != kAudioUnitType_MusicDevice) {
                    AURenderCallbackStruct cb = { silence, NULL };
                    AudioUnitSetProperty(au, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &cb, sizeof(cb));
                }
                if (AudioUnitInitialize(au)) { P("initialize failed"); exit(2); }

                // Render 512 frames every ~11.6 ms so the engine compiles and runs.
                static dispatch_source_t timer; static float bufL[512], bufR[512]; static Float64 sampleTime;
                timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_queue_create("render", DISPATCH_QUEUE_SERIAL));
                dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, 11610 * NSEC_PER_USEC, NSEC_PER_MSEC);
                dispatch_source_set_event_handler(timer, ^{
                    struct { AudioBufferList l; AudioBuffer second; } abl;
                    abl.l.mNumberBuffers = 2;
                    abl.l.mBuffers[0] = (AudioBuffer){ 1, sizeof(bufL), bufL };
                    abl.l.mBuffers[1] = (AudioBuffer){ 1, sizeof(bufR), bufR };
                    AudioTimeStamp ts = { 0 }; ts.mSampleTime = sampleTime; ts.mFlags = kAudioTimeStampSampleTimeValid;
                    AudioUnitRenderActionFlags flags = 0;
                    AudioUnitRender(au, &flags, &ts, 0, 512, &abl.l);
                    sampleTime += 512;
                });
                dispatch_resume(timer);

                after(1, ^{
                    loadPatch(patch(@"Alpha", @"Beta"));
                    P("loaded a patch with Alpha and Beta");
                    void (^got)(AUViewControllerBase *) = ^(AUViewControllerBase *c) {
                        dispatch_async(dispatch_get_main_queue(), ^{
                            if (!c) { P("no view controller"); exit(3); }
                            vc = c;
                            win = [[NSWindow alloc] initWithContentRect:NSMakeRect(200, 200, 900, 600)
                                                              styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskResizable
                                                                backing:NSBackingStoreBuffered defer:NO];
                            win.title = [NSString stringWithFormat:@"auparams %@", type];
                            c.view.frame = ((NSView *)win.contentView).bounds;
                            c.view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
                            [win.contentView addSubview:c.view];
                            [NSApp activateIgnoringOtherApps:YES];
                            [win makeKeyAndOrderFront:nil];
                        });
                    };
                    AudioUnitSetProperty(au, kAudioUnitProperty_RequestViewController, kAudioUnitScope_Global, 0, &got, sizeof(got));
                });
                after(3, ^{ phase = 1; });   // the view is up: its ui() moves Alpha
                after(7, ^{
                    P("the patch's ui() moved Alpha for 4 s: %d touches, %d values, %d releases reached the host", counts[1][0], counts[1][1], counts[1][2]);
                    phase = 0;
                    loadPatch(patch(@"Gamma", @"Delta"));
                    P("loaded a patch with Gamma and Delta");
                });
                after(9, ^{ phase = 2; });
                after(13, ^{
                    P("the patch's ui() moved Gamma for 4 s: %d touches, %d values, %d releases reached the host", counts[2][0], counts[2][1], counts[2][2]);
                    // A host's knob at its middle. Live turns a knob position into a value with
                    // AUParameterValueFromLinear, which uses the range AudioToolbox read first
                    // (the starting patch's): right only because every range is 0..1.
                    AudioUnitParameter second = { au, ids[1], kAudioUnitScope_Global, 0 };
                    AudioUnitParameterValue sent = AUParameterValueFromLinear(0.5f, &second), v = 0;
                    OSStatus ss = AudioUnitSetParameter(au, ids[1], kAudioUnitScope_Global, 0, sent, 0);
                    AudioUnitGetParameter(au, ids[1], kAudioUnitScope_Global, 0, &v);
                    AudioUnitParameterStringFromValue text = { ids[1], &v, NULL }; UInt32 ts = sizeof(text);
                    AudioUnitGetProperty(au, kAudioUnitProperty_ParameterStringFromValue, kAudioUnitScope_Global, 0, &text, &ts);
                    NSString *shown = (__bridge_transfer NSString *)text.outString ?: @"(no text)";
                    AudioUnitParameterInfo info = { 0 }; UInt32 is = sizeof(info);
                    AudioUnitGetProperty(au, kAudioUnitProperty_ParameterInfo, kAudioUnitScope_Global, ids[1], &info, &is);
                    if ((info.flags & kAudioUnitParameterFlag_CFNameRelease) && info.cfNameString) CFRelease(info.cfNameString);
                    NSString *names = readList();
                    P("a knob at its middle sent %.4g to the second parameter (range %g..%g): it reads %.4g, shown as \"%s\"; the list now: %s",
                      sent, info.minValue, info.maxValue, v, shown.UTF8String, names.UTF8String);
                    BOOL ok = counts[1][0] && counts[1][1] && counts[1][2] && counts[2][0] && counts[2][1] && counts[2][2]
                              && ss == noErr && sent == 0.5f && v == 0.5f && info.minValue == 0 && info.maxValue == 1
                              && [shown isEqualToString:@"200 Hz"]   // the middle of 20..2000 Hz on a log scale
                              && [names containsString:@"Knob 1, Knob 2, Knob 3"]   // never the patch's names: a host keeps the first it reads
                              && (listedAtLoad == 0 || listedAtLoad == 8 || listedAtLoad == 16 || listedAtLoad == 32 || listedAtLoad == 64)
                              && listedByLive() == listedAtLoad;   // the setting's count, whatever the patch
                    P("\"preset changed\" arrived %d times, \"parameter list changed\" %d times", presetNotes, listNotes);
                    printf("%s\n", ok ? "ok: the plug-in's parameter changes reach a host that reads the list once"
                                     : deaf ? "as expected for a deaf host: after the parameters were replaced, nothing arrived"
                                            : "FAIL: the plug-in's parameter changes did not all reach the host");
                    exit(ok || deaf ? 0 : 1);
                });
            });
        });
        [NSApp run];
    }
    return 0;
}
