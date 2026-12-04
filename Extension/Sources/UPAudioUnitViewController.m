//
//  UPAudioUnitViewController.m
//  UniversalPlugin
//

#import "UPAudioUnitViewController.h"
#import "UPAudioUnit.h"
#import "UPClaudeSession.h"
#import <WebKit/WebKit.h>
#import <os/log.h>

// Keyboard diagnostics. Typing in the editor died three times with a blinking caret before
// the cause was found (see UPWebView below); these lines say where keys stop: at AppKit (no
// keyDown here), at WebKit (keyDown here, no keySeen from the page), or in the page.
//   /usr/bin/log show --last 1h --predicate 'subsystem == "com.inkandswitch.UniversalPlugin"'
// The bounce itself shows up under the ViewBridge and SkyLight:RemoteViewEvent subsystems.
static os_log_t UPFilesLog(void) {
    static os_log_t l; static dispatch_once_t once;
    dispatch_once(&once, ^{ l = os_log_create("com.inkandswitch.UniversalPlugin", "files"); });
    return l;
}
// The patch-UI panel's decisions (ui-host.js: frame built, patch sent, shown/hidden, height).
static os_log_t UPUILog(void) {
    static os_log_t l; static dispatch_once_t once;
    dispatch_once(&once, ^{ l = os_log_create("com.inkandswitch.UniversalPlugin", "ui"); });
    return l;
}
static os_log_t UPKeyLog(void) {
    static os_log_t l; static dispatch_once_t once;
    dispatch_once(&once, ^{ l = os_log_create("com.inkandswitch.UniversalPlugin", "keys"); });
    return l;
}

#pragma mark - Weak message-handler proxy (avoids WKUserContentController retain cycle)

@interface UPWeakScriptHandler : NSObject <WKScriptMessageHandler>
@property (nonatomic, weak) id<WKScriptMessageHandler> target;
@end

@implementation UPWeakScriptHandler
- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    [self.target userContentController:userContentController
               didReceiveScriptMessage:message];
}
@end

#pragma mark - Web view that insists on keyboard focus

// Inside Logic the plug-in view lives in a remote-view window. Keyboard focus
// can get stranded there (e.g. after Musical Typing has been open), so claim
// first responder explicitly whenever the user clicks and whenever we appear.
@interface UPWebView : WKWebView
@end

@implementation UPWebView {
    // The last key-down WebKit was given, by the fields that survive the remote-view bridge.
    NSTimeInterval _lastKeyTime;
    unsigned short _lastKeyCode;
    NSEventModifierFlags _lastKeyMods;
}
- (BOOL)acceptsFirstResponder { return YES; }

// A key the page doesn't handle must not leave this view. WebKit re-sends an unhandled
// key-down through -[NSApplication sendEvent:] so the responder chain can have it
// (WebViewImpl::doneWithKeyEvent). In a remote-view service that re-send goes upstream
// to the host's window; Logic doesn't want it either and hands it back to us as a *new*
// NSEvent, which WebKit can't tell from a fresh key, so the page sees it again, declines
// again, and the event ping-pongs between Logic and the extension at the bridge's round-
// trip rate (~60 Hz) until the key is released — after which the bridge's event table is
// corrupt and every later key is dropped before it reaches any view, until Logic is
// restarted. Seen 2026-10-20 with ⌃' and ⌃[ held in the editor (150 bounces in 2.5 s,
// `ViewBridge: unable to obtain original event` on each), and most likely the two earlier
// "typing dead with a blinking caret" episodes. So: the first arrival of a key-down goes to
// WebKit; any later arrival of the same event (same timestamp, key and modifiers — the
// bounce keeps them) is swallowed here, and the loop never starts.
- (BOOL)isBouncedKey:(NSEvent *)event {
    return event.type == NSEventTypeKeyDown && event.timestamp == _lastKeyTime &&
           event.keyCode == _lastKeyCode && event.modifierFlags == _lastKeyMods;
}
- (void)rememberKey:(NSEvent *)event {
    _lastKeyTime = event.timestamp; _lastKeyCode = event.keyCode; _lastKeyMods = event.modifierFlags;
}
// A click always re-takes the keyboard. Our view sits in the host's window through a
// remote-view bridge: the host can move its keyboard focus elsewhere (Logic does, after
// some of its own window updates) without our hosting window hearing of it. Then WebKit
// still thinks it is focused — the caret blinks — while every key goes to the host, and
// a plain makeFirstResponder: is a no-op because we already *are* first responder here.
// Cycling through nil makes the bridge assert it to the host again (seen 2026-09-30:
// typing dead in the editor and the chat with a blinking caret, clicks not helping).
- (void)mouseDown:(NSEvent *)event {
    os_log(UPKeyLog(), "mouseDown: firstResponder==self %d, window key %d, app keyWindow==window %d, app active %d",
           self.window.firstResponder == self, self.window.isKeyWindow, NSApp.keyWindow == self.window, NSApp.isActive);
    if (self.window.firstResponder == self) [self.window makeFirstResponder:nil];
    [self.window makeFirstResponder:self];
    [super mouseDown:event];
}
- (void)keyDown:(NSEvent *)event {
    if ([self isBouncedKey:event]) {
        os_log(UPKeyLog(), "keyDown: swallowed a bounced key (keyCode %d, mods %lx)", event.keyCode, (unsigned long)event.modifierFlags);
        return;
    }
    os_log(UPKeyLog(), "keyDown: keyCode %d, mods %lx, t %.3f, window key %d", event.keyCode, (unsigned long)event.modifierFlags, event.timestamp, self.window.isKeyWindow);
    [self rememberKey:event];
    [super keyDown:event];
}
// The key-view walk ends here. Hiding a view makes AppKit look for the next valid key
// view from the last first responder; in a remote-view service that walk crosses the
// bridge to the host with a synchronous message, which is fatal while the host is
// mid-hide (see viewWillDisappear). Tab never leaves the editor anyway: CodeMirror owns it.
- (NSView *)nextValidKeyView { return nil; }
- (NSView *)previousValidKeyView { return nil; }
- (BOOL)becomeFirstResponder { os_log(UPKeyLog(), "becomeFirstResponder"); return [super becomeFirstResponder]; }
- (BOOL)resignFirstResponder { os_log(UPKeyLog(), "resignFirstResponder"); return [super resignFirstResponder]; }

// While the editor has the keyboard, command-key shortcuts belong to it (⌘S
// save, ⌘F find, ⌘/ comment, ⌘Z undo…). WebKit forwards the event to the page
// but doesn't claim it synchronously, so the host's menu would fire too. Claim
// everything except ⌘Q.
//
// Copy/cut/paste are special: in a web view they are not key events but
// responder actions normally sent by the app's Edit menu (paste: → the
// WebContent process → the DOM "paste" event CodeMirror listens for). That
// menu is the host's and we just swallowed its shortcut, so send the actions
// ourselves.
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    if (self.window.firstResponder == self) {
        if ([self isBouncedKey:event]) {
            os_log(UPKeyLog(), "performKeyEquivalent: swallowed a bounced key (keyCode %d, mods %lx)", event.keyCode, (unsigned long)event.modifierFlags);
            return YES;
        }
        NSEventModifierFlags mods = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
        if (mods == NSEventModifierFlagCommand) {
            NSString *key = event.charactersIgnoringModifiers.lowercaseString;
            SEL action = NULL;
            if ([key isEqualToString:@"c"]) action = @selector(copy:);
            else if ([key isEqualToString:@"v"]) action = @selector(paste:);
            else if ([key isEqualToString:@"x"]) action = @selector(cut:);
            if (action && [self respondsToSelector:action]) {
                [NSApp sendAction:action to:self from:self];
                return YES;
            }
        }
    }
    BOOL handled = [super performKeyEquivalent:event];
    if (self.window.firstResponder != self) return handled;
    if (handled) [self rememberKey:event];   // WebKit took it: the page gets one look, no more
    NSEventModifierFlags mods = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    if (!(mods & NSEventModifierFlagCommand)) return handled;
    if ((mods & ~(NSEventModifierFlagShift | NSEventModifierFlagCommand)) == 0 &&
        [event.charactersIgnoringModifiers.lowercaseString isEqualToString:@"q"]) {
        return handled;   // let the host quit
    }
    return YES;
}
@end

#pragma mark - View controller

@interface UPAudioUnitViewController () <WKScriptMessageHandler, UPClaudeSessionHost, NSWindowDelegate>
@property (nonatomic, strong) UPAudioUnit *audioUnit;
// "Pop out": the same web view moved into a window of our own (any size, any
// aspect ratio — Logic only offers 4:3 for AUv3 views), with a placeholder left
// in Logic's window to bring it back.
@property (nonatomic, strong) NSWindow *popWindow;
@property (nonatomic, strong) NSButton *placeholder;
@property (nonatomic, assign) NSSize sizeBeforePopOut;   // the view's size to ask for again on the way back
@property (nonatomic, strong) UPClaudeSession *claude;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) NSTimer *statusTimer;
@property (nonatomic, strong) NSTimer *liveTimer;     // 60 Hz: what the UI mirrors (params, probes)
@property (nonatomic, assign) BOOL pageReady;
@property (nonatomic, assign) NSUInteger lastDeclsGeneration;
@property (nonatomic, strong) NSMutableArray<NSString *> *pendingHostLog;
// The last status pushed, so a main-thread syntax error can be shown next to the
// other file's state without waiting for the engine.
@property (nonatomic, copy) NSString *lastStatus;
@property (nonatomic, assign) BOOL lastIsError;
@property (nonatomic, copy) NSString *lastLibraryError;
@property (nonatomic, assign) BOOL engineAlive;
@property (nonatomic, assign) BOOL engineAlivePushed;   // the page assumes alive until told
@property (nonatomic, assign) BOOL pingPending;           // page watchdog: an evaluateJavaScript that hasn't answered
@property (nonatomic, assign) NSTimeInterval pingSentAt;
@end

static NSString *const kPopOutDefaultsKey = @"UniversalPlugin.popOut";   // the editor lives in its own window
static NSString *const kThemeDefaultsKey = @"UniversalPlugin.theme";     // auto / dark / light, for every instance
// The view's size when the host asks for ours (Live; Logic's "0x0" configuration). 984x672
// = 820x560 grown 20% (it felt cramped in Live).
static const NSSize kDefaultViewSize = { 984, 672 };

@implementation UPAudioUnitViewController {
    float _lastValues[JSE_MAX_PARAMS];
    BOOL _haveLastValues;
    float _lastProbes[JSE_MAX_PROBES];
}

#pragma mark AUAudioUnitFactory

- (AUAudioUnit *)createAudioUnitWithComponentDescription:(AudioComponentDescription)desc
                                                   error:(NSError **)error {
    self.audioUnit = [[UPAudioUnit alloc] initWithComponentDescription:desc
                                                               options:0
                                                                 error:error];
    __weak typeof(self) weakSelf = self;
    self.audioUnit.viewSizeHandler = ^(CGSize size) {
        typeof(self) strongSelf = weakSelf;
        if (!strongSelf) return;
        if (size.width >= 320 && size.height >= 200) {
            strongSelf.preferredContentSize = NSMakeSize(size.width, size.height);
        }
    };
    self.audioUnit.hostLogHandler = ^(NSString *line) {
        [weakSelf hostLog:line];
    };
    self.audioUnit.linkedSourceChangedHandler = ^(NSString *source) {
        typeof(self) strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.pageReady) return;
        [strongSelf callPageFunction:@"__setCode" withString:source andFlag:@YES];   // YES = from file
        [strongSelf.claude noteExternalChange:@"patch"];
    };
    self.audioUnit.sourceRestoredHandler = ^(NSString *source) {
        typeof(self) strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.pageReady) return;   // a page that isn't up yet asks for the code at ready
        os_log(UPFilesLog(), "restored state: pushing %lu bytes of code to the page", (unsigned long)source.length);
        [strongSelf callPageFunction:@"__setCode" withString:source andFlag:@YES];   // YES = not an edit: replace, undoable
        [strongSelf pushPatchFiles];
        [strongSelf.claude noteExternalChange:@"patch"];
    };
    self.audioUnit.patchListChangedHandler = ^{
        [weakSelf pushPatchFiles];
    };
    self.audioUnit.libraryChangedHandler = ^(NSString *source) {
        typeof(self) strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.pageReady) return;
        [strongSelf callPageFunction:@"__setLibraryCode" withString:source andFlag:@YES];
        [strongSelf pushLibraryFiles];
        [strongSelf pushPatchFiles];   // its examples and starters
        [strongSelf.claude noteExternalChange:@"library"];
    };
    self.audioUnit.libraryListChangedHandler = ^{
        [weakSelf pushLibraryFiles];
        [weakSelf pushPatchFiles];
    };
    self.audioUnit.mediaChangedHandler = ^(NSArray<NSString *> *names, NSArray<NSString *> *changed) {
        typeof(self) strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.pageReady) return;
        [strongSelf pushMediaFiles];
        for (NSString *n in changed) [strongSelf callPageFunction:@"__mediaChanged" withString:n andFlag:nil];
    };
    dispatch_async(dispatch_get_main_queue(), ^{
        [self pushCurrentCodeToEditor];
    });
    return self.audioUnit;
}

#pragma mark View lifecycle

- (void)loadView {
    NSView *root = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, kDefaultViewSize.width, kDefaultViewSize.height)];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    UPWeakScriptHandler *proxy = [[UPWeakScriptHandler alloc] init];
    proxy.target = self;
    [config.userContentController addScriptMessageHandler:proxy name:@"bridge"];

    self.webView = [[UPWebView alloc] initWithFrame:root.bounds configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
#if DEBUG
    // Safari → Develop → UniversalPluginExtension → index.html gives a full
    // inspector/console for the editor page while it runs inside the host.
    if ([self.webView respondsToSelector:@selector(setInspectable:)]) {
        self.webView.inspectable = YES;
    }
#endif
    [root addSubview:self.webView];

    NSBundle *bundle = [NSBundle bundleForClass:[UPAudioUnitViewController class]];
    NSURL *indexURL = [bundle URLForResource:@"index" withExtension:@"html"];
    if (indexURL) {
        [self.webView loadFileURL:indexURL
          allowingReadAccessToURL:indexURL.URLByDeletingLastPathComponent];
    }

    self.view = root;
    self.preferredContentSize = kDefaultViewSize;
}

- (void)viewWillAppear {
    [super viewWillAppear];
    __weak typeof(self) weakSelf = self;
    self.statusTimer =
        [NSTimer scheduledTimerWithTimeInterval:0.05 repeats:YES block:^(NSTimer *t) {
            [weakSelf pollStatus];
        }];
    // What the UI mirrors — parameter values and probes — on its own timer at the
    // display's rate: a cursor riding a waveform or a knob following automation at
    // 20 Hz looks like a slideshow. A tick is two memcmps when nothing changed.
    self.liveTimer =
        [NSTimer scheduledTimerWithTimeInterval:1.0 / 60 repeats:YES block:^(NSTimer *t) {
            [weakSelf pushLiveState];
        }];
    self.liveTimer.tolerance = 0.002;
}

- (void)viewDidAppear {
    [super viewDidAppear];
    [self.view.window makeFirstResponder:self.webView];
    NSSize b = self.view.bounds.size;
    [self hostLog:[NSString stringWithFormat:@"[view] %gx%g", b.width, b.height]];
    // Come back the way the user left it.
    if ([[NSUserDefaults standardUserDefaults] boolForKey:kPopOutDefaultsKey] && !self.popWindow) [self popOut];
}

// Pending host log lines are buffered until the page is ready.
- (void)hostLog:(NSString *)line {
    if (!self.pendingHostLog) self.pendingHostLog = [NSMutableArray array];
    [self.pendingHostLog addObject:line];
    [self flushHostLog];
}

- (void)flushHostLog {
    if (!self.pageReady || self.pendingHostLog.count == 0) return;
    NSString *text = [[self.pendingHostLog componentsJoinedByString:@"\n"] stringByAppendingString:@"\n"];
    [self.pendingHostLog removeAllObjects];
    [self callPageFunction:@"__appendLog" withString:text andFlag:nil];
}

- (void)viewWillDisappear {
    // Ableton Live hides its plug-in window instead of closing it ("windowShouldClose:
    // prevented close"), and hides or detaches the remote view while the window is still
    // up. The CoreAudioKit view service then hides our view (-[AUAudioUnitViewService
    // viewDidDisappear] → -[NSView _setHidden:]), which we hear as this call, and right
    // after it AppKit repairs the window's key view path: -[NSView nextValidKeyView] on our
    // web view (last first responder), -[NSWindow _findKeyLoopGroupingViewFollowing…],
    // -[NSViewServiceMarshal orderedDrawerAndWindowKeyLoopGroupingViews:] — a synchronous
    // question to the host while the host's message is still being handled. ViewBridge
    // asserts, cancels the XPC connection, Live's AUAudioUnitRemoteViewController can't
    // recover ("cannot react to catastrophic errors"), and every later opening of that
    // window is white. Logic orders its window out instead, which never asks. (Traced
    // with lldb in a tiny host, 2026-10-30; the same bug blanks JUCE AUv3s in Live 12.)
    // Two things keep the walk from starting: no view of ours is first responder or the
    // window's initial first responder when the hide happens, and UPWebView's key-view
    // walk ends at itself (UPWebView, above).
    NSWindow *w = self.view.window;
    if ([w.firstResponder isKindOfClass:[NSView class]] && [(NSView *)w.firstResponder isDescendantOf:self.view]) {
        [w makeFirstResponder:nil];
    }
    w.initialFirstResponder = nil;
    [self popIn];         // our own window goes with Logic's
    [self.statusTimer invalidate];
    self.statusTimer = nil;
    [self.liveTimer invalidate];
    self.liveTimer = nil;
    [self.claude stop];   // a turn can't continue without the page
    [super viewWillDisappear];
}

#pragma mark Pop out

- (void)popOut {
    if (self.popWindow) { [self popIn]; return; }
    NSWindow *w = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1200, 800)
                                              styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                                         NSWindowStyleMaskResizable | NSWindowStyleMaskMiniaturizable)
                                                backing:NSBackingStoreBuffered defer:NO];
    w.title = @"Universal Plug-In";
    w.releasedWhenClosed = NO;
    w.delegate = self;
    // Levels don't order us against the host: the window server draws our window but doesn't
    // treat it as on-screen (we are not an activatable app), so it stays under the host's
    // plug-in window. Floating at least keeps it above the host's main window. Untested
    // remedy: NSApplicationActivationPolicyRegular while popped out.
    w.level = NSFloatingWindowLevel;
    w.hidesOnDeactivate = NO;
    w.minSize = NSMakeSize(480, 320);
    [w setFrameAutosaveName:@"UniversalPlugInEditor"];
    [self.webView removeFromSuperview];
    self.webView.frame = w.contentView.bounds;
    [w.contentView addSubview:self.webView];

    // What stays in the host's window: one compact button, so the window can be tiny.
    NSButton *b = [NSButton buttonWithTitle:@"Bring the editor back" target:self action:@selector(popInByUser)];
    b.bezelStyle = NSBezelStyleRounded;
    b.toolTip = @"The editor is in its own window (\xE2\x87\xA7\xE2\x8C\x98J, or close that window, also brings it back)";
    [b sizeToFit];
    NSRect vb = self.view.bounds;
    b.frame = NSMakeRect(NSMidX(vb) - b.frame.size.width / 2, NSMidY(vb) - b.frame.size.height / 2, b.frame.size.width, b.frame.size.height);
    b.autoresizingMask = NSViewMinXMargin | NSViewMaxXMargin | NSViewMinYMargin | NSViewMaxYMargin;
    [self.view addSubview:b];
    self.placeholder = b;
    self.popWindow = w;
    // Ask the host for a small window (4:3, like Logic's sizes) so it stays out of the way.
    // Hosts that size AUv3 views themselves ignore this (Logic: drag its window smaller).
    self.sizeBeforePopOut = self.view.bounds.size;
    self.preferredContentSize = NSMakeSize(320, 240);

    if (!w.frameAutosaveName.length || NSIsEmptyRect(w.frame)) [w center];
    [w makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [w makeFirstResponder:self.webView];
    [w orderFrontRegardless];
    [[NSUserDefaults standardUserDefaults] setBool:YES forKey:kPopOutDefaultsKey];
    [self callPageFunction:@"__setPoppedOut" arguments:@[@YES]];
    [self hostLog:[NSString stringWithFormat:@"[view] in its own window at level %ld (\xE2\x87\xA7\xE2\x8C\x98J or close it to come back)", (long)w.level]];
}

// The user brought it back (button, ⇧⌘J, closing the window): remember that.
- (void)popInByUser {
    [[NSUserDefaults standardUserDefaults] setBool:NO forKey:kPopOutDefaultsKey];
    [self popIn];
}

- (void)popIn {
    NSWindow *w = self.popWindow;
    if (!w) return;
    self.popWindow = nil;
    w.delegate = nil;
    [self.webView removeFromSuperview];
    self.webView.frame = self.view.bounds;
    [self.view addSubview:self.webView];
    [self.placeholder removeFromSuperview];
    self.placeholder = nil;
    NSSize back = self.sizeBeforePopOut;   // and the host's window grows back, where it listens
    self.preferredContentSize = (back.width >= 480 && back.height >= 320) ? back : kDefaultViewSize;
    [w orderOut:nil];
    [self.view.window makeFirstResponder:self.webView];
    [self callPageFunction:@"__setPoppedOut" arguments:@[@NO]];
    [self hostLog:@"[view] back in the host's window"];
}

- (void)windowWillClose:(NSNotification *)note {
    if (note.object == self.popWindow) [self popInByUser];
}

- (void)dealloc {
    [self.claude teardown];
}

#pragma mark Page <-> native bridge

// An ObjC exception here would take the host down with us (it happened once:
// a missing method). Catch, report in the page, carry on.
- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    @try {
        [self handleScriptMessage:message];
    } @catch (NSException *ex) {
        NSLog(@"UniversalPlugin: exception in bridge handler: %@", ex);
        [self hostLog:[NSString stringWithFormat:@"[bridge] %@: %@", ex.name, ex.reason]];
        if (self.claude.busy) [self.claude stop];
    }
}

- (void)handleScriptMessage:(WKScriptMessage *)message {
    NSDictionary *body = [message.body isKindOfClass:[NSDictionary class]] ? message.body : nil;
    NSString *type = body[@"type"];

    if ([type isEqualToString:@"ready"]) {
        self.pageReady = YES;
        self.engineAlivePushed = NO;   // a (re)loaded page starts out assuming alive
        [self pushCurrentCodeToEditor];
        [self callPageFunction:@"__setLibraryCode" withString:self.audioUnit.librarySource andFlag:nil];
        [self pushParamDecls];
        [self pushPatchFiles];
        [self pushLibraryFiles];
        [self pushMediaFiles];
        [self flushHostLog];
        [self.audioUnit republishStatus];
        NSString *ver = [[NSBundle bundleForClass:[UPAudioUnitViewController class]] objectForInfoDictionaryKey:@"CFBundleShortVersionString"];
        [self callPageFunction:@"__setVersion" withString:ver ?: @"" andFlag:nil];
        NSString *theme = [[NSUserDefaults standardUserDefaults] stringForKey:kThemeDefaultsKey];
        [self callPageFunction:@"__setThemePref" withString:theme ?: @"auto" andFlag:nil];
        [self pushListedParameters];
        [self pushUISources];
        memset(_lastProbes, 0, sizeof(_lastProbes));
        if (!self.claude) self.claude = [[UPClaudeSession alloc] initWithHost:self restoredState:self.audioUnit.chatStateJSON];
        [self claudeEvent:[self.claude stateForPage]];
        [self claudeEvent:[self.claude historyForPage]];
    } else if ([type isEqualToString:@"chat"]) {
        NSString *text = body[@"text"];
        if ([text isKindOfClass:[NSString class]] && self.claude) {
            [self applyChatSettings:body];
            [self.claude sendPrompt:text];
        }
    } else if ([type isEqualToString:@"chatSettings"]) {
        [self applyChatSettings:body];
        [self.claude saveSettings];
    } else if ([type isEqualToString:@"openURL"]) {
        NSString *u = body[@"url"];
        if ([u isKindOfClass:[NSString class]] && [u hasPrefix:@"https://"]) [[NSWorkspace sharedWorkspace] openURL:[NSURL URLWithString:u]];
    } else if ([type isEqualToString:@"setTheme"]) {   // the about sheet's Theme: remembered for every instance
        NSString *t = body[@"theme"];
        if ([t isEqualToString:@"dark"] || [t isEqualToString:@"light"]) [[NSUserDefaults standardUserDefaults] setObject:t forKey:kThemeDefaultsKey];
        else [[NSUserDefaults standardUserDefaults] removeObjectForKey:kThemeDefaultsKey];
    } else if ([type isEqualToString:@"setListedParameters"]) {   // the about sheet's "Parameters exported to the DAW": for instances made from now on
        NSNumber *n = body[@"count"];
        if ([n isKindOfClass:[NSNumber class]] && n.integerValue >= 0) UPAudioUnit.listedParameterCount = (NSUInteger)n.integerValue;
        [self pushListedParameters];
    } else if ([type isEqualToString:@"popOut"]) {
        if (self.popWindow) [self popInByUser]; else [self popOut];
    } else if ([type isEqualToString:@"chatStop"]) {
        [self.claude stop];
    } else if ([type isEqualToString:@"chatClear"]) {
        [self.claude clear];
    } else if ([type isEqualToString:@"chatSetKey"]) {
        NSString *key = [body[@"key"] isKindOfClass:[NSString class]] ? body[@"key"] : @"";
        [UPClaudeSession storeAPIKey:key];
        if (self.claude) [self claudeEvent:[self.claude stateForPage]];
    } else if ([type isEqualToString:@"chatRevert"]) {
        NSString *file = body[@"file"], *code = body[@"code"];
        if ([file isKindOfClass:[NSString class]] && [code isKindOfClass:[NSString class]]) [self.claude revertFile:file toCode:code];
    } else if ([type isEqualToString:@"chatVersions"]) {
        NSString *file = [body[@"file"] isKindOfClass:[NSString class]] ? body[@"file"] : @"patch";
        [self claudeEvent:@{ @"ev": @"versions", @"file": file, @"names": [self.audioUnit versionsOfFile:file] }];
    } else if ([type isEqualToString:@"chatLoadVersion"]) {
        NSString *file = body[@"file"], *name = body[@"name"];
        if ([file isKindOfClass:[NSString class]] && [name isKindOfClass:[NSString class]]) {
            NSString *src = [self.audioUnit versionSource:name ofFile:file];
            if (src) {
                [self claudeSnapshot:file];   // the current text is a version too
                __weak typeof(self) weakSelf = self;
                [self claudeApply:file code:src completion:^(NSDictionary *r) {
                    typeof(self) strongSelf = weakSelf;
                    if (!strongSelf) return;
                    if ([file isEqualToString:@"library"]) [strongSelf saveLibraryFromPage:src reload:NO];
                    else [strongSelf savePatchFromPage:src reset:NO reload:NO];
                    [strongSelf hostLog:[NSString stringWithFormat:@"[files] loaded version %@ of the %@", name, file]];
                }];
            }
        }
    } else if ([type isEqualToString:@"selectLibrary"]) {   // the menu: {id}; the library handler tells the page
        NSString *ident = body[@"id"];
        if ([ident isKindOfClass:[NSString class]]) [self.audioUnit selectLibraryId:ident];
        [self pushLibraryFiles];
    } else if ([type isEqualToString:@"newLibrary"] || [type isEqualToString:@"copyLibrary"]) {   // {name}
        NSString *name = [UPLibraries cleanName:body[@"name"]];
        BOOL copy = [type isEqualToString:@"copyLibrary"];
        if (!name || !(copy ? [self.audioUnit copyLibraryNamed:name] : [self.audioUnit createLibraryNamed:name]))
            [self hostLog:@"[files] could not make the library (a name of 1 to 60 characters, please)"];
        [self pushLibraryFiles];
    } else if ([type isEqualToString:@"renameLibrary"]) {   // {id, name}
        NSString *ident = body[@"id"], *name = [UPLibraries cleanName:body[@"name"]];
        if (!name || ![ident isKindOfClass:[NSString class]] || ![self.audioUnit renameLibrary:ident to:name])
            [self hostLog:@"[files] could not rename the library"];
        [self pushLibraryFiles];
    } else if ([type isEqualToString:@"revealLibrary"]) {
        UPResolvedLibrary *lib = self.audioUnit.library;
        if (lib) [[NSWorkspace sharedWorkspace] activateFileViewerSelectingURLs:@[lib.codeURL]];
    } else if ([type isEqualToString:@"saveLibrary"]) {
        NSString *code = body[@"code"];
        if ([code isKindOfClass:[NSString class]]) {
            BOOL reload = [body[@"reload"] isKindOfClass:[NSNumber class]] && [body[@"reload"] boolValue];
            [self saveLibraryFromPage:code reload:reload];
        }
    } else if ([type isEqualToString:@"linkPatch"]) {
        NSString *name = body[@"name"];
        if ([name isKindOfClass:[NSString class]]) {
            NSString *src = [self.audioUnit linkPatchNamed:name];
            if (src) [self callPageFunction:@"__setCode" withString:src andFlag:@YES];
            [self pushPatchFiles];
        }
    } else if ([type isEqualToString:@"newPatch"]) {
        // A new patch starts from one of the plug-in's starting points (kind: synth, sound or
        // effect), not from the code that was showing; it is a different patch,
        // so the engine switches to it the way a link does (fresh state, knobs at defaults).
        NSString *name = body[@"name"];
        if ([name isKindOfClass:[NSString class]]) {
            if (![name hasSuffix:@".js"]) name = [name stringByAppendingString:@".js"];
            NSString *kind = [body[@"kind"] isKindOfClass:[NSString class]] ? body[@"kind"] : nil;
            NSString *code = [self.audioUnit newPatchSourceNamed:name kind:kind];
            if (!code) {
                [self hostLog:[NSString stringWithFormat:@"[files] the library %@ has no %@ starter", self.audioUnit.library.name, kind ?: @""]];
            } else if ([self.audioUnit createPatchNamed:name source:code]) {
                NSString *src = [self.audioUnit linkPatchNamed:name];
                if (src) [self callPageFunction:@"__setCode" withString:src andFlag:@YES];
            } else {
                [self hostLog:[NSString stringWithFormat:@"[files] could not create patches/%@ (bad name, or it exists — pick it from the menu instead)", name]];
            }
            [self pushPatchFiles];
        }
    } else if ([type isEqualToString:@"savePatchToFile"]) {
        // {name, code}: the code in the editor (an example, a project's own patch) becomes
        // patches/<name>.js, linked from now on, and runs as a plain Save would (state kept):
        // it is the same patch, now in a file.
        NSString *name = body[@"name"], *code = body[@"code"];
        if ([name isKindOfClass:[NSString class]] && [code isKindOfClass:[NSString class]]) {
            if (![name hasSuffix:@".js"]) name = [name stringByAppendingString:@".js"];
            if ([self.audioUnit createPatchNamed:name source:code]) [self savePatchFromPage:code reset:NO reload:NO];
            else [self hostLog:[NSString stringWithFormat:@"[files] could not save to patches/%@ (bad name, or it exists \xE2\x80\x94 pick another name)", name]];
            [self pushPatchFiles];
        }
    } else if ([type isEqualToString:@"deletePatch"]) {
        NSString *name = body[@"name"];
        if ([name isKindOfClass:[NSString class]]) { [self.audioUnit deletePatchNamed:name]; [self pushPatchFiles]; }
    } else if ([type isEqualToString:@"deleteLibrary"]) {   // {id}; yours only
        NSString *ident = body[@"id"];
        if ([ident isKindOfClass:[NSString class]]) [self.audioUnit deleteLibraryId:ident];
        [self pushLibraryFiles];
    } else if ([type isEqualToString:@"unlinkPatch"]) {
        [self.audioUnit unlinkPatch];
        [self pushPatchFiles];
    } else if ([type isEqualToString:@"loadExample"]) {
        // An example is a different patch, and it runs the moment it is picked,
        // like a file from the same menu: unlink (so Save can't overwrite the
        // user's file), switch the engine to it (fresh state, parameters at
        // their defaults) and put it in the editor as one undoable edit.
        // `library` (an id) = an example of another library: the instance switches to that
        // library first (the patch menu lists every library's examples).
        NSString *name = body[@"name"];
        NSString *lib = [body[@"library"] isKindOfClass:[NSString class]] ? body[@"library"] : nil;
        NSString *code = [name isKindOfClass:[NSString class]] ? [self.audioUnit exampleSourceNamed:name inLibrary:lib] : nil;
        if (code) {
            // An example is its library's: the instance runs on it, and the code says so.
            code = [self.audioUnit sourceByStamping:code];
            [self.audioUnit unlinkPatch];
            [self.audioUnit switchToSourceCode:code];
            [self callPageFunction:@"__replaceCode" withString:code andFlag:nil];
        }
        [self pushPatchFiles];
    } else if ([type isEqualToString:@"mediaGet"]) {
        NSString *name = body[@"name"];
        if ([name isKindOfClass:[NSString class]] && name.length) {
            __weak typeof(self) weakSelf = self;
            [self.audioUnit mediaDataNamed:name completion:^(NSDictionary *info) {
                NSData *json = [NSJSONSerialization dataWithJSONObject:info options:0 error:nil];
                if (json) [weakSelf callPageFunction:@"__setMedia" withString:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] andFlag:nil];
            }];
        }
    } else if ([type isEqualToString:@"mediaWrite"]) {
        NSString *name = body[@"name"]; NSArray *chans = body[@"channels"];
        if ([name isKindOfClass:[NSString class]] && [chans isKindOfClass:[NSArray class]])
            [self.audioUnit writeMediaNamed:name channelsBase64:chans sampleRate:[body[@"sampleRate"] doubleValue]];
    } else if ([type isEqualToString:@"uiTrace"]) {
        NSString *text = [body[@"text"] isKindOfClass:[NSString class]] ? body[@"text"] : @"";
        os_log(UPUILog(), "%{public}@", text);
    } else if ([type isEqualToString:@"keySeen"]) {
        os_log(UPKeyLog(), "page saw a key");
    } else if ([type isEqualToString:@"resize"]) {
        // Kept for hosts that honor preferredContentSize changes after creation
        // (Logic doesn't: it sizes AUv3 views through view configurations).
        NSNumber *w = body[@"width"], *h = body[@"height"];
        if ([w isKindOfClass:[NSNumber class]] && [h isKindOfClass:[NSNumber class]]) {
            self.preferredContentSize = NSMakeSize(MAX(320, MIN(4000, w.doubleValue)),
                                                   MAX(200, MIN(3000, h.doubleValue)));
        }
    } else if ([type isEqualToString:@"midi"]) {   // the patch's UI (keyboard widget) playing
        NSNumber *s = body[@"status"], *d1 = body[@"d1"], *d2 = body[@"d2"];
        if ([s isKindOfClass:[NSNumber class]] && [d1 isKindOfClass:[NSNumber class]] && [d2 isKindOfClass:[NSNumber class]]) {
            NSInteger st = s.integerValue;
            if (st >= 0x80 && st <= 0xEF) [self.audioUnit queueMIDIStatus:(uint8_t)st data1:(uint8_t)MAX(0, MIN(127, d1.integerValue)) data2:(uint8_t)MAX(0, MIN(127, d2.integerValue))];
        }
    } else if ([type isEqualToString:@"setParam"]) {
        NSNumber *index = body[@"index"], *value = body[@"value"];
        NSString *gesture = [body[@"gesture"] isKindOfClass:[NSString class]] ? body[@"gesture"] : nil;
        if ([index isKindOfClass:[NSNumber class]] && [value isKindOfClass:[NSNumber class]]) {
            [self.audioUnit setParamValue:value.floatValue atIndex:index.unsignedIntegerValue gesture:gesture];
        }
    } else if ([type isEqualToString:@"save"]) {
        NSString *code = body[@"code"];
        if ([code isKindOfClass:[NSString class]]) {
            BOOL reset = [body[@"reset"] isKindOfClass:[NSNumber class]] && [body[@"reset"] boolValue];
            BOOL reload = [body[@"reload"] isKindOfClass:[NSNumber class]] && [body[@"reload"] boolValue];
            [self savePatchFromPage:code reset:reset reload:reload];
        }
    }
}

// The one save path for the page's Save/Restart/Reload and for Claude's tools.
// Parses here first (instant, independent of the host rendering) and pushes a
// syntax error to the page; the engine's own check is the backstop (external
// edits skip this). Reset first so the fresh context and the new source are
// picked up in the same render call. Returns the syntax error text, or nil.
- (NSString *)savePatchFromPage:(NSString *)code reset:(BOOL)reset reload:(BOOL)reload {
    if (reset) [self.audioUnit resetState];
    if (reload) self.audioUnit.resetParamsOnNextSave = YES;
    NSString *err = [self.audioUnit syntaxErrorInSource:code];
    if (err) {
        self.lastStatus = err; self.lastIsError = YES;
        [self callPageFunction:@"__setStatus" arguments:@[err, @YES, self.lastLibraryError ?: @""]];
    }
    [self.audioUnit saveSourceCode:code];   // written and queued either way; the engine agrees when it runs
    return err;
}

- (NSString *)saveLibraryFromPage:(NSString *)code reload:(BOOL)reload {
    UPResolvedLibrary *lib = self.audioUnit.library;
    if (lib && !lib.editable) return [NSString stringWithFormat:@"%@ is frozen: it can't be changed (Make my own copy makes one you can)", lib.name];
    NSString *err = [self.audioUnit syntaxErrorInLibrary:code];
    if (err) {
        self.lastLibraryError = err;
        [self callPageFunction:@"__setStatus" arguments:@[self.lastStatus ?: @"", @(self.lastIsError), err]];
    }
    [self.audioUnit saveLibrarySource:code reload:reload];   // the file is written either way
    return err;
}

- (void)applyChatSettings:(NSDictionary *)body {
    if (!self.claude) return;
    if ([body[@"model"] isKindOfClass:[NSString class]] && [body[@"model"] length]) self.claude.model = body[@"model"];
    if ([body[@"effort"] isKindOfClass:[NSString class]] && [body[@"effort"] length]) self.claude.effort = body[@"effort"];
    if ([body[@"showThinking"] isKindOfClass:[NSNumber class]]) self.claude.showThinking = [body[@"showThinking"] boolValue];
}

#pragma mark UPClaudeSessionHost

- (void)claudeEvent:(NSDictionary *)event {
    NSData *json = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
    if (!json) return;
    [self callPageFunction:@"__chat" withString:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] andFlag:nil];
}

// Run a page function with JSON-encoded arguments and hand back its (JSON-able) return value.
- (void)evalPage:(NSString *)fn arguments:(NSArray *)args completion:(void (^)(id))done {
    NSData *json = [NSJSONSerialization dataWithJSONObject:args options:0 error:nil];
    if (!json) { done(nil); return; }
    NSString *arr = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    [self.webView evaluateJavaScript:[NSString stringWithFormat:@"%@.apply(null, %@)", fn, arr]
                   completionHandler:^(id result, NSError *error) { done(error ? nil : result); }];
}

- (void)claudeApply:(NSString *)file code:(NSString *)code completion:(void (^)(NSDictionary *))done {
    [self evalPage:@"__chatApply" arguments:@[file, code] completion:^(id r) { done([r isKindOfClass:[NSDictionary class]] ? r : nil); }];
}
- (void)claudeEdit:(NSString *)file old:(NSString *)old new:(NSString *)new completion:(void (^)(NSDictionary *))done {
    [self evalPage:@"__chatEdit" arguments:@[file, old, new] completion:^(id r) { done([r isKindOfClass:[NSDictionary class]] ? r : @{ @"ok": @NO, @"count": @0 }); }];
}
- (void)claudeCurrentCode:(void (^)(NSString *, NSString *))done {
    [self.webView evaluateJavaScript:@"[__chatGetCode('patch'), __chatGetCode('library')]" completionHandler:^(id r, NSError *error) {
        NSArray *a = [r isKindOfClass:[NSArray class]] && [r count] == 2 ? r : nil;
        done(a ? a[0] : self.audioUnit.sourceCode, a ? a[1] : self.audioUnit.librarySource);
    }];
}
- (void)claudeSetBusy:(BOOL)busy { [self callPageFunction:@"__chatSetBusy" arguments:@[@(busy)]]; }
- (NSString *)claudeSavePatch:(NSString *)code { return [self savePatchFromPage:code reset:NO reload:NO]; }
- (NSString *)claudeSaveLibrary:(NSString *)code { return [self saveLibraryFromPage:code reload:NO]; }
- (BOOL)claudeEngineAlive { return [self.audioUnit secondsSinceLastRender] < 0.5; }
- (BOOL)claudeLibraryUnchanged:(NSString *)code { return [self.audioUnit isLibraryUnchanged:code]; }
- (BOOL)claudeLibraryEditable { return self.audioUnit.library.editable; }
- (NSString *)claudeSnapshot:(NSString *)file {
    return [file isEqualToString:@"library"] ? [self.audioUnit snapshotLibrary] : [self.audioUnit snapshotLinkedPatch];
}
- (NSDictionary *)claudeFileContext {
    UPAudioUnit *au = self.audioUnit;
    return @{ @"patchName": au.linkedPatch ? [@"patches/" stringByAppendingString:au.linkedPatch] : @"(not linked to a file)",
              @"libraryName": [self libraryDescription],
              @"patchNames": au.patchNames, @"libraryNames": [au.libraryListing valueForKey:@"name"],
              @"kind": au.componentKind, @"format": au.formatDescription,
              @"params": au.paramDeclsJSON.length > 2 ? au.paramDeclsJSON : @"none",
              @"status": self.lastStatus ?: @"(none yet)", @"libraryError": self.lastLibraryError ?: @"" };
}
// "My library (yours, editable)" / "Default (frozen version 3d2199d3b1d6 — shipped with …)".
- (NSString *)libraryDescription {
    UPResolvedLibrary *lib = self.audioUnit.library;
    if (!lib) return @"(none)";
    if (lib.editable) return [NSString stringWithFormat:@"%@ (%@, editable)", lib.name, lib.yours ? @"yours" : @"the default, editable in this development build"];
    return [NSString stringWithFormat:@"%@ (frozen version %@%@: read-only; to change it, the user makes their own copy)", lib.name,
            lib.ref.fingerprint ?: @"?", lib.origin ? [@" \u2014 " stringByAppendingString:lib.origin] : @""];
}
- (NSString *)claudePatchSourceNamed:(NSString *)name { return [self.audioUnit patchSourceNamed:name]; }
- (void)claudePersist:(NSString *)json { self.audioUnit.chatStateJSON = json; }

- (void)pushCurrentCodeToEditor {
    if (!self.pageReady || !self.audioUnit) return;
    NSString *code = self.audioUnit.sourceCode ?: @"";
    [self callPageFunction:@"__setCode" withString:code andFlag:nil];
}

// The about sheet's "Parameters exported to the DAW": the choice for new instances, and what this one was made with.
- (void)pushListedParameters {
    [self callPageFunction:@"__setListedParameters" arguments:@[@(UPAudioUnit.listedParameterCount), @(self.audioUnit.listedParameters)]];
}

- (void)pushPatchFiles {
    UPAudioUnit *au = self.audioUnit;
    if (!au || !self.pageReady) return;
    // A Debug build links examples like files (Save writes examples/x.js, an external edit
    // reloads): that is how the bundled examples are developed. A Release build loads them
    // unlinked, so a user's Save can't change them.
#if DEBUG
    BOOL examplesLinked = YES;
#else
    BOOL examplesLinked = NO;
#endif
    NSDictionary *info = @{ @"files": au.patchNames,
                            @"examples": au.examples,
                            @"otherExamples": au.otherExamples,
                            @"examplesLinked": @(examplesLinked),
                            // which of New's synth / sound / effect can work here: the instrument
                            // has no audio input, the audio effect gets no MIDI from the host
                            @"component": au.componentDescription.componentType == kAudioUnitType_Effect ? @"aufx"
                                        : au.componentDescription.componentType == kAudioUnitType_MusicEffect ? @"aumf" : @"aumu",
                            @"starters": au.starterKinds,
                            @"linked": au.linkedPatch ?: [NSNull null],
                            @"folder": au.folderPath ?: [NSNull null] };
    NSData *json = [NSJSONSerialization dataWithJSONObject:info options:0 error:nil];
    if (!json) return;
    [self callPageFunction:@"__setPatchFiles"
                withString:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]
                   andFlag:nil];
}

// The UI realm (an iframe in the page) runs runtime.js + ui-runtime.js + the library + the
// patch; the page can't read bundle files itself, so they come from here.
- (void)pushUISources {
    NSBundle *b = [NSBundle bundleForClass:[UPAudioUnitViewController class]];
    NSString *rt = [NSString stringWithContentsOfURL:[b URLForResource:@"runtime" withExtension:@"js"] encoding:NSUTF8StringEncoding error:nil] ?: @"";
    NSString *ui = [NSString stringWithContentsOfURL:[b URLForResource:@"ui-runtime" withExtension:@"js"] encoding:NSUTF8StringEncoding error:nil] ?: @"";
    UPAudioUnit *au = self.audioUnit;
    NSDictionary *info = @{ @"runtime": rt, @"uiRuntime": ui, @"sampleRate": @(au.sampleRate),
                            @"numInputs": @(au.inputChannels), @"numOutputs": @(au.outputChannels) };
    NSData *json = [NSJSONSerialization dataWithJSONObject:info options:0 error:nil];
    if (json) [self callPageFunction:@"__setUISources" withString:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] andFlag:nil];
}

- (void)pushLiveState {
    if (!self.pageReady) return;
    if (self.audioUnit.paramDeclsGeneration != self.lastDeclsGeneration) [self pushParamDecls];   // before values
    [self pushParamValuesIfChanged];
    [self pushProbesIfChanged];
}

- (void)pushProbesIfChanged {
    static float cur[JSE_MAX_PROBES];   // 64 KB: not on the stack (main thread only)
    [self.audioUnit copyProbeValues:cur];
    for (uint32_t i = 0; i < JSE_MAX_PROBES; i++) if (!isfinite(cur[i])) cur[i] = 0;
    if (memcmp(cur, _lastProbes, sizeof(cur)) == 0) return;
    // Only what changed, as runs [[offset, [values…]], …] (gaps under 32 slots are
    // bridged): a waveform being recorded moves a few bins per tick, not 16k floats.
    NSMutableArray *runs = [NSMutableArray array];
    uint32_t i = 0;
    while (i < JSE_MAX_PROBES) {
        if (cur[i] == _lastProbes[i]) { i++; continue; }
        uint32_t start = i, end = i + 1;
        for (uint32_t j = i + 1; j < JSE_MAX_PROBES && j - end < 32; j++) if (cur[j] != _lastProbes[j]) end = j + 1;
        NSMutableArray *vals = [NSMutableArray arrayWithCapacity:end - start];
        for (uint32_t k = start; k < end; k++) [vals addObject:@(cur[k])];
        [runs addObject:@[@(start), vals]];
        i = end;
    }
    memcpy(_lastProbes, cur, sizeof(cur));
    NSData *json = [NSJSONSerialization dataWithJSONObject:runs options:0 error:nil];
    if (json) [self callPageFunction:@"__setProbes" withString:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] andFlag:nil];
}

// The page runs in WebKit's own process: an infinite loop in a patch's ui() hangs it, not
// us. Ping it; if nothing comes back for a while, reload the page (it re-syncs on `ready`).
- (void)pingPage {
    NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
    if (self.pingPending) {
        if (now - self.pingSentAt > 4.0) {
            self.pingPending = NO;
            self.pageReady = NO;
            [self.webView reload];
            [self hostLog:@"[view] the page stopped answering (an infinite loop in ui()?) \xE2\x80\x94 reloaded it"];
        }
        return;
    }
    if (now - self.pingSentAt < 1.0) return;
    self.pingPending = YES; self.pingSentAt = now;
    __weak typeof(self) weakSelf = self;
    [self.webView evaluateJavaScript:@"1" completionHandler:^(id r, NSError *e) { weakSelf.pingPending = NO; }];
}

- (void)pushMediaFiles {
    if (!self.pageReady) return;
    NSData *json = [NSJSONSerialization dataWithJSONObject:self.audioUnit.mediaNames options:0 error:nil];
    if (json) [self callPageFunction:@"__setMediaFiles" withString:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] andFlag:nil];
}

- (void)pushLibraryFiles {
    UPAudioUnit *au = self.audioUnit;
    if (!au || !self.pageReady) return;
    UPResolvedLibrary *lib = au.library;
    NSDictionary *current = lib ? @{ @"id": lib.ref.ident, @"fp": lib.ref.fingerprint ?: [NSNull null], @"name": lib.name,
                                     @"yours": @(lib.yours), @"editable": @(lib.editable),
                                     @"origin": lib.origin ?: [NSNull null], @"note": lib.note ?: [NSNull null] }
                                : (id)[NSNull null];
    NSDictionary *info = @{ @"libraries": au.libraryListing,
                            @"current": current,
                            @"stamp": au.libraryStampLine,
                            @"folder": au.folderPath ?: [NSNull null] };
    NSData *json = [NSJSONSerialization dataWithJSONObject:info options:0 error:nil];
    if (!json) return;
    [self callPageFunction:@"__setLibraryFiles"
                withString:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]
                   andFlag:nil];
}

- (void)pushParamDecls {
    UPAudioUnit *au = self.audioUnit;
    if (!au || !self.pageReady) return;
    self.lastDeclsGeneration = au.paramDeclsGeneration;
    [self callPageFunction:@"__setParamDecls" withString:au.paramDeclsJSON andFlag:nil];
    _haveLastValues = NO;   // force a values push
}

- (void)pushParamValuesIfChanged {
    UPAudioUnit *au = self.audioUnit;
    float values[JSE_MAX_PARAMS];
    [au copyParamValues:values];
    if (_haveLastValues && memcmp(values, _lastValues, sizeof(values)) == 0) return;
    memcpy(_lastValues, values, sizeof(values));
    _haveLastValues = YES;
    NSMutableArray *arr = [NSMutableArray arrayWithCapacity:JSE_MAX_PARAMS];
    for (uint32_t i = 0; i < JSE_MAX_PARAMS; i++) [arr addObject:@(values[i])];
    NSData *json = [NSJSONSerialization dataWithJSONObject:arr options:0 error:nil];
    if (!json) return;
    [self callPageFunction:@"__setParamValues"
                withString:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]
                   andFlag:nil];
}

- (void)pollStatus {
    UPAudioUnit *au = self.audioUnit;
    if (!au || !self.pageReady) return;
    NSString *status = nil, *library = nil, *log = nil;
    BOOL isError = NO;
    if ([au copyStatus:&status isError:&isError library:&library log:&log]) {
        if (status.length) {
            self.lastStatus = status; self.lastIsError = isError; self.lastLibraryError = library ?: @"";
            [self callPageFunction:@"__setStatus" arguments:@[status, @(isError), library ?: @""]];
            [self.claude noteStatus:status isError:isError libraryError:library];
        }
        if (log) {
            [self callPageFunction:@"__appendLog" withString:log andFlag:nil];
        }
    }
    [self pingPage];

    // Is the host calling us at all? (Switched off, or the track not rendering.)
    BOOL alive = [au secondsSinceLastRender] < 0.5;
    if (alive != self.engineAlive || !self.engineAlivePushed) {
        self.engineAlive = alive;
        self.engineAlivePushed = YES;
        [self callPageFunction:@"__setEngineAlive" arguments:@[@(alive)]];
    }

    // DSP load, twice a second, only when it moved.
    static NSTimeInterval lastLoadPush = 0;
    static int lastRecentPct = -1, lastPeakPct = -1;
    NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
    if (now - lastLoadPush > 0.5) {
        lastLoadPush = now;
        float recent = 0, peak = 0;
        [au getLoad:&recent peak:&peak];
        int r = (int)lroundf(recent * 100), p = (int)lroundf(peak * 100);
        if (r != lastRecentPct || p != lastPeakPct) {
            lastRecentPct = r; lastPeakPct = p;
            [self callPageFunction:@"__setLoad" withString:[NSString stringWithFormat:@"%d %d", r, p] andFlag:nil];
        }
    }
}

// Any JSON-encodable arguments: __fn.apply(null, [...])
// Every call into the page goes through these two. WKWebView is main-thread only and
// WebKit crashes the process for a call from anywhere else (seen 2026-10-01: a file-write
// completion on the media queue), so a call from another thread is hopped to main here.
- (void)callPageFunction:(NSString *)fn arguments:(NSArray *)args {
    if (!NSThread.isMainThread) { dispatch_async(dispatch_get_main_queue(), ^{ [self callPageFunction:fn arguments:args]; }); return; }
    NSData *json = [NSJSONSerialization dataWithJSONObject:args options:0 error:nil];
    if (!json) return;
    NSString *arr = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    [self.webView evaluateJavaScript:[NSString stringWithFormat:@"%@.apply(null, %@);", fn, arr] completionHandler:^(id result, NSError *error) {
        if (error) os_log(UPUILog(), "page call %{public}@ failed: %{public}@", fn,
                          error.userInfo[@"WKJavaScriptExceptionMessage"] ?: error.localizedDescription);
    }];
}

// Safely marshal an arbitrary string (and optional bool) into a page call
// via JSON escaping: __fn(["…"][0], true)
- (void)callPageFunction:(NSString *)fn withString:(NSString *)str andFlag:(NSNumber *)flag {
    if (!NSThread.isMainThread) { dispatch_async(dispatch_get_main_queue(), ^{ [self callPageFunction:fn withString:str andFlag:flag]; }); return; }
    NSData *json = [NSJSONSerialization dataWithJSONObject:@[str ?: @""] options:0 error:nil];
    if (!json) return;
    NSString *arr = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    NSString *call;
    if (flag != nil) {
        call = [NSString stringWithFormat:@"%@(%@[0], %@);", fn, arr,
                flag.boolValue ? @"true" : @"false"];
    } else {
        call = [NSString stringWithFormat:@"%@(%@[0]);", fn, arr];
    }
    [self.webView evaluateJavaScript:call completionHandler:^(id result, NSError *error) {
        // A page function that throws (or is missing) shows up here and nowhere else:
        // WebKit hides the details of errors in file:// scripts from the page itself.
        if (error) os_log(UPUILog(), "page call %{public}@ failed: %{public}@", fn,
                          error.userInfo[@"WKJavaScriptExceptionMessage"] ?: error.localizedDescription);
    }];
}

@end
