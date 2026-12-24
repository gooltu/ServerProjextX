'use strict';

// 2factor.in SMS sends. The API key sits in the URL path, so nothing here logs a URL or a
// node-fetch error message (which embeds the URL): only the error's name/code.

let nodefetch = require('node-fetch');
let config = require('./config');

const BASE = 'https://2factor.in/API/V1/';

function send(label, path, options) {
	if (!config.twoFactorApiKey) {
		console.warn(`2factor SMS skipped (${label}): TWOFACTOR_API_KEY is not set`);
		return Promise.resolve(null);
	}

	return nodefetch(BASE + encodeURIComponent(config.twoFactorApiKey) + '/' + path, options)
		.then(res => res.json())
		.then(json => {
			if (json && json.Status !== 'Success')
				console.error(`2factor SMS failed (${label}): ${json.Status} ${json.Details || ''}`);
			return json;
		})
		.catch(err => {
			console.error(`2factor SMS request failed (${label}): ${err.type || err.code || err.name || 'error'}`);
			return null;
		});
}

// OTP SMS via the JewelChatRegistrationOTP template.
exports.sendOtp = function (phone, code) {
	return send('otp', 'SMS/' + encodeURIComponent(phone) + '/' + encodeURIComponent(code) + '/JewelChatRegistrationOTP', {
		headers: { 'cache-control': 'no-cache' },
	});
};

// Transactional template SMS (e.g. JCinvitation).
exports.sendTemplate = function (body) {
	return send('template ' + body.TemplateName, 'ADDON_SERVICES/SEND/TSMS', {
		method: 'post',
		body: JSON.stringify(body),
		headers: { 'cache-control': 'no-cache' },
	});
};
