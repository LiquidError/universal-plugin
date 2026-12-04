//
//  AppDelegate.m
//  UniversalPlugin container app
//

#import "AppDelegate.h"

@interface AppDelegate ()
@property (nonatomic, strong) NSWindow *window;
@end

@implementation AppDelegate

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [self buildMenu];

    const CGFloat W = 600, H = 336;   // wide enough that no bullet wraps
    NSRect frame = NSMakeRect(0, 0, W, H);
    self.window = [[NSWindow alloc]
        initWithContentRect:frame
                  styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                            NSWindowStyleMaskMiniaturizable
                    backing:NSBackingStoreBuffered
                      defer:NO];
    self.window.title = @"Universal Plug-In";

    NSView *content = self.window.contentView;
    NSTextField *title = [NSTextField labelWithString:@"Universal Plug-In"];
    title.font = [NSFont systemFontOfSize:20 weight:NSFontWeightSemibold];
    title.frame = NSMakeRect(92, H - 40, 488, 28);
    [content addSubview:title];

    // The Ink & Switch logo, left of the two lines of text and a little taller than them: a template image (black + alpha), so it follows the
    // appearance; a click opens the lab's site.
    NSImage *logo = [NSImage imageNamed:@"inkandswitch"];
    logo.template = YES;
    NSButton *lab = [NSButton buttonWithImage:logo target:self action:@selector(openInkAndSwitch:)];
    lab.bordered = NO;
    lab.imageScaling = NSImageScaleProportionallyUpOrDown;
    lab.contentTintColor = [NSColor labelColor];
    lab.toolTip = @"Ink & Switch";
    lab.frame = NSMakeRect(20, H - 67, 60, 58);
    [content addSubview:lab];
    // Links in a label work only when it is selectable and allows text attributes.
    NSTextField *by = [NSTextField labelWithAttributedString:
        [self bylineWithFont:[NSFont systemFontOfSize:NSFont.systemFontSize]
                       color:[NSColor secondaryLabelColor]]];
    by.selectable = YES;
    by.allowsEditingTextAttributes = YES;
    by.frame = NSMakeRect(92, H - 62, 488, 20);
    [content addSubview:by];

    NSTextField *label = [NSTextField wrappingLabelWithString:
        @"Launching this app registers the Audio Unit with macOS; you can quit it now. "
        @"If your DAW was open, restart it.\n\n"
        @"In Logic Pro:\n"
        @"  • Instrument slot → AU Instruments → Ink & Switch → Universal Plug-In\n"
        @"  • Instrument slot → AU MIDI-controlled Effects → Ink & Switch → Universal Plug-In\n"
        @"  • Audio FX slot → Ink & Switch → Universal Plug-In\n\n"
        @"In Ableton Live, the browser's Plug-Ins → Audio Units → Ink & Switch:\n"
        @"  • Universal Plug-In: an instrument (drag it onto a MIDI track)\n"
        @"  • Universal Plug-In (audio effect) and (MIDI + audio): audio effects\n"
        @"  • Not there? Turn on Audio Units in Settings → Plug-Ins and click Rescan."];
    label.frame = NSMakeRect(20, 52, W - 40, H - 52 - 82);
    [content addSubview:label];

    NSButton *src = [NSButton buttonWithTitle:@"source and docs" target:self action:@selector(openSource:)];
    [src sizeToFit];
    src.frame = NSMakeRect(W - 16 - NSWidth(src.frame) - 12, 14, NSWidth(src.frame) + 12, 32);   // bottom right
    [content addSubview:src];

    [self.window center];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)buildMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];
    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:appItem];
    NSMenu *appMenu = [[NSMenu alloc] init];
    [appMenu addItemWithTitle:@"About Universal Plug-In" action:@selector(showAbout:) keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"Quit Universal Plug-In"
                       action:@selector(terminate:)
                keyEquivalent:@"q"];
    appItem.submenu = appMenu;
    NSApp.mainMenu = mainMenu;
}

- (void)openSource:(id)sender { [[NSWorkspace sharedWorkspace] openURL:[NSURL URLWithString:@"https://github.com/inkandswitch/universal-plugin"]]; }
- (void)openInkAndSwitch:(id)sender { [[NSWorkspace sharedWorkspace] openURL:[NSURL URLWithString:@"https://www.inkandswitch.com"]]; }

// "by Alex Warth @ Ink & Switch", both names links — the same line as the plug-in's ⓘ pop-up.
- (NSAttributedString *)bylineWithFont:(NSFont *)font color:(NSColor *)color {
    NSDictionary *plain = @{ NSFontAttributeName: font, NSForegroundColorAttributeName: color };
    NSMutableAttributedString *s = [[NSMutableAttributedString alloc] init];
    void (^add)(NSString *, NSString *) = ^(NSString *text, NSString *url) {
        NSMutableDictionary *a = [plain mutableCopy];
        if (url) a[NSLinkAttributeName] = [NSURL URLWithString:url];
        [s appendAttributedString:[[NSAttributedString alloc] initWithString:text attributes:a]];
    };
    add(@"by ", nil);
    add(@"Alex Warth", @"https://alexwarth.github.io/");
    add(@" @ ", nil);
    add(@"Ink & Switch", @"https://www.inkandswitch.com");
    return s;
}

- (void)showAbout:(id)sender {
    NSMutableAttributedString *credits = [[self bylineWithFont:[NSFont systemFontOfSize:11]
                                                         color:[NSColor labelColor]] mutableCopy];
    NSDictionary *small = @{ NSFontAttributeName: [NSFont systemFontOfSize:11] };
    [credits appendAttributedString:[[NSAttributedString alloc] initWithString:@"\n" attributes:small]];
    NSMutableDictionary *link = [small mutableCopy];
    link[NSLinkAttributeName] = [NSURL URLWithString:@"https://github.com/inkandswitch/universal-plugin"];
    [credits appendAttributedString:[[NSAttributedString alloc] initWithString:@"Source & docs" attributes:link]];
    NSMutableParagraphStyle *center = [[NSMutableParagraphStyle alloc] init];
    center.alignment = NSTextAlignmentCenter;
    [credits addAttribute:NSParagraphStyleAttributeName value:center range:NSMakeRange(0, credits.length)];
    [NSApp orderFrontStandardAboutPanelWithOptions:@{ @"Credits": credits }];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    return YES;
}

@end
