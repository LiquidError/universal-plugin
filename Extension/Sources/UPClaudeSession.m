//
//  UPClaudeSession.m
//  UniversalPlugin
//

#import "UPClaudeSession.h"

static NSString *const kAPIURL = @"https://api.anthropic.com/v1/messages";
static NSString *const kAPIVersion = @"2023-06-01";
static NSString *const kDefaultModel = @"claude-opus-5-5";

// The page's menu names four models; a chat saved with an older one moves to its successor
// (anything else unknown, to the default). The menu and this list change together.
static NSString *UPCurrentModel(NSString *model) {
    NSArray *current = @[@"claude-haiku-5-5", @"claude-sonnet-5-5", @"claude-opus-5-5", @"claude-fable-5-2"];
    if ([current containsObject:model]) return model;
    if ([model hasPrefix:@"claude-haiku"]) return @"claude-haiku-5-5";
    if ([model hasPrefix:@"claude-sonnet"]) return @"claude-sonnet-5-5";
    if ([model hasPrefix:@"claude-fable"] || [model hasPrefix:@"claude-mythos"]) return @"claude-fable-5-2";
    return kDefaultModel;
}
static const NSUInteger kMaxRounds = 12;             // tool rounds per user turn
static const NSUInteger kMaxAttempts = 3;            // retries of one request
static const NSUInteger kMaxPersistBytes = 200 * 1024;
static const NSUInteger kMaxRequestBytes = 150 * 1024;
static const NSUInteger kMaxRequestTurns = 12;
static const NSTimeInterval kStatusTimeout = 1.5;
static NSString *const kContextPrefix = @"<context>";   // marks the hidden first block of a user turn

typedef NS_ENUM(NSInteger, UPClaudeState) {
    UPClaudeIdle, UPClaudeRequesting, UPClaudeRetryWait, UPClaudeRunningTools, UPClaudeWaitingForStatus
};

static NSString *UPJSON(id obj) {
    NSData *d = [NSJSONSerialization dataWithJSONObject:obj options:NSJSONWritingSortedKeys error:nil];
    return d ? [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] : @"null";
}
static NSDictionary *UPCache(void) { return @{ @"type": @"ephemeral" }; }

@interface UPClaudeSession () <NSURLSessionDataDelegate>
@end

@implementation UPClaudeSession {
    __weak id<UPClaudeSessionHost> _host;
    NSURLSession *_urlSession;
    NSURLSessionDataTask *_task;
    UPClaudeState _state;
    NSMutableArray<NSDictionary *> *_messages;                  // the API history, verbatim
    NSMutableDictionary<NSString *, NSDictionary *> *_meta;     // tool_use id → {file, ok, status, snapshotPath}
    NSString *_guide, *_runtime;

    // one streamed response
    NSMutableData *_buf;
    NSInteger _httpStatus;
    NSMutableData *_errorBody;
    NSString *_retryAfter;
    NSMutableArray<NSMutableDictionary *> *_blocks;
    NSMutableDictionary<NSNumber *, NSMutableString *> *_partials;
    NSString *_stopReason;
    NSDictionary *_stopDetails;
    NSMutableDictionary *_usage;
    NSString *_modelUsed;
    BOOL _rendered;           // something reached the page for this request (no silent retry after that)
    BOOL _gotMessageStop;

    // one user turn
    NSUInteger _turnStart;    // _messages.count before the turn's prompt; rollback point
    NSUInteger _rounds;
    NSUInteger _attempt;
    NSTimer *_retryTimer;
    NSMutableSet<NSString *> *_droppedFields;     // request fields this API rejected; sent without them from then on
    NSMutableArray<NSString *> *_externalChanges;

    void (^_pendingStatus)(NSString *_Nullable status, BOOL isError, NSString *_Nullable lib);
    NSTimer *_statusTimer;
}

#pragma mark - API key (a file in the extension's own container)

+ (NSString *)keyPath {
    return [[NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/UniversalPlugin"]
            stringByAppendingPathComponent:@"anthropic-api-key"];
}
+ (NSString *)apiKey {
    NSString *k = [NSString stringWithContentsOfFile:[self keyPath] encoding:NSUTF8StringEncoding error:nil];
    k = [k stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    return k.length ? k : nil;
}
+ (BOOL)hasAPIKey { return [self apiKey] != nil; }
+ (BOOL)storeAPIKey:(NSString *)key {
    NSString *path = [self keyPath];
    NSFileManager *fm = [NSFileManager defaultManager];
    key = [key stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (!key.length) { [fm removeItemAtPath:path error:nil]; return YES; }
    [fm createDirectoryAtPath:path.stringByDeletingLastPathComponent withIntermediateDirectories:YES
                   attributes:@{ NSFilePosixPermissions: @0700 } error:nil];
    return [fm createFileAtPath:path contents:[key dataUsingEncoding:NSUTF8StringEncoding]
                     attributes:@{ NSFilePosixPermissions: @0600 }];
}

#pragma mark - Lifecycle

- (instancetype)initWithHost:(id<UPClaudeSessionHost>)host restoredState:(NSString *)json {
    self = [super init];
    if (!self) return nil;
    _host = host;
    _messages = [NSMutableArray array];
    _meta = [NSMutableDictionary dictionary];
    _droppedFields = [NSMutableSet set];
    _externalChanges = [NSMutableArray array];
    _model = kDefaultModel; _effort = @"high"; _showThinking = YES;

    NSBundle *b = [NSBundle bundleForClass:[UPClaudeSession class]];
    _guide = [NSString stringWithContentsOfURL:[b URLForResource:@"claude-guide" withExtension:@"md"] encoding:NSUTF8StringEncoding error:nil] ?: @"";
    _runtime = [NSString stringWithContentsOfURL:[b URLForResource:@"runtime" withExtension:@"js"] encoding:NSUTF8StringEncoding error:nil] ?: @"";

    if (json.length) {
        NSDictionary *st = [NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
        if ([st isKindOfClass:[NSDictionary class]]) {
            if ([st[@"model"] isKindOfClass:[NSString class]]) _model = UPCurrentModel(st[@"model"]);
            if ([st[@"effort"] isKindOfClass:[NSString class]]) _effort = st[@"effort"];
            // v1 states carry the old default (off) whether or not anyone chose it; on since v2.
            if ([st[@"v"] integerValue] >= 2 && [st[@"showThinking"] isKindOfClass:[NSNumber class]]) _showThinking = [st[@"showThinking"] boolValue];
            if ([st[@"messages"] isKindOfClass:[NSArray class]]) [_messages addObjectsFromArray:st[@"messages"]];
            if ([st[@"meta"] isKindOfClass:[NSDictionary class]]) [_meta addEntriesFromDictionary:st[@"meta"]];
        }
    }
    NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    cfg.timeoutIntervalForRequest = 120;     // idle gap; the API pings
    cfg.timeoutIntervalForResource = 1800;
    _urlSession = [NSURLSession sessionWithConfiguration:cfg delegate:self delegateQueue:[NSOperationQueue mainQueue]];
    return self;
}

- (void)teardown {
    [self stop];
    [_urlSession invalidateAndCancel];
    _urlSession = nil;
}

- (BOOL)busy { return _state != UPClaudeIdle; }

- (void)emit:(NSDictionary *)event { [_host claudeEvent:event]; }

- (NSDictionary *)stateForPage {
    return @{ @"ev": @"state", @"hasKey": @([UPClaudeSession hasAPIKey]), @"model": _model, @"effort": _effort,
              @"showThinking": @(_showThinking), @"busy": @(self.busy) };
}
- (NSDictionary *)historyForPage { return @{ @"ev": @"history", @"messages": _messages, @"meta": _meta }; }

- (void)saveSettings { [self persist]; }

#pragma mark - A user turn

- (void)sendPrompt:(NSString *)text {
    if (_state != UPClaudeIdle || !text.length) return;
    if (![UPClaudeSession hasAPIKey]) {
        [self emit:@{ @"ev": @"error", @"message": @"No API key yet \xE2\x80\x94 enter one under the gear.", @"needsKey": @YES }];
        return;
    }
    __weak typeof(self) ws = self;
    [_host claudeCurrentCode:^(NSString *patch, NSString *library) {
        typeof(self) s = ws;
        if (!s || s->_state != UPClaudeIdle) return;
        NSDictionary *ctx = [s->_host claudeFileContext];
        NSString *snapshot = [s contextBlockWithPatch:patch library:library ctx:ctx];
        s->_turnStart = s->_messages.count;
        [s->_messages addObject:@{ @"role": @"user", @"content": @[
            @{ @"type": @"text", @"text": snapshot },
            @{ @"type": @"text", @"text": text } ] }];
        s->_rounds = 0; s->_attempt = 0;
        [s->_externalChanges removeAllObjects];
        [s->_host claudeSetBusy:YES];
        [s emit:@{ @"ev": @"turnStart" }];
        [s startRequest];
    }];
}

#pragma mark - The request

- (NSArray *)toolDefinitions {
    NSDictionary *code = @{ @"type": @"string", @"description": @"The complete file contents." };
    BOOL eager = ![_droppedFields containsObject:@"eager_input_streaming"];
    NSMutableDictionary *(^tool)(NSString *, NSString *, NSDictionary *, NSArray *) = ^(NSString *name, NSString *desc, NSDictionary *props, NSArray *req) {
        return [@{ @"name": name, @"description": desc,
                   @"input_schema": @{ @"type": @"object", @"properties": props, @"required": req, @"additionalProperties": @NO } } mutableCopy];
    };
    NSMutableDictionary *wp = tool(@"write_patch",
        @"Replace the whole patch with new code. It is saved and compiled immediately and the user hears it; the result reports the compile status — read it and fix errors. Prefer edit_file for small changes.",
        @{ @"code": code }, @[@"code"]);
    NSMutableDictionary *wl = tool(@"write_library",
        @"Replace the whole library.js of the library this patch uses (the code every patch on it can use). Saving it restarts the patch from scratch (fresh state; knobs kept) and affects every patch on this library. Only when the user asks for library changes, and only a library that is theirs: a read-only one (the default, one they received) is refused.",
        @{ @"code": code }, @[@"code"]);
    NSMutableDictionary *ed = tool(@"edit_file",
        @"Replace exactly one occurrence of `old` with `new` in the patch or the library. Fails (nothing changed) if `old` matches zero or several times, so include enough surrounding lines to be unique. The file is saved and compiled immediately; the result reports the compile status.",
        @{ @"file": @{ @"type": @"string", @"enum": @[@"patch", @"library"] },
           @"old": @{ @"type": @"string", @"description": @"Exact text to replace, verbatim from the file." },
           @"new": @{ @"type": @"string" } }, @[@"file", @"old", @"new"]);
    if (eager) { wp[@"eager_input_streaming"] = @YES; wl[@"eager_input_streaming"] = @YES; ed[@"eager_input_streaming"] = @YES; }
    NSMutableDictionary *rp = tool(@"read_patch",
        @"Read another patch file from the user's patches/ folder (see list_patches). Does not change what is running.",
        @{ @"name": @{ @"type": @"string", @"description": @"e.g. \"pad.js\"" } }, @[@"name"]);
    NSMutableDictionary *lp = tool(@"list_patches",
        @"List the files in patches/ and the libraries, and which ones this instance uses.", @{}, @[]);
    return @[wp, wl, ed, rp, lp];
}

// The stored history never carries cache_control; the current turn's prompt gets the two
// breakpoints at request time (the file snapshot, then the prompt itself).
- (NSArray *)requestMessages {
    NSArray *msgs = [self messagesCappedToTurns:kMaxRequestTurns bytes:kMaxRequestBytes from:_messages];
    NSDictionary *prompt = _turnStart < _messages.count ? _messages[_turnStart] : nil;
    NSMutableArray *out = [NSMutableArray arrayWithCapacity:msgs.count];
    for (NSDictionary *m in msgs) {
        if (m != prompt) { [out addObject:m]; continue; }
        NSMutableArray *content = [NSMutableArray array];
        for (NSDictionary *b in m[@"content"]) {
            NSMutableDictionary *nb = [b mutableCopy];
            nb[@"cache_control"] = UPCache();
            [content addObject:nb];
        }
        [out addObject:@{ @"role": m[@"role"], @"content": content }];
    }
    return out;
}

- (BOOL)usesFallbacks { return ![_model hasPrefix:@"claude-haiku"] && ![_droppedFields containsObject:@"fallbacks"]; }

- (NSDictionary *)requestBody {
    NSArray *system = @[
        @{ @"type": @"text", @"text": _guide },
        @{ @"type": @"text", @"text": [@"The runtime, runtime.js, evaluated into every context before the patch:\n\n" stringByAppendingString:_runtime],
           @"cache_control": UPCache() },
    ];
    NSMutableDictionary *body = [@{
        @"model": _model,
        // Thinking tokens count against this, and a whole synth is a long write: the Claude 5
        // models stream up to 128K. (8192 if the API rejected the field.)
        @"max_tokens": @([_droppedFields containsObject:@"max_tokens"] ? 8192 : [_model containsString:@"-5"] ? 128000 : 64000),
        @"stream": @YES,
        @"system": system,
        @"tools": [self toolDefinitions],
        @"messages": [self requestMessages],
    } mutableCopy];
    // Effort is always sent: the models' defaults differ (Opus 5.5 and Haiku 5.5: medium).
    if (![_droppedFields containsObject:@"output_config"]) body[@"output_config"] = @{ @"effort": _effort };
    // A request the safety classifiers decline (stop_reason "refusal") is retried on a model
    // the API picks, instead of ending the turn; Haiku has no fallback.
    if ([self usesFallbacks]) body[@"fallbacks"] = @"default";
    if (_showThinking && ![_droppedFields containsObject:@"thinking"]) body[@"thinking"] = @{ @"type": @"adaptive", @"display": @"summarized" };
    return body;
}

- (void)startRequest {
    _buf = [NSMutableData data]; _errorBody = [NSMutableData data];
    _httpStatus = 0; _retryAfter = nil;
    _blocks = [NSMutableArray array]; _partials = [NSMutableDictionary dictionary];
    _stopReason = nil; _stopDetails = nil; _usage = [NSMutableDictionary dictionary]; _modelUsed = nil;
    _rendered = NO; _gotMessageStop = NO;
    _state = UPClaudeRequesting;

    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:kAPIURL]];
    req.HTTPMethod = @"POST";
    [req setValue:[UPClaudeSession apiKey] ?: @"" forHTTPHeaderField:@"x-api-key"];
    [req setValue:kAPIVersion forHTTPHeaderField:@"anthropic-version"];
    [req setValue:@"application/json" forHTTPHeaderField:@"content-type"];
    [req setValue:@"text/event-stream" forHTTPHeaderField:@"accept"];
    if ([self usesFallbacks]) [req setValue:@"server-side-fallback-2026-07-01" forHTTPHeaderField:@"anthropic-beta"];
    req.HTTPBody = [NSJSONSerialization dataWithJSONObject:[self requestBody] options:NSJSONWritingSortedKeys error:nil];
    _task = [_urlSession dataTaskWithRequest:req];
    [self emit:@{ @"ev": @"request", @"round": @(_rounds), @"attempt": @(_attempt) }];   // the page shows "sending…" / "reading the result…"
    [_task resume];
}

#pragma mark - The stream

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)dataTask
didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler {
    if (dataTask == _task && [response isKindOfClass:[NSHTTPURLResponse class]]) {
        NSHTTPURLResponse *r = (NSHTTPURLResponse *)response;
        _httpStatus = r.statusCode;
        _retryAfter = r.allHeaderFields[@"retry-after"] ?: r.allHeaderFields[@"Retry-After"];
    }
    completionHandler(NSURLSessionResponseAllow);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)dataTask didReceiveData:(NSData *)data {
    if (dataTask != _task) return;
    if (_httpStatus != 200) { [_errorBody appendData:data]; return; }
    [_buf appendData:data];
    // frames end with a blank line
    const uint8_t *bytes = _buf.bytes;
    NSUInteger len = _buf.length, start = 0;
    for (NSUInteger i = 0; i + 1 < len; i++) {
        if (bytes[i] == '\n' && bytes[i + 1] == '\n') {
            NSString *frame = [[NSString alloc] initWithBytes:bytes + start length:i - start encoding:NSUTF8StringEncoding];
            if (frame) [self handleFrame:frame];
            start = i + 2; i++;
        }
    }
    if (start > 0) [_buf replaceBytesInRange:NSMakeRange(0, start) withBytes:NULL length:0];
}

- (void)handleFrame:(NSString *)frame {
    NSMutableArray *dataLines = [NSMutableArray array];
    for (NSString *line in [frame componentsSeparatedByString:@"\n"]) {
        if ([line hasPrefix:@"data:"]) [dataLines addObject:[[line substringFromIndex:5] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]]];
    }
    if (!dataLines.count) return;
    NSData *d = [[dataLines componentsJoinedByString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
    NSDictionary *ev = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
    if ([ev isKindOfClass:[NSDictionary class]]) [self handleEvent:ev];
}

- (NSMutableDictionary *)blockAt:(NSDictionary *)ev {
    NSUInteger i = [ev[@"index"] unsignedIntegerValue];
    return i < _blocks.count ? _blocks[i] : nil;
}

- (void)handleEvent:(NSDictionary *)ev {
    NSString *type = ev[@"type"];
    if ([type isEqualToString:@"message_start"]) {
        NSDictionary *m = ev[@"message"];
        if ([m[@"usage"] isKindOfClass:[NSDictionary class]]) [_usage addEntriesFromDictionary:m[@"usage"]];
        if ([m[@"model"] isKindOfClass:[NSString class]]) _modelUsed = m[@"model"];
        NSDictionary *u = [m[@"usage"] isKindOfClass:[NSDictionary class]] ? m[@"usage"] : @{};
        [self emit:@{ @"ev": @"connected", @"cacheRead": u[@"cache_read_input_tokens"] ?: @0, @"input": u[@"input_tokens"] ?: @0 }];
    } else if ([type isEqualToString:@"content_block_start"]) {
        NSMutableDictionary *b = [ev[@"content_block"] mutableCopy] ?: [NSMutableDictionary dictionary];
        NSUInteger i = [ev[@"index"] unsignedIntegerValue];
        while (_blocks.count < i) [_blocks addObject:[@{ @"type": @"text", @"text": @"" } mutableCopy]];
        [_blocks addObject:b];
        NSString *bt = b[@"type"];
        if ([bt isEqualToString:@"tool_use"]) {
            _partials[@(i)] = [NSMutableString string];
            _rendered = YES;
            [self emit:@{ @"ev": @"toolStart", @"id": b[@"id"] ?: @"", @"name": b[@"name"] ?: @"" }];
        } else if ([bt isEqualToString:@"text"]) { if (!b[@"text"]) b[@"text"] = @""; }
        else if ([bt isEqualToString:@"thinking"]) {
            if (!b[@"thinking"]) b[@"thinking"] = @""; if (!b[@"signature"]) b[@"signature"] = @"";
            [self emit:@{ @"ev": @"thinkingStart" }];     // the model thinks whether or not we asked to see it
        }
    } else if ([type isEqualToString:@"content_block_delta"]) {
        NSMutableDictionary *b = [self blockAt:ev];
        NSDictionary *delta = ev[@"delta"];
        NSString *dt = delta[@"type"];
        if (!b) return;
        if ([dt isEqualToString:@"text_delta"]) {
            b[@"text"] = [(b[@"text"] ?: @"") stringByAppendingString:delta[@"text"] ?: @""];
            _rendered = YES;
            [self emit:@{ @"ev": @"text", @"delta": delta[@"text"] ?: @"" }];
        } else if ([dt isEqualToString:@"thinking_delta"]) {
            b[@"thinking"] = [(b[@"thinking"] ?: @"") stringByAppendingString:delta[@"thinking"] ?: @""];
            if ([delta[@"thinking"] length]) { _rendered = YES; [self emit:@{ @"ev": @"thinking", @"delta": delta[@"thinking"] }]; }
        } else if ([dt isEqualToString:@"signature_delta"]) {
            b[@"signature"] = delta[@"signature"] ?: @"";
        } else if ([dt isEqualToString:@"input_json_delta"]) {
            NSMutableString *p = _partials[ev[@"index"]];
            [p appendString:delta[@"partial_json"] ?: @""];
            [self emit:@{ @"ev": @"toolInputDelta", @"id": b[@"id"] ?: @"", @"delta": delta[@"partial_json"] ?: @"" }];
        }
    } else if ([type isEqualToString:@"content_block_stop"]) {
        NSMutableDictionary *b = [self blockAt:ev];
        if (b && [b[@"type"] isEqualToString:@"thinking"]) [self emit:@{ @"ev": @"thinkingEnd" }];
        if (b && [b[@"type"] isEqualToString:@"tool_use"]) {
            NSMutableString *p = _partials[ev[@"index"]];
            id input = p.length ? [NSJSONSerialization JSONObjectWithData:[p dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil] : @{};
            if ([input isKindOfClass:[NSDictionary class]]) b[@"input"] = input;
            else { b[@"input"] = @{}; b[@"_invalidJSON"] = [p copy]; }
            [self emit:@{ @"ev": @"toolInput", @"id": b[@"id"] ?: @"", @"input": b[@"input"] }];
        }
    } else if ([type isEqualToString:@"message_delta"]) {
        NSDictionary *delta = ev[@"delta"];
        if ([delta[@"stop_reason"] isKindOfClass:[NSString class]]) _stopReason = delta[@"stop_reason"];
        if ([delta[@"stop_details"] isKindOfClass:[NSDictionary class]]) _stopDetails = delta[@"stop_details"];
        if ([ev[@"usage"] isKindOfClass:[NSDictionary class]]) [_usage addEntriesFromDictionary:ev[@"usage"]];
    } else if ([type isEqualToString:@"message_stop"]) {
        _gotMessageStop = YES;
        [self handleAssistantMessage];
    } else if ([type isEqualToString:@"error"]) {
        NSDictionary *err = ev[@"error"];
        NSString *et = err[@"type"] ?: @"error", *msg = err[@"message"] ?: @"";
        [_task cancel]; _task = nil;
        [self requestFailed:[NSString stringWithFormat:@"%@: %@", et, msg]
                  retryable:[et isEqualToString:@"overloaded_error"] || [et isEqualToString:@"api_error"] needsKey:NO];
    }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    if (task != _task) return;
    _task = nil;
    if (error) {
        if (error.code == NSURLErrorCancelled) return;   // stop / error path already handled
        [self requestFailed:error.localizedDescription retryable:YES needsKey:NO];
        return;
    }
    if (_httpStatus != 200) {
        NSDictionary *body = _errorBody.length ? [NSJSONSerialization JSONObjectWithData:_errorBody options:0 error:nil] : nil;
        NSDictionary *err = [body isKindOfClass:[NSDictionary class]] ? body[@"error"] : nil;
        NSString *msg = [err isKindOfClass:[NSDictionary class]] && err[@"message"] ? [NSString stringWithFormat:@"%@ (%@)", err[@"message"], err[@"type"] ?: @"error"]
                        : [NSString stringWithFormat:@"HTTP %ld", (long)_httpStatus];
        if (_httpStatus == 400) {
            NSString *field = [self fieldRejectedIn:msg];
            if (field) {   // this API doesn't take that field: say so once, send again without it
                [_droppedFields addObject:field];
                [self emit:@{ @"ev": @"retry", @"attempt": @1, @"delay": @0, @"note": [NSString stringWithFormat:@"the API rejected `%@` (\u201c%@\u201d); sending again without it", field, msg] }];
                [self startRequest];
                return;
            }
        }
        BOOL needsKey = _httpStatus == 401 || _httpStatus == 403;
        BOOL retryable = _httpStatus == 429 || _httpStatus == 529 || (_httpStatus >= 500 && _httpStatus <= 503);
        [self requestFailed:msg retryable:retryable needsKey:needsKey];
        return;
    }
    if (!_gotMessageStop) [self requestFailed:@"the stream ended early" retryable:YES needsKey:NO];
}

- (NSString *)fieldRejectedIn:(NSString *)msg {
    for (NSString *f in @[@"eager_input_streaming", @"output_config", @"thinking", @"max_tokens", @"fallbacks"]) {
        if ([_droppedFields containsObject:f]) continue;
        if ([msg rangeOfString:f].location != NSNotFound) return f;
        if ([f isEqualToString:@"output_config"] && [msg rangeOfString:@"effort"].location != NSNotFound) return f;
        if ([f isEqualToString:@"fallbacks"] && [msg rangeOfString:@"fallback"].location != NSNotFound) return f;   // the field or its beta
    }
    return nil;
}

- (void)requestFailed:(NSString *)message retryable:(BOOL)retryable needsKey:(BOOL)needsKey {
    if (retryable && !_rendered && _attempt < kMaxAttempts) {
        _attempt++;
        NSTimeInterval delay = _retryAfter.doubleValue > 0 ? MIN(15, _retryAfter.doubleValue) : (1 << (_attempt - 1));
        _state = UPClaudeRetryWait;
        [self emit:@{ @"ev": @"retry", @"attempt": @(_attempt), @"delay": @(delay), @"note": message }];
        __weak typeof(self) ws = self;
        _retryTimer = [NSTimer scheduledTimerWithTimeInterval:delay repeats:NO block:^(NSTimer *t) { [ws startRequest]; }];
        return;
    }
    [self endTurnWithRollback:YES event:@{ @"ev": @"error", @"message": message, @"needsKey": @(needsKey) }];
}

#pragma mark - The loop

- (NSArray *)cleanBlocks {
    NSMutableArray *out = [NSMutableArray array];
    for (NSDictionary *b in _blocks) {
        NSMutableDictionary *nb = [NSMutableDictionary dictionary];
        for (NSString *k in b) if (![k hasPrefix:@"_"]) nb[k] = b[k];
        [out addObject:nb];
    }
    return out;
}

- (void)handleAssistantMessage {
    NSArray *content = [self cleanBlocks];
    NSDictionary *assistant = @{ @"role": @"assistant", @"content": content };
    NSMutableDictionary *u = [@{ @"ev": @"usage", @"model": _modelUsed ?: _model } mutableCopy];
    if (_usage[@"input_tokens"]) u[@"input"] = _usage[@"input_tokens"];
    if (_usage[@"output_tokens"]) u[@"output"] = _usage[@"output_tokens"];
    if (_usage[@"cache_read_input_tokens"]) u[@"cacheRead"] = _usage[@"cache_read_input_tokens"];
    if (_usage[@"cache_creation_input_tokens"]) u[@"cacheWrite"] = _usage[@"cache_creation_input_tokens"];
    [self emit:u];

    if ([_stopReason isEqualToString:@"tool_use"]) {
        [_messages addObject:assistant];
        NSMutableArray *tools = [NSMutableArray array];
        for (NSUInteger i = 0; i < content.count; i++) if ([content[i][@"type"] isEqualToString:@"tool_use"]) [tools addObject:_blocks[i]];
        _state = UPClaudeRunningTools;
        [self runTool:0 of:tools results:[NSMutableArray array]];
    } else if ([_stopReason isEqualToString:@"end_turn"] || _stopReason == nil) {
        [_messages addObject:assistant];
        [self endTurnWithRollback:NO event:@{ @"ev": @"turnEnd", @"stopReason": @"end_turn" }];
    } else {
        // max_tokens, refusal, …: the message may be truncated; don't run its tools, don't keep it.
        NSString *why = [_stopDetails[@"explanation"] isKindOfClass:[NSString class]] ? _stopDetails[@"explanation"] : _stopReason;
        [self endTurnWithRollback:YES event:@{ @"ev": @"turnEnd", @"stopReason": _stopReason, @"explanation": why ?: @"" }];
    }
}

- (void)endTurnWithRollback:(BOOL)rollback event:(NSDictionary *)event {
    [_retryTimer invalidate]; _retryTimer = nil;
    [_statusTimer invalidate]; _statusTimer = nil; _pendingStatus = nil;
    if (rollback && _messages.count > _turnStart) [_messages removeObjectsInRange:NSMakeRange(_turnStart, _messages.count - _turnStart)];
    _state = UPClaudeIdle;
    [_host claudeSetBusy:NO];
    [self emit:event];
    [self persist];
}

- (void)runTool:(NSUInteger)i of:(NSArray *)tools results:(NSMutableArray *)results {
    if (_state == UPClaudeIdle) return;   // stopped meanwhile
    if (i >= tools.count) {
        NSMutableArray *content = [results mutableCopy];
        if (_externalChanges.count) {
            [content addObject:@{ @"type": @"text", @"text": [NSString stringWithFormat:
                @"note: %@ changed on disk while you worked (the user edited it externally); the results above were computed on the current text. Re-read before editing.",
                [_externalChanges componentsJoinedByString:@" and "]] }];
            [_externalChanges removeAllObjects];
        }
        [_messages addObject:@{ @"role": @"user", @"content": content }];
        if (++_rounds >= kMaxRounds) {
            [self endTurnWithRollback:NO event:@{ @"ev": @"error", @"message": @"stopped after 12 tool rounds in one turn — ask again to continue", @"needsKey": @NO }];
            return;
        }
        _attempt = 0;
        [self startRequest];
        return;
    }
    NSDictionary *block = tools[i];
    __weak typeof(self) ws = self;
    [self executeTool:block completion:^(NSDictionary *result) {
        [results addObject:result];
        [ws runTool:i + 1 of:tools results:results];
    }];
}

static NSDictionary *UPResult(NSString *toolId, NSString *text, BOOL isError) {
    NSMutableDictionary *r = [@{ @"type": @"tool_result", @"tool_use_id": toolId, @"content": text } mutableCopy];
    if (isError) r[@"is_error"] = @YES;
    return r;
}

- (void)executeTool:(NSDictionary *)block completion:(void (^)(NSDictionary *))done {
    NSString *toolId = block[@"id"] ?: @"", *name = block[@"name"] ?: @"";
    NSDictionary *input = [block[@"input"] isKindOfClass:[NSDictionary class]] ? block[@"input"] : @{};
    if (block[@"_invalidJSON"]) {
        [self finishTool:toolId name:name file:nil before:nil after:nil status:@"the tool input was not valid JSON" ok:NO snapshot:nil result:nil];
        done(UPResult(toolId, @"tool input was not valid JSON; send it again", YES));
        return;
    }
    BOOL toLibrary = [name isEqualToString:@"write_library"] || ([name isEqualToString:@"edit_file"] && [input[@"file"] isEqualToString:@"library"]);
    if (toLibrary && ![_host claudeLibraryEditable]) {
        NSString *msg = @"this patch's library is read-only (the default, or one the user received): it can't be changed. Put the change in the patch, or tell the user they can make their own copy of the library (Make my own copy, in the library tab) and ask again.";
        [self finishTool:toolId name:name file:@"library" before:nil after:nil status:@"the library is read-only" ok:NO snapshot:nil result:nil];
        done(UPResult(toolId, msg, YES));
        return;
    }
    if ([name isEqualToString:@"write_patch"] || [name isEqualToString:@"write_library"]) {
        NSString *file = [name isEqualToString:@"write_patch"] ? @"patch" : @"library";
        NSString *code = [input[@"code"] isKindOfClass:[NSString class]] ? input[@"code"] : nil;
        if (!code) { done(UPResult(toolId, @"missing `code`", YES)); return; }
        NSString *snap = [_host claudeSnapshot:file];
        __weak typeof(self) ws = self;
        [_host claudeApply:file code:code completion:^(NSDictionary *r) {
            NSString *before = [r[@"before"] isKindOfClass:[NSString class]] ? r[@"before"] : nil;
            // the editor's text (a patch gets its @library stamp), not the code as given
            NSString *after = [r[@"after"] isKindOfClass:[NSString class]] ? r[@"after"] : code;
            [ws saveFile:file before:before after:after toolId:toolId name:name snapshot:snap done:done];
        }];
    } else if ([name isEqualToString:@"edit_file"]) {
        NSString *file = [input[@"file"] isEqualToString:@"library"] ? @"library" : @"patch";
        NSString *old = [input[@"old"] isKindOfClass:[NSString class]] ? input[@"old"] : nil;
        NSString *new = [input[@"new"] isKindOfClass:[NSString class]] ? input[@"new"] : nil;
        if (!old.length || new == nil) { done(UPResult(toolId, @"missing `old` or `new`", YES)); return; }
        NSString *snap = [_host claudeSnapshot:file];
        __weak typeof(self) ws = self;
        [_host claudeEdit:file old:old new:new completion:^(NSDictionary *r) {
            typeof(self) s = ws; if (!s) return;
            if (![r[@"ok"] boolValue]) {
                NSInteger count = [r[@"count"] integerValue];
                NSString *msg = [NSString stringWithFormat:@"`old` matched %ld time%@ in the %@ (must match exactly once); nothing was changed", (long)count, count == 1 ? @"" : @"s", file];
                [s finishTool:toolId name:name file:file before:nil after:nil status:msg ok:NO snapshot:nil result:nil];
                done(UPResult(toolId, msg, YES));
                return;
            }
            [s saveFile:file before:r[@"before"] after:r[@"after"] toolId:toolId name:name snapshot:snap done:done];
        }];
    } else if ([name isEqualToString:@"read_patch"]) {
        NSString *pname = [input[@"name"] isKindOfClass:[NSString class]] ? input[@"name"] : @"";
        NSString *src = [_host claudePatchSourceNamed:pname];
        NSString *text = src ?: [NSString stringWithFormat:@"no such file: patches/%@", pname];
        [self finishTool:toolId name:name file:nil before:nil after:nil status:src ? [NSString stringWithFormat:@"patches/%@", pname] : text ok:src != nil snapshot:nil result:src];
        done(UPResult(toolId, text, src == nil));
    } else if ([name isEqualToString:@"list_patches"]) {
        NSDictionary *ctx = [_host claudeFileContext];
        NSString *text = [NSString stringWithFormat:@"patches/: %@\nlibraries: %@\nthis instance: patch %@, library %@",
                          [ctx[@"patchNames"] componentsJoinedByString:@", "] ?: @"", [ctx[@"libraryNames"] componentsJoinedByString:@", "] ?: @"",
                          ctx[@"patchName"] ?: @"?", ctx[@"libraryName"] ?: @"?"];
        [self finishTool:toolId name:name file:nil before:nil after:nil status:@"" ok:YES snapshot:nil result:text];
        done(UPResult(toolId, text, NO));
    } else {
        done(UPResult(toolId, [NSString stringWithFormat:@"unknown tool %@", name], YES));
    }
}

// Save through the ⌘S path and answer with the engine's verdict.
- (void)saveFile:(NSString *)file before:(NSString *)before after:(NSString *)after
          toolId:(NSString *)toolId name:(NSString *)name snapshot:(NSString *)snap done:(void (^)(NSDictionary *))done {
    BOOL isLib = [file isEqualToString:@"library"];
    BOOL unchanged = isLib && [_host claudeLibraryUnchanged:after];
    [self emit:@{ @"ev": @"toolStatus", @"id": toolId, @"status": @"saving" }];
    NSString *syntaxErr = isLib ? [_host claudeSaveLibrary:after] : [_host claudeSavePatch:after];
    __weak typeof(self) ws = self;
    void (^finish)(NSString *, BOOL) = ^(NSString *status, BOOL ok) {
        typeof(self) s = ws; if (!s) return;
        [s finishTool:toolId name:name file:file before:before after:after status:status ok:ok snapshot:snap result:nil];
        done(UPResult(toolId, status, !ok));
    };
    if (syntaxErr) { finish([syntaxErr stringByAppendingString:@" \xE2\x80\x94 saved anyway; fix it"], NO); return; }
    if (![_host claudeEngineAlive]) { finish(@"saved, but the audio engine is off (the host is not rendering this plug-in), so it did not compile; syntax check: OK", YES); return; }
    if (unchanged) { finish(@"saved; unchanged content, nothing to recompile", YES); return; }
    _state = UPClaudeWaitingForStatus;
    [self emit:@{ @"ev": @"toolStatus", @"id": toolId, @"status": isLib ? @"restartingâ¦" : @"compilingâ¦" }];
    _pendingStatus = ^(NSString *status, BOOL isError, NSString *lib) {
        if (!status) finish(@"saved; no compile status within 1.5 s (audio engine paused?)", YES);
        else if (isError) finish(status, NO);
        else if (isLib && lib.length) finish([NSString stringWithFormat:@"%@ \xE2\x80\x94 library: %@", status, lib], NO);
        else finish(status, YES);
        typeof(self) s = ws; if (s && s->_state == UPClaudeWaitingForStatus) s->_state = UPClaudeRunningTools;
    };
    _statusTimer = [NSTimer scheduledTimerWithTimeInterval:kStatusTimeout repeats:NO block:^(NSTimer *t) {
        typeof(self) s = ws; if (!s) return;
        void (^p)(NSString *, BOOL, NSString *) = s->_pendingStatus; s->_pendingStatus = nil;
        if (p) p(nil, NO, nil);
    }];
}

- (void)noteStatus:(NSString *)status isError:(BOOL)isError libraryError:(NSString *)libraryError {
    if (!_pendingStatus) return;
    [_statusTimer invalidate]; _statusTimer = nil;
    void (^p)(NSString *, BOOL, NSString *) = _pendingStatus; _pendingStatus = nil;
    p(status, isError, libraryError);
}

- (void)finishTool:(NSString *)toolId name:(NSString *)name file:(NSString *)file before:(NSString *)before after:(NSString *)after
            status:(NSString *)status ok:(BOOL)ok snapshot:(NSString *)snap result:(NSString *)result {
    NSMutableDictionary *meta = [@{ @"ok": @(ok), @"status": status ?: @"" } mutableCopy];
    if (file) meta[@"file"] = file;
    if (snap) meta[@"snapshotPath"] = snap;
    if (toolId.length) _meta[toolId] = meta;
    NSMutableDictionary *ev = [@{ @"ev": @"toolDone", @"id": toolId, @"name": name, @"ok": @(ok), @"status": status ?: @"" } mutableCopy];
    if (file) ev[@"file"] = file;
    if (before) ev[@"before"] = before;
    if (after) ev[@"after"] = after;
    if (snap) ev[@"snapshotPath"] = snap;
    if (result) ev[@"result"] = result;
    [self emit:ev];
}

- (void)noteExternalChange:(NSString *)file {
    if (_state == UPClaudeIdle) return;
    NSString *label = [file isEqualToString:@"library"] ? @"the library" : @"the patch";
    if (![_externalChanges containsObject:label]) [_externalChanges addObject:label];
}

#pragma mark - Stop, clear, revert

- (void)stop {
    NSURLSessionDataTask *t = _task; _task = nil;
    [t cancel];
    if (_state == UPClaudeIdle) return;
    [self endTurnWithRollback:YES event:@{ @"ev": @"turnEnd", @"stopped": @YES }];
}

- (void)clear {
    [self stop];
    [_messages removeAllObjects];
    [_meta removeAllObjects];
    [self persist];
    [self emit:[self historyForPage]];
}

- (void)revertFile:(NSString *)file toCode:(NSString *)code {
    if (_state != UPClaudeIdle || !code) return;
    NSString *snap = [_host claudeSnapshot:file];
    __weak typeof(self) ws = self;
    [_host claudeApply:file code:code completion:^(NSDictionary *r) {
        typeof(self) s = ws; if (!s) return;
        BOOL isLib = [file isEqualToString:@"library"];
        NSString *after = [r[@"after"] isKindOfClass:[NSString class]] ? r[@"after"] : code;   // the editor's text, stamp included
        NSString *err = isLib ? [s->_host claudeSaveLibrary:after] : [s->_host claudeSavePatch:after];
        [s emit:@{ @"ev": @"reverted", @"file": file, @"status": err ?: @"", @"snapshotPath": snap ?: @"" }];
    }];
}

#pragma mark - Context, history caps, persistence

- (NSString *)contextBlockWithPatch:(NSString *)patch library:(NSString *)library ctx:(NSDictionary *)ctx {
    NSString *libName = ctx[@"libraryName"] ?: @"(none)";
    return [NSString stringWithFormat:
        @"%@\nThis instance: %@; %@.\nPatch file: %@. Library: %@.\nParameters (slot order): %@\nLast compile status: %@\nLibrary status: %@\n"
        @"<library name=\"%@\" file=\"library.js\">\n%@\n</library>\n<patch name=\"%@\">\n%@\n</patch>\n</context>",
        kContextPrefix, ctx[@"kind"] ?: @"", ctx[@"format"] ?: @"",
        ctx[@"patchName"] ?: @"(not linked to a file)", libName,
        ctx[@"params"] ?: @"none", ctx[@"status"] ?: @"(none yet)",
        [ctx[@"libraryError"] length] ? ctx[@"libraryError"] : @"OK",
        libName, library ?: @"", ctx[@"patchName"] ?: @"(unlinked)", patch ?: @""];
}

static BOOL UPIsTurnStart(NSDictionary *m) {
    if (![m[@"role"] isEqualToString:@"user"]) return NO;
    NSArray *c = m[@"content"];
    if (![c isKindOfClass:[NSArray class]] || !c.count) return NO;
    NSDictionary *b = c[0];
    return [b[@"type"] isEqualToString:@"text"] && [b[@"text"] hasPrefix:kContextPrefix];
}

// Drop whole turns from the front until within the caps (never inside a turn).
- (NSArray *)messagesCappedToTurns:(NSUInteger)maxTurns bytes:(NSUInteger)maxBytes from:(NSArray *)msgs {
    NSMutableArray *starts = [NSMutableArray array];
    for (NSUInteger i = 0; i < msgs.count; i++) if (UPIsTurnStart(msgs[i])) [starts addObject:@(i)];
    NSUInteger from = 0;
    NSUInteger bytes = [NSJSONSerialization dataWithJSONObject:msgs options:0 error:nil].length;
    NSUInteger k = 0;
    while (k + 1 < starts.count && (starts.count - k > maxTurns || bytes > maxBytes)) {
        NSUInteger next = [starts[k + 1] unsignedIntegerValue];
        NSArray *dropped = [msgs subarrayWithRange:NSMakeRange(from, next - from)];
        bytes -= [NSJSONSerialization dataWithJSONObject:dropped options:0 error:nil].length;
        from = next; k++;
    }
    return from ? [msgs subarrayWithRange:NSMakeRange(from, msgs.count - from)] : msgs;
}

- (void)persist {
    NSArray *msgs = [self messagesCappedToTurns:NSUIntegerMax bytes:kMaxPersistBytes from:_messages];
    if (msgs.count != _messages.count) [_messages setArray:msgs];
    NSMutableDictionary *meta = [NSMutableDictionary dictionary];   // keep only ids still referenced
    for (NSDictionary *m in _messages) for (NSDictionary *b in ([m[@"content"] isKindOfClass:[NSArray class]] ? m[@"content"] : @[]))
        if ([b[@"type"] isEqualToString:@"tool_use"] && b[@"id"] && _meta[b[@"id"]]) meta[b[@"id"]] = _meta[b[@"id"]];
    [_meta setDictionary:meta];
    NSDictionary *st = @{ @"v": @2, @"model": _model, @"effort": _effort, @"showThinking": @(_showThinking), @"messages": _messages, @"meta": _meta };
    [_host claudePersist:UPJSON(st)];
}

@end
