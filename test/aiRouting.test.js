'use strict';

// Which lot pays (utils/aiRouting.js), with a catalog that has a Smart model. Pure; no DB use.

jest.mock('../utils/aiCatalog', () => {
	const m = (key, tier, inUsd, kind = 'chat') => ({ key, tier, kind, enabled: true, expectedUsd: { in: inUsd, out: inUsd } });
	const MODELS = { cheap: m('cheap', 'fast', 0.01), dear: m('dear', 'fast', 1), smart: m('smart', 'smart', 0.01), pic: m('pic', 'fast', 0.01, 'image'), off: { ...m('off', 'fast', 0.001), enabled: false } };
	return { MODELS, getModel: (k) => MODELS[k] || null, isAvailable: (k) => Boolean(MODELS[k] && MODELS[k].enabled) };
});

const { pickLot } = require('../utils/aiRouting');

const lot = (id, model_key, expires_ts, units_left = 5) => ({ id, model_key, expires_ts, units_left });

test('Auto never spends Smart, even when it expires first', () => {
	expect(pickLot([lot(1, 'smart', 100), lot(2, 'dear', 200)], 'auto')).toMatchObject({ id: 2 });
	expect(pickLot([lot(1, 'smart', 100)], 'auto')).toBeNull();
});

test('Auto takes the soonest expiry, then the cheaper model, then the older lot', () => {
	expect(pickLot([lot(1, 'cheap', 300), lot(2, 'dear', 200)], 'auto')).toMatchObject({ id: 2 });
	expect(pickLot([lot(1, 'dear', 200), lot(2, 'cheap', 200)], 'auto')).toMatchObject({ id: 2 });
	expect(pickLot([lot(9, 'cheap', 200), lot(3, 'cheap', 200)], 'auto')).toMatchObject({ id: 3 });
});

test('an explicit pick uses only that model', () => {
	expect(pickLot([lot(1, 'cheap', 100), lot(2, 'smart', 300)], 'smart')).toMatchObject({ id: 2 });
	expect(pickLot([lot(1, 'cheap', 100)], 'dear')).toBeNull();
});

test('skips disabled models, other kinds and lots without enough units', () => {
	expect(pickLot([lot(1, 'off', 1), lot(2, 'pic', 1), lot(3, 'cheap', 9)], 'auto')).toMatchObject({ id: 3 });
	expect(pickLot([lot(1, 'cheap', 1, 2)], 'auto', { units: 3 })).toBeNull();
	expect(pickLot([lot(1, 'pic', 1)], 'auto', { kind: 'image' })).toMatchObject({ id: 1 });
});
