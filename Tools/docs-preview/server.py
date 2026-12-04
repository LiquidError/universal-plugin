#!/usr/bin/env python3
# A local preview of a repo's Markdown, styled like GitHub's rendering. Nothing leaves this Mac:
# pandoc (GitHub-flavoured Markdown) renders each page on request, so a reload shows the latest text.
#   server.py <repo> <port>      then http://localhost:<port>/
#   …/README.md?rev=HEAD         the committed version of the same file
import glob, html, http.server, mimetypes, os, subprocess, sys, urllib.parse

ROOT = os.path.realpath(sys.argv[1])
PORT = int(sys.argv[2])

CSS = r'''
:root { color-scheme: light dark;
  --fg:#1f2328; --muted:#59636e; --bg:#fff; --page:#f6f8fa; --edge:#d1d9e0; --edge-soft:#d1d9e0b3;
  --link:#0969da; --code-bg:#818b981f; --pre-bg:#f6f8fa; --row:#f6f8fa;
  --kw:#cf222e; --co:#59636e; --st:#0a3069; --cn:#0550ae; --fu:#6639ba; --va:#953800; }
@media (prefers-color-scheme: dark) { :root {
  --fg:#f0f6fc; --muted:#9198a1; --bg:#0d1117; --page:#010409; --edge:#3d444d; --edge-soft:#3d444db3;
  --link:#4493f8; --code-bg:#656c7633; --pre-bg:#151b23; --row:#151b23;
  --kw:#ff7b72; --co:#9198a1; --st:#a5d6ff; --cn:#79c0ff; --fu:#d2a8ff; --va:#ffa657; } }
* { box-sizing: border-box; }
html { background: var(--page); }
body { margin: 0; color: var(--fg);
  font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif; }
nav { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: baseline;
  padding: 8px 16px; background: var(--page); border-bottom: 1px solid var(--edge); font-size: 13px; }
nav a { color: var(--muted); text-decoration: none; }
nav a:hover { color: var(--link); }
nav a.on { color: var(--fg); font-weight: 600; }
nav .sp { flex: 1; }
nav .rev { color: var(--link); }
.box { max-width: 1012px; margin: 24px auto; background: var(--bg); border: 1px solid var(--edge); border-radius: 6px; }
.box > .name { padding: 12px 16px; border-bottom: 1px solid var(--edge); font-size: 14px; font-weight: 600; }
.box > .name small { font-weight: 400; color: var(--muted); margin-left: 8px; }
.markdown-body { padding: 32px; overflow-wrap: break-word; }
.markdown-body > :first-child { margin-top: 0 !important; }
.markdown-body > :last-child { margin-bottom: 0 !important; }
.markdown-body a { color: var(--link); text-decoration: underline; text-underline-offset: .2rem; }
.markdown-body h1, .markdown-body h2, .markdown-body h3, .markdown-body h4, .markdown-body h5, .markdown-body h6 {
  margin: 24px 0 16px; font-weight: 600; line-height: 1.25; }
.markdown-body [id] { scroll-margin-top: 64px; }
.markdown-body h1 { font-size: 2em; padding-bottom: .3em; border-bottom: 1px solid var(--edge-soft); }
.markdown-body h2 { font-size: 1.5em; padding-bottom: .3em; border-bottom: 1px solid var(--edge-soft); }
.markdown-body h3 { font-size: 1.25em; }
.markdown-body h4 { font-size: 1em; }
.markdown-body h5 { font-size: .875em; }
.markdown-body h6 { font-size: .85em; color: var(--muted); }
.markdown-body p, .markdown-body blockquote, .markdown-body ul, .markdown-body ol, .markdown-body dl,
.markdown-body table, .markdown-body pre, .markdown-body details { margin: 0 0 16px; }
.markdown-body ul, .markdown-body ol { padding-left: 2em; }
.markdown-body ul ul, .markdown-body ul ol, .markdown-body ol ol, .markdown-body ol ul { margin: 0; }
.markdown-body li + li { margin-top: .25em; }
.markdown-body li > p { margin-top: 16px; }
.markdown-body blockquote { padding: 0 1em; color: var(--muted); border-left: .25em solid var(--edge); }
.markdown-body blockquote > :last-child { margin-bottom: 0; }
.markdown-body hr { height: .25em; padding: 0; margin: 24px 0; background: var(--edge); border: 0; }
.markdown-body img { max-width: 100%; background: var(--bg); }
.markdown-body code, .markdown-body pre, .markdown-body kbd {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; }
.markdown-body code { padding: .2em .4em; margin: 0; font-size: 85%; white-space: break-spaces;
  background: var(--code-bg); border-radius: 6px; }
.markdown-body pre { padding: 16px; overflow: auto; font-size: 85%; line-height: 1.45; background: var(--pre-bg);
  border-radius: 6px; }
.markdown-body pre code { padding: 0; font-size: 100%; white-space: pre; background: transparent; border-radius: 0; }
.markdown-body div.sourceCode { margin: 0 0 16px; }
.markdown-body div.sourceCode pre { margin: 0; }
.markdown-body pre code a { color: inherit; text-decoration: none; }
.markdown-body table { display: block; width: max-content; max-width: 100%; overflow: auto; border-spacing: 0;
  border-collapse: collapse; }
.markdown-body th, .markdown-body td { padding: 6px 13px; border: 1px solid var(--edge); }
.markdown-body th { font-weight: 600; }
.markdown-body tr { background: var(--bg); border-top: 1px solid var(--edge-soft); }
.markdown-body tr:nth-child(2n) { background: var(--row); }
.markdown-body kbd { padding: 3px 5px; font-size: 11px; border: 1px solid var(--edge); border-radius: 6px;
  box-shadow: inset 0 -1px 0 var(--edge); }
.markdown-body .task-list { list-style: none; padding-left: 1em; }
.kw, .cf, .ot, .im { color: var(--kw); } .co { color: var(--co); } .st, .ss, .ch, .vs { color: var(--st); }
.dv, .fl, .bn, .cn, .at, .bu { color: var(--cn); } .fu { color: var(--fu); } .va { color: var(--va); }
'''


def pages():
    found = []
    for pattern in ('*.md', 'docs/*.md'):
        found += sorted(os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, pattern)))
    first = [p for p in ('README.md', 'docs/api.md', 'docs/development.md') if p in found]
    return first + [p for p in found if p not in first]


def render(rel, rev):
    if rev:
        got = subprocess.run(['git', '-C', ROOT, 'show', rev + ':' + rel], capture_output=True)
        if got.returncode:
            return None
        source = got.stdout
    else:
        with open(os.path.join(ROOT, rel), 'rb') as f:
            source = f.read()
    body = subprocess.run(['pandoc', '-f', 'gfm', '-t', 'html', '--wrap=none'], input=source,
                          capture_output=True).stdout.decode('utf-8', 'replace')
    here = '/' + urllib.parse.quote(rel)
    nav = ''.join('<a href="/%s%s"%s>%s</a>' % (urllib.parse.quote(p), '?rev=' + rev if rev else '',
                                                 ' class="on"' if p == rel else '', html.escape(p))
                  for p in pages())
    swap = ('<a class="rev" href="%s">showing %s — see the working copy</a>' % (here, html.escape(rev)) if rev else
            '<a class="rev" href="%s?rev=HEAD">showing the working copy — see the last commit</a>' % here)
    return ('<!doctype html><meta charset="utf-8"><title>%s</title><style>%s</style>'
            '<nav>%s<span class="sp"></span>%s</nav>'
            '<div class="box"><div class="name">%s<small>%s</small></div>'
            '<article class="markdown-body">%s</article></div>'
            % (html.escape(rel), CSS, nav, swap, html.escape(os.path.basename(rel)),
               html.escape(rev or 'working copy'), body)).encode()


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        rel = urllib.parse.unquote(url.path).lstrip('/') or 'README.md'
        rev = urllib.parse.parse_qs(url.query).get('rev', [''])[0]
        if rev and not rev.replace('~', '').replace('^', '').replace('.', '').replace('-', '').isalnum():
            rev = ''
        full = os.path.realpath(os.path.join(ROOT, rel))
        if full != ROOT and not full.startswith(ROOT + os.sep):
            return self.reply(403, b'outside the repo', 'text/plain')
        if os.path.isdir(full):
            rel, full = os.path.join(rel, 'README.md'), os.path.join(full, 'README.md')
        if not os.path.isfile(full):
            return self.reply(404, b'not found', 'text/plain')
        if rel.endswith('.md'):
            page = render(rel, rev)
            if page is None:
                return self.reply(404, ('not in ' + rev).encode(), 'text/plain')
            return self.reply(200, page, 'text/html; charset=utf-8')
        kind = mimetypes.guess_type(full)[0] or 'text/plain'
        if not kind.startswith(('image/', 'audio/', 'video/')):
            kind = 'text/plain; charset=utf-8'
        with open(full, 'rb') as f:
            self.reply(200, f.read(), kind)

    def reply(self, status, body, kind):
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
