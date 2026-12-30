'use strict';

// Jewel AI documents (utils/aiDocuments.js, utils/aiDocumentRender.js, utils/aiChartSvg.js and
// the document part of POST /ai/chat). The gateway is mocked; S3 is the shared mock.

jest.mock('../utils/aiGateway', () => {
	const actual = jest.requireActual('../utils/aiGateway');
	return { ...actual, isConfigured: jest.fn(() => true), streamChat: jest.fn() };
});
jest.mock('../utils/mongooseAdmin', () => ({
	removeUser: jest.fn().mockResolvedValue({ jid: 'x', message: 'ok' }),
	kickUser: jest.fn().mockResolvedValue(0)
}));

const crypto = require('crypto');
const request = require('./helpers/app');
const { knex } = require('./helpers/db');
const { mintAccessToken } = require('./helpers/auth');
const { createTestUser, createAdmin } = require('./helpers/fixtures');
const { s3Mocks, getSignedUrl, signedWith, GetObjectCommand } = require('./helpers/s3');
const aiGateway = require('../utils/aiGateway');
const aiCredits = require('../utils/aiCredits');
const aiDocuments = require('../utils/aiDocuments');
const { renderDocument, tidySource, CSP } = require('../utils/aiDocumentRender');
const { chartSvg, parseChart } = require('../utils/aiChartSvg');
const { SYSTEM } = require('../utils/aiContext');
const config = require('../utils/config');
const controller = require('../controllers');
const processDeletion = require('../utils/processDeletion');
const { resetUser } = require('../utils/adminResetUser');

let seq = 0;
const rid = () => `doc-${Date.now()}-${++seq}`;

beforeAll(() => { config.aiEnabled = true; });
afterAll(() => { config.aiEnabled = false; });
beforeEach(async () => {
	await require('../routes/ai').resetRateLimits();
	controller.ai._reset();
	aiGateway.streamChat.mockReset();
	aiGateway.isConfigured.mockReturnValue(true);
	s3Mocks.putObject.mockClear();
	getSignedUrl.mockClear();
});

async function player(grants = { llama: 10 }) {
	const user = await createTestUser();
	for (const [modelKey, units] of Object.entries(grants))
		await aiCredits.grant(null, user.id, { modelKey, units, validDays: 30, source: 'gift', sourceRef: `g${++seq}` });
	return user;
}

const auth = (user) => ({ Authorization: `Bearer ${mintAccessToken(user.id)}` });

function events(text) {
	return text.split('\n\n').filter(b => b.startsWith('event:')).map(b => {
		const [e, d] = b.split('\n');
		return { event: e.slice(7), data: JSON.parse(d.slice(6)) };
	});
}

function replyWith(pieces, extra = {}) {
	aiGateway.streamChat.mockImplementationOnce(async (model, messages, opts) => {
		for (const p of pieces) opts.onDelta(p);
		return {
			text: pieces.join(''), usage: { promptTokens: 50, completionTokens: 40, costUsd: 0.00001 },
			provider: 'deepinfra', gatewayRequestId: 'req_1', gatewayModel: model.ids.rapidrouter, finishReason: 'stop', ...extra
		};
	});
}

function failWith(err, pieces = []) {
	aiGateway.streamChat.mockImplementationOnce(async (model, messages, opts) => {
		for (const p of pieces) opts.onDelta(p);
		err.partialText = pieces.join('');
		throw err;
	});
}

function chat(user, body) {
	return request().post('/ai/chat').set(auth(user)).send({
		requestId: rid(), purpose: 'thread', model: 'llama', messages: [{ role: 'user', content: 'Write a report on Indian cities' }], ...body
	});
}

async function unitsLeft(userId) {
	const r = await knex('ai_credit_lots').where({ user_id: userId }).sum({ n: 'units_left' }).first();
	return Number(r.n);
}

const HEADER = '@document {"kind":"report","size":"short","title":"Indian cities","outline":["Overview","Growth"]}\n';
const REPLY = 'Here is a short report on the largest cities.';
const DOC = '## Overview\n\nMumbai is the largest.\n\n## Growth\n\n| City | Pop |\n|---|---:|\n| Mumbai | 21 |\n| Delhi | 17 |\n';

describe('parseHeader', () => {
	test('reads a valid header', () => {
		expect(aiDocuments.parseHeader(HEADER.trim())).toEqual({ kind: 'report', size: 'short', title: 'Indian cities', outline: ['Overview', 'Growth'] });
	});

	test('a broken or unknown header is not a document', () => {
		expect(aiDocuments.parseHeader('@document {"kind":"report",')).toBeNull();
		expect(aiDocuments.parseHeader('@document {"kind":"code","title":"App"}')).toBeNull();
		expect(aiDocuments.parseHeader('@document {"kind":"report","title":"  "}')).toBeNull();
		expect(aiDocuments.parseHeader('@document []')).toBeNull();
		expect(aiDocuments.parseHeader('Hello @document {}')).toBeNull();
	});

	test('an unknown size is short, and long text is cut', () => {
		let h = aiDocuments.parseHeader(`@document ${JSON.stringify({ kind: 'guide', size: 'huge', title: 'x'.repeat(300), outline: Array(30).fill('s') })}`);
		expect(h.size).toBe('short');
		expect(h.title).toHaveLength(120);
		expect(h.outline).toHaveLength(12);
	});
});

describe('HeaderSniffer', () => {
	test('ordinary text passes through at once', () => {
		let s = new aiDocuments.HeaderSniffer();
		expect(s.feed('Hello')).toBe('Hello');
		expect(s.feed(' there')).toBe(' there');
		expect(s.header).toBeNull();
	});

	test('a header split across pieces is held back and removed', () => {
		let s = new aiDocuments.HeaderSniffer();
		let out = '';
		for (let piece of ['@doc', 'ument {"kind":"report","title":"T"', '}\nHere is ', 'the report.']) out += s.feed(piece);
		expect(out).toBe('Here is the report.');
		expect(s.header).toMatchObject({ kind: 'report', title: 'T' });
	});

	test('a broken header line is passed on as text', () => {
		let s = new aiDocuments.HeaderSniffer();
		let out = s.feed('@document {oops}\nText');
		expect(out).toBe('@document {oops}\nText');
		expect(s.header).toBeNull();
	});

	test('a header after a lead-in sentence still counts', () => {
		let s = new aiDocuments.HeaderSniffer();
		let out = '';
		for (let piece of ['Here is your report.\n\n@docu', 'ment {"kind":"report","title":"T"}\nIt covers', ' cities.']) out += s.feed(piece);
		expect(out).toBe('Here is your report.\n\nIt covers cities.');
		expect(s.header).toMatchObject({ title: 'T' });
	});

	test('past the first 600 characters a header line is just text', () => {
		let s = new aiDocuments.HeaderSniffer();
		let long = 'word '.repeat(130) + '\n';
		let out = s.feed(long) + s.feed('@document {"kind":"report","title":"T"}\nmore');
		expect(out).toBe(long + '@document {"kind":"report","title":"T"}\nmore');
		expect(s.header).toBeNull();
		expect(s.decided).toBe(true);
	});

	test('a line starting with @ is held only until it ends', () => {
		let s = new aiDocuments.HeaderSniffer();
		expect(s.feed('@doc')).toBe('');
		expect(s.feed('tor said hi\nok')).toBe('@doctor said hi\nok');
	});

	test('a header with no reply after it is read at the end', () => {
		let s = new aiDocuments.HeaderSniffer();
		expect(s.feed('@document {"kind":"study","title":"Notes"}')).toBe('');
		expect(s.end()).toBe('');
		expect(s.header).toMatchObject({ kind: 'study' });
	});
});

describe('codeShare', () => {
	test('counts lines inside fences', () => {
		expect(aiDocuments.codeShare('a\nb\n```js\nx\ny\n```\n')).toBe(0.5);
		expect(aiDocuments.codeShare('just text')).toBe(0);
	});

	test('a chart is not code', () => {
		expect(aiDocuments.codeShare('a\nb\n```chart\nx\ny\n```\n')).toBe(0);
	});
});

// A chart the way a model actually wrote one: fenced as json, right after a
// table with no blank lines, and a note left in the middle of a paragraph.
const CHART_JSON = '{\n  "type": "bar",\n  "labels": ["Delhi", "Mumbai"],\n  "series": [{ "name": "People", "values": [29.2, 21.3] }]\n}';
const MESSY = [
	'## Cities',
	'India is big. > [!NOTE] Figures are estimates.',
	'The table:',
	'| City | People |',
	'| --- | --- |',
	'| Delhi | 29.2 |',
	'| Mumbai | 21.3 |',
	'As a chart:',
	'```json',
	CHART_JSON,
	'```',
	'Delhi leads.',
].join('\n');

describe('tidySource', () => {
	test('turns a json chart spec into a chart block, and leaves other json alone', () => {
		const t = tidySource(MESSY);
		expect(t).toContain('```chart\n{');
		expect(tidySource('```json\n{"name": "x"}\n```')).toBe('```json\n{"name": "x"}\n```');
	});

	test('puts the blank lines a table needs around it', () => {
		expect(tidySource(MESSY)).toContain('The table:\n\n| City | People |');
		expect(tidySource(MESSY)).toContain('| Mumbai | 21.3 |\n\nAs a chart:');
	});

	test('starts a note left mid-paragraph on its own', () => {
		expect(tidySource(MESSY)).toContain('India is big.\n\n> [!NOTE] Figures are estimates.');
	});

	test('never touches what is inside a code block', () => {
		const code = '```md\nText > [!NOTE] x\n| a |\nmore\n```';
		expect(tidySource(code)).toBe(code);
	});

	test('renders as the model meant: a chart, a note, and only the table\'s rows', () => {
		const t = tidySource(MESSY);
		expect(aiDocuments.codeShare(t)).toBe(0);
		const r = renderDocument({ title: 'Cities', kind: 'report', model: 'Llama', source: t });
		expect(r.charts).toBe(1);
		expect(r.html).toContain('callout-note');
		expect((r.html.match(/<tr>/g) || []).length).toBe(3);
		expect(r.html).toMatch(/<p>Delhi leads\.<\/p>/);
	});
});

describe('charts', () => {
	test('JSON and "Label: number" lines', () => {
		expect(parseChart('{"type":"line","labels":["a","b"],"series":[{"name":"s","values":[1,"2,000"]}]}'))
			.toEqual({ type: 'line', title: '', labels: ['a', 'b'], series: [{ name: 's', values: [1, 2000] }] });
		expect(parseChart('title: Pop\nMumbai: 21\nDelhi: 16.8')).toMatchObject({ type: 'bar', title: 'Pop', labels: ['Mumbai', 'Delhi'] });
	});

	test('rejects what it can not draw', () => {
		expect(parseChart('{"labels":["a"],"series":[{"values":[1,2]}]}')).toBeNull(); // length mismatch
		expect(parseChart('{"type":"pie","labels":["a","b"],"series":[{"values":[-1,2]}]}')).toBeNull();
		expect(parseChart('Mumbai: lots')).toBeNull();
		expect(parseChart('{not json')).toBeNull();
		expect(chartSvg('{"labels":["a"],"series":[{"values":[1]}],"title":"<b>x</b>"}')).toContain('&lt;b&gt;x&lt;/b&gt;');
	});
});

describe('renderDocument', () => {
	const render = (source, extra = {}) => renderDocument({ title: 'T <i>', kind: 'report', model: 'Llama', createdAt: new Date(), source, ...extra });

	test('escapes HTML and turns images into links', () => {
		let { html } = render('Hi <script>alert(1)</script> ![x](https://evil.test/p.png)');
		expect(html).not.toContain('<script>alert');
		expect(html).toContain('&lt;script&gt;');
		expect(html).not.toContain('<img');
		expect(html).toContain('<a href="https://evil.test/p.png">x</a>');
		expect(html).toContain('<title>T &lt;i&gt;</title>');
	});

	test('the CSP allows only the page\'s own script, by hash', () => {
		let { html } = render('x');
		let script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
		let hash = crypto.createHash('sha256').update(script, 'utf8').digest('base64');
		expect(CSP).toContain(`'sha256-${hash}'`);
		expect(CSP).toContain("default-src 'none'");
		expect(html.match(/<script/g)).toHaveLength(1);
	});

	test('maths, callouts, charts, code and the outline', () => {
		let { html, sections, charts } = render(
			'## One\n\n$x^2$ and $5 and $6\n\n> [!TIP]\n> Be kind\n\n```chart\nA: 1\nB: 2\n```\n\n## Two\n\n```python\nprint(1)\n```\n\n## Three\n\n$$\\frac{a}{b}$$\n');
		expect(sections).toBe(3);
		expect(charts).toBe(1);
		expect(html).toContain('<math');
		expect(html).toContain('$5 and $6');
		expect(html).toContain('class="callout callout-tip" data-label="Tip"');
		expect(html).toContain('<button type="button" data-copy>Copy</button>');
		expect(html).toContain('<nav class="toc">');
	});

	test('notes for unfinished and code-heavy documents', () => {
		expect(render('x', { partial: true }).html).toContain('stopped before it was finished');
		expect(render('x', { codeHeavy: true }).html).toContain('keeps code short');
	});
});

describe('POST /ai/chat documents', () => {
	test('a document takes 2 answers in all and is stored in S3', async () => {
		const user = await player({ llama: 10 });
		replyWith([HEADER.slice(0, 20), HEADER.slice(20), REPLY]);
		replyWith([DOC.slice(0, 30), DOC.slice(30)]);

		const res = await chat(user);
		const ev = events(res.text);
		expect(ev.map(e => e.event)).toEqual([
			'meta', 'document', 'delta', 'document_start', 'document_progress', 'document_progress', 'document_done', 'done'
		]);
		expect(ev.filter(e => e.event === 'delta').map(e => e.data.t).join('')).toBe(REPLY);
		expect(ev[1].data).toMatchObject({ kind: 'report', title: 'Indian cities', size: 'short' });
		const start = ev.find(e => e.event === 'document_start').data;
		expect(start).toMatchObject({ size: 'short', units: 1 });
		expect(start.prefix).toBe(`uploads/aidocs/${user.id}/${start.docId}/`);
		expect(ev.find(e => e.event === 'document_done').data).toMatchObject({ docId: start.docId, status: 'done', sections: 2, charts: 0 });
		expect(ev[ev.length - 1].data.spent).toBe(2);
		expect(await unitsLeft(user.id)).toBe(8);

		// The second call writes the document with the short size's cap.
		const [, docMessages, docOpts] = aiGateway.streamChat.mock.calls[1];
		expect(docOpts.maxOutputTokens).toBe(3000);
		expect(docMessages[0].content).toContain('Title: "Indian cities"');
		expect(docMessages[docMessages.length - 1]).toEqual({ role: 'user', content: 'Write the full document now.' });

		const keys = s3Mocks.putObject.mock.calls.map(c => c[0].Key);
		expect(keys).toEqual([start.prefix + 'page.html', start.prefix + 'source.md']);
		expect(s3Mocks.putObject.mock.calls[1][0].Body).toBe(DOC);

		const row = await knex('ai_documents').where({ id: start.docId }).first();
		expect(row).toMatchObject({ user_id: user.id, status: 'done', size: 'short', units: 1, kind: 'report' });
		const req = await knex('ai_requests').where({ id: row.request_id }).first();
		expect(req).toMatchObject({ status: 'done', units: 2, completion_tokens: 80 });
	});

	test('the chat reply is only the lead-in paragraph, even if the model writes on', async () => {
		const user = await player({ llama: 10 });
		replyWith([HEADER, 'Here is the report.\n\n', '### 1. Population\n\n| a | b |\n|---|---|\n']);
		replyWith([DOC]);
		let ev = events((await chat(user)).text);
		expect(ev.filter(e => e.event === 'delta').map(e => e.data.t).join('')).toBe('Here is the report.');

		replyWith([HEADER, 'This covers the cities. '.repeat(40)]);
		replyWith([DOC]);
		ev = events((await chat(user)).text);
		const lead = ev.filter(e => e.event === 'delta').map(e => e.data.t).join('');
		expect(lead.length).toBeLessThanOrEqual(500);
		expect(lead.endsWith('cities.')).toBe(true);
		expect(ev.map(e => e.event)).toContain('document_done');
	});

	test('a long document that comes out short is charged as short', async () => {
		const user = await player({ llama: 10 });
		replyWith([HEADER.replace('"short"', '"long"'), REPLY]);
		replyWith([DOC]); // usage says 40 tokens: well under the short cap
		const ev = events((await chat(user)).text);
		expect(ev.find(e => e.event === 'document_start').data).toMatchObject({ size: 'long', units: 3 });
		expect(ev.find(e => e.event === 'document_done').data).toMatchObject({ size: 'short', units: 1 });
		expect(ev[ev.length - 1].data.spent).toBe(2);
		expect(await unitsLeft(user.id)).toBe(8);
		expect(await knex('ai_documents').first()).toMatchObject({ size: 'short', units: 1 });
		const ledger = await knex('ai_credit_ledger').where({ user_id: user.id }).whereNot({ reason: 'grant' }).sum({ n: 'delta' }).first();
		expect(Number(ledger.n)).toBe(-2);
	});

	test('long takes 4 answers and the long cap', async () => {
		const user = await player({ llama: 10 });
		replyWith([HEADER.replace('"short"', '"long"'), REPLY]);
		replyWith([DOC], { usage: { promptTokens: 900, completionTokens: 5000, costUsd: 0.0002 } });
		const ev = events((await chat(user)).text);
		expect(ev.find(e => e.event === 'document_start').data).toMatchObject({ size: 'long', units: 3 });
		expect(aiGateway.streamChat.mock.calls[1][2].maxOutputTokens).toBe(8000);
		expect(ev[ev.length - 1].data.spent).toBe(4);
		expect(await unitsLeft(user.id)).toBe(6);
	});

	test('extra answers can come from several lots', async () => {
		const user = await player({ llama: 2 });
		await aiCredits.grant(null, user.id, { modelKey: 'llama', units: 2, validDays: 60, source: 'gift', sourceRef: `g${++seq}` });
		replyWith([HEADER.replace('"short"', '"long"'), REPLY]);
		replyWith([DOC], { usage: { promptTokens: 900, completionTokens: 5000, costUsd: 0.0002 } });
		const ev = events((await chat(user)).text);
		expect(ev[ev.length - 1].data.spent).toBe(4);
		expect(await unitsLeft(user.id)).toBe(0);
	});

	test('long falls back to short when the balance is short', async () => {
		const user = await player({ llama: 3 });
		replyWith([HEADER.replace('"short"', '"long"'), REPLY]);
		replyWith([DOC]);
		const ev = events((await chat(user)).text);
		expect(ev.find(e => e.event === 'document_start').data).toMatchObject({ size: 'short', units: 1 });
		expect(aiGateway.streamChat.mock.calls[1][2].maxOutputTokens).toBe(3000);
		expect(await unitsLeft(user.id)).toBe(1);
	});

	test('with only 1 answer the chat reply stands and no document is written', async () => {
		const user = await player({ llama: 1 });
		replyWith([HEADER, REPLY]);
		const ev = events((await chat(user)).text);
		expect(ev.map(e => e.event)).toEqual(['meta', 'document', 'delta', 'document_skipped', 'done']);
		expect(ev[3].data).toEqual({ reason: 'balance', needed: 1 });
		expect(aiGateway.streamChat).toHaveBeenCalledTimes(1);
		expect(ev[4].data.spent).toBe(1);
		expect(await knex('ai_documents')).toHaveLength(0);
	});

	test('a failed document gives its extra answers back; the chat reply is charged', async () => {
		const user = await player({ llama: 10 });
		replyWith([HEADER, REPLY]);
		failWith(new aiGateway.GatewayError(502, 'stream_broken', 'broke'), ['## Overview\n']);
		const ev = events((await chat(user)).text);
		expect(ev.map(e => e.event)).toContain('document_failed');
		expect(ev.find(e => e.event === 'document_failed').data).toEqual({ code: 'model_unavailable', refunded: true });
		expect(ev[ev.length - 1]).toMatchObject({ event: 'done', data: { spent: 1 } });
		expect(await unitsLeft(user.id)).toBe(9);
		expect((await knex('ai_documents').first()).status).toBe('failed');
		expect(s3Mocks.putObject).not.toHaveBeenCalled();
	});

	test('an S3 failure gives the extra answers back', async () => {
		const user = await player({ llama: 10 });
		replyWith([HEADER, REPLY]);
		replyWith([DOC]);
		s3Mocks.putObject.mockRejectedValueOnce(new Error('S3 down'));
		const ev = events((await chat(user)).text);
		expect(ev.find(e => e.event === 'document_failed').data).toEqual({ code: 'store_failed', refunded: true });
		expect(await unitsLeft(user.id)).toBe(9);
	});

	test('a cut-off or mostly-code document is kept as partial and charged', async () => {
		const user = await player({ llama: 10 });
		replyWith([HEADER, REPLY]);
		replyWith(['## Code\n\n```js\n' + 'let a = 1;\n'.repeat(20) + '```\n\nDone.\n']);
		let ev = events((await chat(user)).text);
		expect(ev.find(e => e.event === 'document_done').data.status).toBe('partial');
		expect(s3Mocks.putObject.mock.calls[0][0].Body).toContain('keeps code short');
		expect(await unitsLeft(user.id)).toBe(8);

		replyWith([HEADER, REPLY]);
		replyWith([DOC], { finishReason: 'length' });
		ev = events((await chat(user)).text);
		expect(ev.find(e => e.event === 'document_done').data.status).toBe('partial');
	});

	test('a chart fenced as json is a chart, not a mostly-code document', async () => {
		const user = await player({ llama: 10 });
		replyWith([HEADER, REPLY]);
		replyWith([MESSY]);
		const ev = events((await chat(user)).text);
		expect(ev.find(e => e.event === 'document_done').data).toMatchObject({ status: 'done', charts: 1 });
		const page = s3Mocks.putObject.mock.calls.find(c => c[0].Key.endsWith('page.html'))[0].Body;
		expect(page).not.toContain('keeps code short');
		const source = s3Mocks.putObject.mock.calls.find(c => c[0].Key.endsWith('source.md'))[0].Body;
		expect(source).toContain('```chart');
	});

	test('a code "document" is plain text, and group answers never become documents', async () => {
		const user = await player({ llama: 10 });
		const codeHeader = '@document {"kind":"code","title":"App"}\n';
		replyWith([codeHeader, 'code here']);
		let ev = events((await chat(user)).text);
		expect(ev.map(e => e.event)).toEqual(['meta', 'delta', 'delta', 'done']);
		expect(ev.filter(e => e.event === 'delta').map(e => e.data.t).join('')).toBe(codeHeader + 'code here');

		replyWith([HEADER, REPLY]);
		ev = events((await request().post('/ai/chat').set(auth(user)).send({
			requestId: rid(), purpose: 'catch_up', model: 'llama', context: { messages: [{ sender: 'A', text: 'hi' }] }
		})).text);
		expect(ev.map(e => e.event)).toEqual(['meta', 'delta', 'delta', 'done']);
		expect(aiGateway.streamChat).toHaveBeenCalledTimes(2);
	});

	test('the prompts carry the coding policy, and only thread and private ask offer documents', () => {
		for (const p of ['thread', 'private_ask', 'group_ask', 'direct_ask']) expect(SYSTEM[p]).toContain('code editor');
		expect(SYSTEM.thread).toContain('@document');
		expect(SYSTEM.private_ask).toContain('@document');
		expect(SYSTEM.group_ask).not.toContain('@document');
		expect(SYSTEM.direct_ask).not.toContain('@document');
		expect(SYSTEM.catch_up).not.toContain('@document');
	});

	test('GET /ai/models says what documents cost', async () => {
		const user = await player();
		const res = await request().get('/ai/models').set(auth(user));
		expect(res.body.documents).toEqual({ kinds: ['report', 'study', 'letter', 'data', 'guide'], answers: { short: 2, long: 4 } });
	});
});

describe('POST /ai/documents/url', () => {
	test('signs a short GET for a document file, like chat media', async () => {
		const user = await player();
		const prefix = `uploads/aidocs/77/${crypto.randomUUID()}/`;
		const res = await request().post('/ai/documents/url').set(auth(user)).send({ prefix });
		expect(res.status).toBe(200);
		expect(res.body.url).toBe('https://mock-s3-url.test/signed');
		expect(getSignedUrl).toHaveBeenCalledWith(...signedWith(GetObjectCommand, { Key: prefix + 'page.html' }, 300));

		await request().post('/ai/documents/url').set(auth(user)).send({ prefix, file: 'source' });
		expect(getSignedUrl).toHaveBeenLastCalledWith(...signedWith(GetObjectCommand, { Key: prefix + 'source.md' }, 300));
	});

	test('refuses anything that is not a document file', async () => {
		const user = await player();
		const good = `uploads/aidocs/77/${crypto.randomUUID()}/`;
		for (const body of [{ prefix: 'uploads/media/77/x/' }, { prefix: good + '../' }, { prefix: good, file: 'zip' }, { prefix: { a: 1 } }, {}]) {
			const res = await request().post('/ai/documents/url').set(auth(user)).send(body);
			expect(res.status).toBe(400);
		}
		expect(getSignedUrl).not.toHaveBeenCalled();
		expect((await request().post('/ai/documents/url').send({ prefix: good })).status).toBe(401);
	});
});

describe('daily fair-use cap', () => {
	afterEach(() => { config.aiDailyLimit = 100; });

	test('refuses past the cap with nothing taken; refunded answers do not count', async () => {
		config.aiDailyLimit = 2;
		const user = await player({ llama: 10 });
		replyWith(['a']);
		await chat(user);
		failWith(new aiGateway.GatewayError(502, 'x', 'x'));
		await chat(user); // failed and refunded: not counted
		replyWith(['b']);
		await chat(user);
		const res = await chat(user);
		expect(res.status).toBe(429);
		expect(res.body.code).toBe('daily_limit');
		expect(await unitsLeft(user.id)).toBe(8);
	});
});

describe('deletion and reset', () => {
	async function withDocument(user) {
		replyWith([HEADER, REPLY]);
		replyWith([DOC]);
		await chat(user);
		s3Mocks.putObject.mockClear();
		return knex('ai_documents').where({ user_id: user.id }).first();
	}

	test('account deletion empties the S3 files, then deletes the rows', async () => {
		const user = await player({ llama: 10 });
		const doc = await withDocument(user);
		const [requestId] = await knex('deletion_requests').insert({ phone: user.phone });

		await processDeletion(requestId);

		expect(s3Mocks.putObject.mock.calls.map(c => [c[0].Key, c[0].Body])).toEqual([
			[doc.s3_prefix + 'page.html', ''], [doc.s3_prefix + 'source.md', '']
		]);
		expect(await knex('ai_documents')).toHaveLength(0);
	});

	test('an S3 failure aborts the deletion with the rows kept', async () => {
		const user = await player({ llama: 10 });
		await withDocument(user);
		const [requestId] = await knex('deletion_requests').insert({ phone: user.phone });
		s3Mocks.putObject.mockRejectedValueOnce(new Error('S3 down'));

		await expect(processDeletion(requestId)).rejects.toThrow('S3 down');
		expect(await knex('ai_documents')).toHaveLength(1);
		expect(await knex('jcusers').where({ id: user.id }).first()).toBeDefined();
	});

	test('admin reset empties the files and clears the rows', async () => {
		const admin = await createAdmin();
		await createTestUser(); // user 1 (Team JewelChat) can't be reset
		const user = await player({ llama: 10 });
		const doc = await withDocument(user);

		await resetUser(user.id, { adminId: admin.id });

		expect(s3Mocks.putObject.mock.calls.map(c => c[0].Key)).toEqual([doc.s3_prefix + 'page.html', doc.s3_prefix + 'source.md']);
		expect(await knex('ai_documents')).toHaveLength(0);
	});
});
