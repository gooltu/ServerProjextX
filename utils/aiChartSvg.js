'use strict';

// Charts in Jewel AI documents, drawn as static SVG on the server so the page needs no chart
// script and prints as it is. A ```chart block holds either JSON
//   {"type":"bar|line|pie","title":"...","labels":["..."],"series":[{"name":"...","values":[1,2]}]}
// or "Label: number" lines (an optional "title: ..." line first), which make a bar chart.
// Colours come from CSS classes (.s0-.s3), so the page's theme applies.

const TYPES = ['bar', 'line', 'pie'];
const MAX_LABELS = 24;
const MAX_SERIES = 4;
const MAX_TEXT = 60;
const W = 340;

function esc(s) {
	return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function clip(s, n) {
	s = String(s);
	return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// "1,234.5", "12%", "₹ 40" -> number; anything else -> null.
function parseNumber(v) {
	if (typeof v === 'number') return Number.isFinite(v) ? v : null;
	if (typeof v !== 'string') return null;
	let s = v.trim().replace(/^[₹$€£]\s*/, '').replace(/%$/, '').replace(/,(?=\d{2,3}(\D|$))/g, '');
	if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
	return Number(s);
}

function text(v) {
	return typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, MAX_TEXT) : '';
}

function fromLines(src) {
	let title = '';
	let labels = [], values = [];
	for (let raw of src.split('\n')) {
		let line = raw.trim();
		if (!line) continue;
		let m = /^(.+?)\s*:\s*(.+)$/.exec(line);
		if (!m) return null;
		if (!labels.length && !title && /^title$/i.test(m[1])) { title = text(m[2]); continue; }
		let n = parseNumber(m[2]);
		if (n === null) return null;
		labels.push(text(m[1]));
		values.push(n);
	}
	return { type: 'bar', title, labels, series: [{ name: '', values }] };
}

/**
 * @returns {{ type, title, labels: string[], series: Array<{ name, values: number[] }> }|null}
 *   null when the block isn't a chart this renderer accepts
 */
function parseChart(src) {
	let spec;
	let trimmed = String(src || '').trim();
	if (trimmed.startsWith('{')) {
		let json;
		try { json = JSON.parse(trimmed); } catch (e) { return null; }
		if (!json || typeof json !== 'object') return null;
		let series = Array.isArray(json.series) ? json.series : null;
		if (!series && Array.isArray(json.values)) series = [{ name: '', values: json.values }];
		if (!series || !Array.isArray(json.labels)) return null;
		spec = {
			type: TYPES.includes(json.type) ? json.type : 'bar',
			title: text(json.title),
			labels: json.labels.map(text),
			series: series.map(s => ({
				name: text(s && s.name),
				values: Array.isArray(s && s.values) ? s.values.map(parseNumber) : []
			}))
		};
	} else {
		spec = fromLines(trimmed);
		if (!spec) return null;
	}

	let n = spec.labels.length;
	if (n < 1 || n > MAX_LABELS || spec.series.length < 1 || spec.series.length > MAX_SERIES) return null;
	if (spec.series.some(s => s.values.length !== n || s.values.some(v => v === null))) return null;
	if (spec.type === 'pie') {
		if (spec.series.length !== 1 || spec.series[0].values.some(v => v < 0)) return null;
		if (spec.series[0].values.reduce((a, b) => a + b, 0) <= 0) return null;
	}
	return spec;
}

function fmt(v) {
	let a = Math.abs(v);
	if (a >= 1e7) return (v / 1e7).toFixed(a >= 1e8 ? 0 : 1).replace(/\.0$/, '') + ' Cr';
	if (a >= 1e5) return (v / 1e5).toFixed(a >= 1e6 ? 0 : 1).replace(/\.0$/, '') + ' L';
	if (Number.isInteger(v)) return v.toLocaleString('en-IN');
	return Number(v.toFixed(2)).toLocaleString('en-IN');
}

function niceTicks(min, max, count = 4) {
	if (min === max) { max = min + 1; }
	let span = max - min;
	let step = Math.pow(10, Math.floor(Math.log10(span / count)));
	for (let m of [1, 2, 2.5, 5, 10]) { if (span / (step * m) <= count) { step *= m; break; } }
	let lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
	let ticks = [];
	for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toFixed(10)));
	return ticks;
}

function legend(spec, y) {
	if (spec.series.length < 2) return { svg: '', height: 0 };
	let x = 8, out = '';
	spec.series.forEach((s, i) => {
		out += `<rect class="s${i}" x="${x}" y="${y}" width="10" height="10" rx="2"/>` +
			`<text class="lbl" x="${x + 14}" y="${y + 9}">${esc(clip(s.name || `Series ${i + 1}`, 18))}</text>`;
		x += 24 + Math.min(18, (s.name || 'Series 1').length) * 6.5;
	});
	return { svg: out, height: 20 };
}

function bar(spec) {
	let n = spec.labels.length, k = spec.series.length;
	let all = spec.series.flatMap(s => s.values);
	let min = Math.min(0, ...all), max = Math.max(0, ...all);
	if (min === max) max = 1;
	let labelW = 104, valueW = 56, plotX = labelW + 8, plotW = W - plotX - valueW;
	let barH = k === 1 ? 16 : 10, rowH = k * barH + 12;
	let zero = plotX + ((0 - min) / (max - min)) * plotW;
	let out = '';
	let y = 4;
	for (let i = 0; i < n; i++) {
		out += `<text class="lbl" x="${labelW}" y="${y + (k * barH) / 2 + 4}" text-anchor="end">${esc(clip(spec.labels[i], 16))}</text>`;
		spec.series.forEach((s, j) => {
			let v = s.values[i];
			let x1 = plotX + ((Math.min(v, 0) - min) / (max - min)) * plotW;
			let x2 = plotX + ((Math.max(v, 0) - min) / (max - min)) * plotW;
			let by = y + j * barH;
			out += `<rect class="s${j}" x="${x1.toFixed(1)}" y="${by}" width="${Math.max(1, x2 - x1).toFixed(1)}" height="${barH - 2}" rx="3"/>`;
			out += `<text class="val" x="${W - 4}" y="${by + barH - 4}" text-anchor="end">${esc(fmt(v))}</text>`;
		});
		y += rowH;
	}
	if (min < 0) out += `<line class="axis" x1="${zero.toFixed(1)}" y1="0" x2="${zero.toFixed(1)}" y2="${y}"/>`;
	let lg = legend(spec, y + 4);
	return { body: out + lg.svg, height: y + lg.height + 4 };
}

function line(spec) {
	let n = spec.labels.length;
	let all = spec.series.flatMap(s => s.values);
	let ticks = niceTicks(Math.min(...all), Math.max(...all));
	let lo = ticks[0], hi = ticks[ticks.length - 1];
	let plotX = 48, plotY = 8, plotW = W - plotX - 10, plotH = 150;
	let xAt = i => plotX + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
	let yAt = v => plotY + plotH - ((v - lo) / (hi - lo)) * plotH;
	let out = '';
	for (let t of ticks) {
		let y = yAt(t).toFixed(1);
		out += `<line class="grid" x1="${plotX}" y1="${y}" x2="${plotX + plotW}" y2="${y}"/>` +
			`<text class="lbl" x="${plotX - 6}" y="${Number(y) + 4}" text-anchor="end">${esc(fmt(t))}</text>`;
	}
	let every = Math.ceil(n / 6);
	for (let i = 0; i < n; i += every) {
		let anchor = n > 1 && i === n - 1 ? 'end' : i === 0 && n > 1 ? 'start' : 'middle';
		out += `<text class="lbl" x="${xAt(i).toFixed(1)}" y="${plotY + plotH + 16}" text-anchor="${anchor}">${esc(clip(spec.labels[i], 10))}</text>`;
	}
	if ((n - 1) % every !== 0)
		out += `<text class="lbl" x="${xAt(n - 1).toFixed(1)}" y="${plotY + plotH + 16}" text-anchor="end">${esc(clip(spec.labels[n - 1], 10))}</text>`;
	spec.series.forEach((s, j) => {
		let pts = s.values.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');
		out += `<polyline class="ln s${j}" points="${pts}"/>`;
		if (n <= 12) s.values.forEach((v, i) => { out += `<circle class="s${j}" cx="${xAt(i).toFixed(1)}" cy="${yAt(v).toFixed(1)}" r="3"/>`; });
	});
	let h = plotY + plotH + 24;
	let lg = legend(spec, h);
	return { body: out + lg.svg, height: h + lg.height + 4 };
}

function pie(spec) {
	let values = spec.series[0].values;
	let total = values.reduce((a, b) => a + b, 0);
	let cx = 90, cy = 90, r = 80;
	let out = '';
	let a0 = -Math.PI / 2;
	values.forEach((v, i) => {
		if (v <= 0) return;
		let cls = `p${i % 8}`;
		if (v === total) {
			out += `<circle class="${cls}" cx="${cx}" cy="${cy}" r="${r}"/>`;
			return;
		}
		let a1 = a0 + (v / total) * Math.PI * 2;
		let large = a1 - a0 > Math.PI ? 1 : 0;
		let p = (a) => `${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`;
		out += `<path class="${cls}" d="M${cx},${cy} L${p(a0)} A${r},${r} 0 ${large} 1 ${p(a1)} Z"/>`;
		a0 = a1;
	});
	let rows = Math.min(values.length, 10);
	let ly = Math.max(8, cy - (rows * 18) / 2);
	for (let i = 0; i < rows; i++) {
		let pct = Math.round((values[i] / total) * 1000) / 10;
		out += `<rect class="p${i % 8}" x="190" y="${ly + i * 18}" width="10" height="10" rx="2"/>` +
			`<text class="lbl" x="206" y="${ly + i * 18 + 9}">${esc(clip(spec.labels[i], 14))} ${pct}%</text>`;
	}
	return { body: out, height: Math.max(180, ly + rows * 18) };
}

/** The chart as an SVG figure, or null when the block isn't a valid chart. */
function chartSvg(src) {
	let spec = parseChart(src);
	if (!spec) return null;
	let { body, height } = spec.type === 'line' ? line(spec) : spec.type === 'pie' ? pie(spec) : bar(spec);
	let title = spec.title ? `<figcaption>${esc(spec.title)}</figcaption>` : '';
	let label = esc(spec.title || 'Chart');
	return `<figure class="chart">${title}<svg viewBox="0 0 ${W} ${Math.ceil(height)}" role="img" aria-label="${label}" xmlns="http://www.w3.org/2000/svg">${body}</svg></figure>`;
}

module.exports = { chartSvg, parseChart, parseNumber };
