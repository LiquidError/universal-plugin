//
//  uphost — a 60-line AUv3 host for checking how the plug-in's view survives what hosts do
//  to it. Ableton Live hides its plug-in window instead of closing it and hides/detaches the
//  remote view while the window is still up; that used to break the remote-view bridge (a
//  synchronous key-view-loop question to the host mid-hide: ViewBridge asserts in
//  -[NSViewServiceMarshal orderedDrawerAndWindowKeyLoopGroupingViews:], cancels the XPC
//  connection, and Live shows a white window from then on). Logic orders its window out.
//
//  uphost [aumu|aumf|aufx] [hideview|removeview|orderout|restore]
//
//  Shows the registered plug-in's view in a window, after 3 s hides it the chosen way, after
//  5 s shows it again, exits at 12 s. `restore` instead sets the unit's fullState at 3 s with
//  a different dspSource — Live restores a set's state after it has shown the view, which
//  used to leave the page on the old code while the engine ran the new. Tools/uphost/uphost.sh builds it, runs every mode and
//  reads the verdict from the unified log (the assertion, the host's "catastrophic error",
//  and whether WebKit saw the page become visible again).
//
#import <Cocoa/Cocoa.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreAudioKit/CoreAudioKit.h>

static NSWindow *win; static NSViewController *vc; static AVAudioUnit *unit;

int main(int argc, char **argv) {
    @autoreleasepool {
        NSString *type = argc > 1 ? @(argv[1]) : @"aumu";
        NSString *mode = argc > 2 ? @(argv[2]) : @"hideview";
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        AudioComponentDescription d = { 0 };
        d.componentType = type.length == 4 ? CFSwapInt32BigToHost(*(const uint32_t *)type.UTF8String) : 'aumu';
        d.componentSubType = 'Unpi'; d.componentManufacturer = 'InSw';
        [AVAudioUnit instantiateWithComponentDescription:d options:0 completionHandler:^(AVAudioUnit *u, NSError *e) {
            if (!u) { NSLog(@"uphost: instantiate failed: %@", e); exit(2); }
            unit = u;
            [u.AUAudioUnit requestViewControllerWithCompletionHandler:^(NSViewController *c) {
                if (!c) { NSLog(@"uphost: no view controller"); exit(3); }
                vc = c;
                win = [[NSWindow alloc] initWithContentRect:NSMakeRect(200, 200, 900, 600)
                                                  styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable
                                                    backing:NSBackingStoreBuffered defer:NO];
                win.title = [NSString stringWithFormat:@"uphost %@ %@", type, mode];
                win.contentView = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 900, 600)];
                c.view.frame = win.contentView.bounds;
                c.view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
                [win.contentView addSubview:c.view];
                [NSApp activateIgnoringOtherApps:YES];
                [win makeKeyAndOrderFront:nil];
                NSLog(@"uphost: shown");
                BOOL hold = [mode isEqualToString:@"hold"];   // just keep the view up (UPHOST_SECONDS, 60)
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                    if (hold) return;
                    if ([mode isEqualToString:@"restore"]) {
                        NSMutableDictionary *st = [u.AUAudioUnit.fullState mutableCopy] ?: [NSMutableDictionary dictionary];
                        st[@"dspSource"] = @"// uphost: restored after the view was shown\nfunction process(inputs, outputs) { outputs[0] = outputs[1] = 0; }\n";
                        [st removeObjectForKey:@"patchFile"];
                        u.AUAudioUnit.fullState = st;
                        NSLog(@"uphost: restored a state with new code");
                        return;
                    }
                    NSLog(@"uphost: hiding (%@)", mode);
                    if ([mode isEqualToString:@"hideview"]) c.view.hidden = YES;            // Live
                    else if ([mode isEqualToString:@"removeview"]) [c.view removeFromSuperview];
                    else [win orderOut:nil];                                                // Logic
                });
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                    if (hold || [mode isEqualToString:@"restore"]) return;
                    NSLog(@"uphost: showing again");
                    if ([mode isEqualToString:@"hideview"]) c.view.hidden = NO;
                    else if ([mode isEqualToString:@"removeview"]) [win.contentView addSubview:c.view];
                    [win makeKeyAndOrderFront:nil];
                });
                double secs = hold ? (getenv("UPHOST_SECONDS") ? atof(getenv("UPHOST_SECONDS")) : 60) : 12;
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(secs * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                    NSLog(@"uphost: done"); exit(0);
                });
            }];
        }];
        [NSApp run];
    }
    return 0;
}
