'use strict';

// Renders a Jewel AI document (Markdown from the model) as one self-contained HTML page, once,
// when the document is finished. The page is stored in S3 and opened in the app's WebView.
// - The model's text is untrusted: raw HTML is escaped (markdown-it html: false), remote images
//   become links, and the CSP allows only our own inline script (by hash) and inline styles.
// - Maths is KaTeX MathML (no fonts or CSS needed), code is highlight.js, charts are SVG
//   (utils/aiChartSvg.js).
// - The page talks to the app only through window.ReactNativeWebView.postMessage:
//   { type: 'copy', text } and { type: 'link', href }.
// - Colours are the design system's (NocturnalFlowRN theme/colors.ts and themes.ts). The page
//   follows prefers-color-scheme; the app may force one with html.theme-dark / html.theme-light,
//   and html.print gives the PDF look.

let crypto = require('crypto');
let MarkdownIt = require('markdown-it');
let hljs = require('highlight.js/lib/common');
let katex = require('katex');
let { chartSvg, parseChart } = require('./aiChartSvg');

const RENDER_VERSION = 1;
const CALLOUTS = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };
const CHART_LANGS = ['chart', 'bar', 'bars'];

function esc(s) {
	return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function math(tex, displayMode) {
	try {
		return katex.renderToString(tex, { output: 'mathml', throwOnError: false, displayMode, maxSize: 20, maxExpand: 200, trust: false });
	} catch (e) {
		return `<code>${esc(tex)}</code>`;
	}
}

// $...$ inline and $$...$$ (inline or as its own block).
function mathPlugin(md) {
	md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
		let src = state.src, pos = state.pos;
		if (src[pos] !== '$') return false;
		let display = src[pos + 1] === '$';
		let open = display ? 2 : 1;
		let start = pos + open;
		let end = start;
		for (;;) {
			end = src.indexOf(display ? '$$' : '$', end);
			if (end === -1) return false;
			if (src[end - 1] === '\\') { end++; continue; }
			break;
		}
		let content = src.slice(start, end);
		if (!content.trim()) return false;
		if (!display) {
			// Pandoc's rule, so prices like "$5 and $6" stay text.
			if (/^\s|\s$/.test(content) || /\d/.test(src[end + 1] || '')) return false;
		}
		if (!silent) {
			let token = state.push('math_inline', 'math', 0);
			token.content = content;
			token.meta = { display };
		}
		state.pos = end + open;
		return true;
	});

	md.block.ruler.before('fence', 'math_block', (state, startLine, endLine, silent) => {
		let pos = state.bMarks[startLine] + state.tShift[startLine];
		let max = state.eMarks[startLine];
		let first = state.src.slice(pos, max);
		if (!first.startsWith('$$')) return false;
		let content, next = startLine;
		let rest = first.slice(2);
		if (rest.trim().endsWith('$$') && rest.trim().length > 2) {
			content = rest.trim().slice(0, -2);
		} else {
			let lines = [rest];
			let found = false;
			while (++next < endLine) {
				let line = state.src.slice(state.bMarks[next] + state.tShift[next], state.eMarks[next]);
				if (line.trim().endsWith('$$')) { lines.push(line.trim().slice(0, -2)); found = true; break; }
				lines.push(line);
			}
			if (!found) return false;
			content = lines.join('\n');
		}
		if (silent) return true;
		let token = state.push('math_block', 'math', 0);
		token.content = content.trim();
		token.map = [startLine, next + 1];
		state.line = next + 1;
		return true;
	});

	md.renderer.rules.math_inline = (tokens, i) => math(tokens[i].content, tokens[i].meta.display);
	md.renderer.rules.math_block = (tokens, i) => `<div class="math">${math(tokens[i].content, true)}</div>\n`;
}

// "> [!NOTE]" blockquotes become callouts.
function calloutPlugin(md) {
	md.core.ruler.after('block', 'callouts', (state) => {
		let tokens = state.tokens;
		for (let i = 0; i < tokens.length - 2; i++) {
			if (tokens[i].type !== 'blockquote_open' || tokens[i + 1].type !== 'paragraph_open' || tokens[i + 2].type !== 'inline') continue;
			let m = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i.exec(tokens[i + 2].content);
			if (!m) continue;
			let kind = m[1].toUpperCase();
			tokens[i].attrSet('class', `callout callout-${kind.toLowerCase()}`);
			tokens[i].attrSet('data-label', CALLOUTS[kind]);
			tokens[i + 2].content = tokens[i + 2].content.slice(m[0].length);
		}
	});
}

const FENCE_RE = /^(\s*)(```+|~~~+)\s*([^\s`]*)/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const CALLOUT_INLINE_RE = /\s+>\s*(\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\])/gi;

/**
 * Small repairs to the model's Markdown, so the page shows what it meant:
 * - a ```json block that is a chart spec becomes a ```chart block;
 * - a table gets the blank lines around it that Markdown needs (without
 *   them, the next paragraph becomes a table row);
 * - a `> [!NOTE]` left mid-paragraph starts its own block.
 * Code inside fences is left alone. Used before the code count and rendering.
 */
function tidySource(source) {
	let lines = String(source || '').split('\n');
	let out = [];
	let fence = null; // { marker, start, lang } while inside a fence
	let isTable = (l) => l !== undefined && TABLE_ROW_RE.test(l);
	for (let i = 0; i < lines.length; i++) {
		let line = lines[i];
		let m = FENCE_RE.exec(line);
		if (fence) {
			if (m && m[2][0] === fence.marker[0] && m[2].length >= fence.marker.length && !m[3]) {
				if (fence.lang === 'json' && parseChart(out.slice(fence.start + 1).join('\n'))) {
					out[fence.start] = out[fence.start].replace(/json/i, 'chart');
				}
				fence = null;
			}
			out.push(line);
			continue;
		}
		if (m) {
			fence = { marker: m[2], start: out.length, lang: m[3].toLowerCase() };
			out.push(line);
			continue;
		}
		if (!isTable(line)) line = line.replace(CALLOUT_INLINE_RE, '\n\n> $1');
		let prev = out.length ? out[out.length - 1] : '';
		if (isTable(line) && !isTable(prev) && prev.trim() && isTable(lines[i + 1]) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) out.push('');
		else if (!isTable(line) && line.trim() && isTable(prev)) out.push('');
		out.push(line);
	}
	return out.join('\n');
}

function makeMd() {
	let md = new MarkdownIt({ html: false, linkify: true, typographer: false, breaks: false });
	md.use(mathPlugin);
	md.use(calloutPlugin);

	md.renderer.rules.fence = (tokens, i) => {
		let token = tokens[i];
		let lang = (token.info || '').trim().split(/\s+/)[0].toLowerCase();
		if (CHART_LANGS.includes(lang)) {
			let svg = chartSvg(token.content);
			if (svg) return svg + '\n';
		}
		let body;
		if (lang && hljs.getLanguage(lang)) {
			try { body = hljs.highlight(token.content, { language: lang, ignoreIllegals: true }).value; } catch (e) { body = null; }
		}
		if (!body) body = esc(token.content);
		let label = lang ? esc(lang) : 'code';
		return `<div class="code"><div class="code-head"><span>${label}</span><button type="button" data-copy>Copy</button></div>` +
			`<pre><code class="hljs">${body}</code></pre></div>\n`;
	};
	md.renderer.rules.code_block = md.renderer.rules.fence;

	// Remote images would be a tracking pixel and are blocked by the CSP anyway: show a link.
	md.renderer.rules.image = (tokens, i) => {
		let t = tokens[i];
		let src = t.attrGet('src') || '';
		let alt = t.content || 'image';
		return `<a href="${esc(src)}">${esc(alt)}</a>`;
	};

	md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
	md.renderer.rules.table_close = () => '</table></div>\n';

	return md;
}

let md = makeMd();

// Ids on section headings, and the outline they make.
function headings(tokens) {
	let toc = [];
	let n = 0;
	for (let i = 0; i < tokens.length; i++) {
		let t = tokens[i];
		if (t.type !== 'heading_open' || (t.tag !== 'h2' && t.tag !== 'h3')) continue;
		let id = `s${++n}`;
		t.attrSet('id', id);
		if (t.tag === 'h2') toc.push({ id, text: tokens[i + 1].children.filter(c => c.type === 'text' || c.type === 'code_inline').map(c => c.content).join('') });
	}
	return toc;
}

const SCRIPT = `(function(){
var rn=window.ReactNativeWebView;
function post(m){if(rn)rn.postMessage(JSON.stringify(m));}
function num(s){s=s.replace(/[,\\s₹$%]/g,'');return /^-?\\d+(\\.\\d+)?$/.test(s)?parseFloat(s):null;}
function sortBy(th){
var table=th.closest('table');var body=table.tBodies[0];if(!body)return;
var col=Array.prototype.indexOf.call(th.parentNode.children,th);
var dir=th.getAttribute('aria-sort')==='ascending'?-1:1;
Array.prototype.forEach.call(th.parentNode.children,function(h){h.removeAttribute('aria-sort');});
th.setAttribute('aria-sort',dir===1?'ascending':'descending');
var rows=Array.prototype.slice.call(body.rows);
rows.sort(function(a,b){
var x=(a.cells[col]||{}).textContent||'',y=(b.cells[col]||{}).textContent||'';
var nx=num(x),ny=num(y);
if(nx!==null&&ny!==null)return (nx-ny)*dir;
return x.localeCompare(y)*dir;});
rows.forEach(function(r){body.appendChild(r);});
}
document.addEventListener('click',function(e){
var t=e.target;if(!t.closest)return;
var b=t.closest('button[data-copy]');
if(b){var c=b.closest('.code').querySelector('code');post({type:'copy',text:c.textContent});
b.textContent='Copied';setTimeout(function(){b.textContent='Copy';},2000);e.preventDefault();return;}
var a=t.closest('a[href]');
if(a){var h=a.getAttribute('href');if(h.charAt(0)==='#'||!rn)return;e.preventDefault();post({type:'link',href:h});return;}
var th=t.closest('th');if(th)sortBy(th);
});
})();`;

const SCRIPT_HASH = crypto.createHash('sha256').update(SCRIPT, 'utf8').digest('base64');
const CSP = `default-src 'none'; script-src 'sha256-${SCRIPT_HASH}'; style-src 'unsafe-inline'; img-src data:; ` +
	"font-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'";

const DARK = `--bg:#121414;--surface:#1e2020;--surface-high:#282a2b;--text:#e2e2e2;--muted:#d8c3b4;--outline:#534439;` +
	`--primary:#ffc69a;--on-primary:#4d2600;--success:#8ed08a;--warning:#ffcf6b;--error:#ffb4ab;--info:#9ecaff;` +
	`--kw:#ffb77d;--str:#8ed08a;--numc:#9ecaff;--cmt:#958f88;--c0:#ffc69a;--c1:#9ecaff;--c2:#8ed08a;--c3:#ffcf6b;` +
	`--c4:#f4a460;--c5:#d3d1d0;--c6:#ffb4ab;--c7:#a08d80;`;
const LIGHT = `--bg:#faf9f7;--surface:#eeece9;--surface-high:#e2e0dd;--text:#1b1c1c;--muted:#4b453f;--outline:#cdc6bd;` +
	`--primary:#8d4f11;--on-primary:#ffffff;--success:#2e7d32;--warning:#8a6100;--error:#ba1a1a;--info:#1f5fbf;` +
	`--kw:#8d4f11;--str:#2e7d32;--numc:#1f5fbf;--cmt:#7c766f;--c0:#8d4f11;--c1:#1f5fbf;--c2:#2e7d32;--c3:#8a6100;` +
	`--c4:#c0773a;--c5:#5e5d5c;--c6:#ba1a1a;--c7:#7c766f;`;

const CSS = `:root{${DARK}color-scheme:dark}
@media (prefers-color-scheme: light){:root{${LIGHT}color-scheme:light}}
html.theme-dark{${DARK}color-scheme:dark}
html.theme-light,html.print{${LIGHT}color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 system-ui,-apple-system,Roboto,"Noto Sans","Noto Sans Devanagari","Noto Sans Bengali",sans-serif;-webkit-text-size-adjust:100%}
main{max-width:760px;margin:0 auto;padding:20px 18px 48px}
header h1{font-size:26px;line-height:1.25;margin:0 0 6px}
.meta{color:var(--muted);font-size:13px;margin:0 0 18px}
nav.toc{background:var(--surface);border-radius:14px;padding:4px 16px;margin:0 0 22px}
nav.toc summary{cursor:pointer;padding:10px 0;font-weight:600}
nav.toc ol{margin:0 0 12px;padding-left:20px}
nav.toc a{color:var(--text);text-decoration:none}
h2{font-size:21px;line-height:1.3;margin:30px 0 10px;padding-top:6px;border-top:1px solid var(--outline)}
h2:first-child{border-top:0;margin-top:0}
h3{font-size:17px;margin:22px 0 8px}
p,ul,ol{margin:0 0 14px}
li{margin:4px 0}
a{color:var(--primary)}
hr{border:0;border-top:1px solid var(--outline);margin:24px 0}
blockquote{margin:0 0 14px;padding:10px 14px;border-left:3px solid var(--outline);background:var(--surface);border-radius:0 12px 12px 0;color:var(--muted)}
blockquote.callout{color:var(--text);border-left-color:var(--info)}
blockquote.callout::before{content:attr(data-label);display:block;font-weight:700;font-size:13px;letter-spacing:.02em;margin-bottom:4px;color:var(--info)}
.callout-tip{border-left-color:var(--success)!important}.callout-tip::before{color:var(--success)!important}
.callout-important{border-left-color:var(--primary)!important}.callout-important::before{color:var(--primary)!important}
.callout-warning{border-left-color:var(--warning)!important}.callout-warning::before{color:var(--warning)!important}
.callout-caution{border-left-color:var(--error)!important}.callout-caution::before{color:var(--error)!important}
blockquote p:last-child{margin-bottom:0}
code{font-family:ui-monospace,Menlo,"Roboto Mono",monospace;font-size:.88em;background:var(--surface);padding:1px 5px;border-radius:6px}
.code{background:var(--surface);border-radius:14px;margin:0 0 16px;overflow:hidden}
.code-head{display:flex;justify-content:space-between;align-items:center;padding:6px 8px 6px 14px;font-size:12px;color:var(--muted);background:var(--surface-high)}
.code-head button{font:inherit;font-weight:600;color:var(--primary);background:none;border:0;padding:4px 8px;border-radius:8px}
.code pre{margin:0;padding:12px 14px;overflow-x:auto}
.code pre code{background:none;padding:0;font-size:13px;line-height:1.55;white-space:pre}
.hljs-keyword,.hljs-built_in,.hljs-selector-tag,.hljs-literal,.hljs-type{color:var(--kw)}
.hljs-string,.hljs-regexp,.hljs-attr,.hljs-template-string{color:var(--str)}
.hljs-number,.hljs-symbol{color:var(--numc)}
.hljs-comment,.hljs-quote{color:var(--cmt);font-style:italic}
.hljs-title,.hljs-function .hljs-title,.hljs-title.function_{color:var(--primary)}
.table-wrap{overflow-x:auto;margin:0 0 16px;border-radius:14px;border:1px solid var(--outline)}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{padding:9px 12px;text-align:left;vertical-align:top}
th{background:var(--surface-high);font-weight:600;cursor:pointer;white-space:nowrap}
th[aria-sort=ascending]::after{content:" ▲";font-size:10px}
th[aria-sort=descending]::after{content:" ▼";font-size:10px}
tbody tr:nth-child(even){background:var(--surface)}
td[style*="right"],th[style*="right"]{font-variant-numeric:tabular-nums}
.math{overflow-x:auto;margin:0 0 14px;text-align:center}
math{font-size:1.08em}
figure.chart{margin:0 0 18px;padding:12px 12px 6px;background:var(--surface);border-radius:14px}
figure.chart figcaption{font-weight:600;font-size:14px;margin:0 0 8px}
figure.chart svg{width:100%;height:auto;display:block}
svg .lbl{fill:var(--muted);font-size:11px}
svg .val{fill:var(--text);font-size:11px;font-weight:600}
svg .grid{stroke:var(--outline);stroke-width:1}
svg .axis{stroke:var(--muted);stroke-width:1}
svg .s0,svg .p0{fill:var(--c0);stroke:var(--c0)}svg .s1,svg .p1{fill:var(--c1);stroke:var(--c1)}
svg .s2,svg .p2{fill:var(--c2);stroke:var(--c2)}svg .s3,svg .p3{fill:var(--c3);stroke:var(--c3)}
svg .p4{fill:var(--c4)}svg .p5{fill:var(--c5)}svg .p6{fill:var(--c6)}svg .p7{fill:var(--c7)}
svg rect,svg path,svg circle{stroke-width:0}
svg path{stroke:var(--bg)!important;stroke-width:1.5}
svg polyline.ln{fill:none!important;stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round}
footer{margin-top:32px;color:var(--muted);font-size:12px}
html.print main{max-width:none;padding:0}
html.print .code-head button,html.print nav.toc{display:none}
html.print h2{break-before:page;border-top:0}
html.print h2:first-of-type{break-before:auto}
html.print .code pre code{white-space:pre-wrap}
html.print .table-wrap,html.print figure,html.print .code{break-inside:avoid}`;

const KIND_LABEL = { report: 'Report', study: 'Study notes', letter: 'Letter', data: 'Data', guide: 'Guide' };

/**
 * @param {{ title: string, kind: string, model: string, createdAt: Date, source: string, partial?: boolean, codeHeavy?: boolean }} doc
 * @returns {{ html: string, sections: number, charts: number, renderVersion: number }}
 */
function renderDocument(doc) {
	let env = {};
	let tokens = md.parse(String(doc.source || ''), env);
	let toc = headings(tokens);
	let body = md.renderer.render(tokens, md.options, env);
	let charts = (body.match(/<figure class="chart">/g) || []).length;
	let date = doc.createdAt instanceof Date ? doc.createdAt : new Date();
	let dateText = date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
	let meta = [KIND_LABEL[doc.kind] || 'Document', dateText, doc.model ? `Jewel AI · ${doc.model}` : 'Jewel AI'].map(esc).join(' · ');
	let tocHtml = toc.length >= 3
		? `<nav class="toc"><details><summary>Contents</summary><ol>${toc.map(t => `<li><a href="#${t.id}">${esc(t.text)}</a></li>`).join('')}</ol></details></nav>`
		: '';
	let partial = doc.partial ? '<blockquote class="callout callout-warning" data-label="Unfinished"><p>This document stopped before it was finished.</p></blockquote>' : '';
	if (doc.codeHeavy) partial += '<blockquote class="callout callout-note" data-label="About code"><p>Jewel AI is for learning and quick fixes, so it keeps code short. Whole apps are best built in a code editor.</p></blockquote>';

	let html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
		'<meta name="viewport" content="width=device-width,initial-scale=1">' +
		`<meta http-equiv="Content-Security-Policy" content="${CSP}">` +
		'<meta name="referrer" content="no-referrer">' +
		`<title>${esc(doc.title)}</title><style>${CSS}</style></head><body><main>` +
		`<header><h1>${esc(doc.title)}</h1><p class="meta">${meta}</p></header>${tocHtml}` +
		`<article>${partial}${body}</article>` +
		'<footer>Written by Jewel AI. AI can make mistakes; check anything important.</footer>' +
		`</main><script>${SCRIPT}</script></body></html>`;
	return { html, sections: toc.length, charts, renderVersion: RENDER_VERSION };
}

module.exports = { renderDocument, tidySource, RENDER_VERSION, CSP, SCRIPT_HASH };
