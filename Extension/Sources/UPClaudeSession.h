//
//  UPClaudeSession.h
//  UniversalPlugin
//
//  The chat pane's brain: one conversation with Claude (Anthropic Messages
//  API, streamed), the tool loop that lets Claude edit the patch and the
//  library, and the canonical `messages` history. Main thread only. Owns the
//  network; the page only renders (see chat.js) and the audio unit owns the
//  files and the engine — both reached through the host protocol below,
//  implemented by UPAudioUnitViewController.
//
//  Every write Claude makes is applied in the editor as one undoable edit,
//  saved through the same path as ⌘S (so the file is written and the engine
//  compiles), and the tool result carries the engine's verdict, so Claude sees
//  its own compile errors. The key lives in a mode-600 file in the extension's
//  sandbox container (not ~/Music; not the keychain, which re-prompts after
//  every ad-hoc rebuild).
//

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@protocol UPClaudeSessionHost <NSObject>
- (void)claudeEvent:(NSDictionary *)event;                                   // → page __chat(json)
// Page-side edits, done inside the page so nothing interleaves. file: "patch" | "library".
- (void)claudeApply:(NSString *)file code:(NSString *)code completion:(void (^)(NSDictionary *_Nullable r))done;    // {before}
- (void)claudeEdit:(NSString *)file old:(NSString *)old new:(NSString *)new
        completion:(void (^)(NSDictionary *_Nullable r))done;               // {ok, count, before, after}
- (void)claudeCurrentCode:(void (^)(NSString *_Nullable patch, NSString *_Nullable library))done;
- (void)claudeSetBusy:(BOOL)busy;
// Save through the ⌘S path. Returns the main-thread syntax error text, or nil; the file is written either way.
- (nullable NSString *)claudeSavePatch:(NSString *)code;
- (nullable NSString *)claudeSaveLibrary:(NSString *)code;
- (BOOL)claudeEngineAlive;
- (BOOL)claudeLibraryUnchanged:(NSString *)code;
- (BOOL)claudeLibraryEditable;    // NO: a frozen library; writes to it are refused
- (nullable NSString *)claudeSnapshot:(NSString *)file;                       // history/… path, or nil
- (NSDictionary *)claudeFileContext;   // patchName, libraryName, patchNames, libraryNames, kind, format, params, status, libraryError
- (nullable NSString *)claudePatchSourceNamed:(NSString *)name;
- (void)claudePersist:(NSString *)json;                                      // → audioUnit.chatStateJSON
@end

@interface UPClaudeSession : NSObject

- (instancetype)initWithHost:(id<UPClaudeSessionHost>)host restoredState:(nullable NSString *)json;

@property (nonatomic, readonly) BOOL busy;
@property (nonatomic, copy) NSString *model;          // e.g. "claude-opus-5-5"
@property (nonatomic, copy) NSString *effort;         // "low" | "medium" | "high" | "xhigh"
@property (nonatomic, assign) BOOL showThinking;

+ (BOOL)hasAPIKey;
+ (BOOL)storeAPIKey:(nullable NSString *)key;         // nil or empty deletes

- (void)sendPrompt:(NSString *)text;
- (void)stop;
- (void)clear;
- (void)revertFile:(NSString *)file toCode:(NSString *)code;   // when idle; same write path as a tool
- (void)saveSettings;                                          // after the page changed model/effort/thinking

// From the view controller's status poll, right after it pushed __setStatus.
- (void)noteStatus:(NSString *)status isError:(BOOL)isError libraryError:(nullable NSString *)libraryError;
// A file changed on disk while a turn runs (Claude is told with the next tool results).
- (void)noteExternalChange:(NSString *)file;

- (NSDictionary *)stateForPage;      // {hasKey, model, effort, showThinking, busy}
- (NSDictionary *)historyForPage;    // {messages, meta}
- (void)teardown;                    // the URL session retains us; call from dealloc/close

@end

NS_ASSUME_NONNULL_END
