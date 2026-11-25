'use strict';

let path = require('path');
let knex = require('../db/knex');

// Public, unauthenticated web pages Google Play requires: privacy policy, terms, and a way to
// request account deletion without the app. Deletion is request-based (processed by an admin
// via routes/admin.js or scripts/process-deletion.js) rather than self-serve, because sign-in
// OTP verification isn't real yet - a self-serve web delete would let anyone delete anyone.

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

let legal = module.exports;

legal.privacy = function (req, res) {
	res.sendFile(path.join(PUBLIC_DIR, 'privacy.html'));
};

legal.terms = function (req, res) {
	res.sendFile(path.join(PUBLIC_DIR, 'terms.html'));
};

function escapeHtml(s) {
	return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Accepts "+91 98765 43210", "9876543210", "919876543210" -> 919876543210 (matches jcusers.phone).
function normalizePhone(input) {
	const digits = String(input || '').replace(/\D/g, '');
	if (digits.length === 10) return '91' + digits;
	if (digits.length === 12 && digits.startsWith('91')) return digits;
	return null;
}
legal.normalizePhone = normalizePhone;

function page(title, inner) {
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><link rel="stylesheet" href="/legal.css"></head>
<body><main>${inner}</main></body></html>`;
}

function formPage({ phone = '', error = null } = {}) {
	return page('Delete your Jewel Chat account', `
<h1>Delete your Jewel Chat account</h1>
<p>Use this form to ask us to permanently delete your Jewel Chat account and its data. You don't need the app installed.</p>
<div class="notice">
  <p><strong>What gets deleted:</strong> your profile (name, status, photo, address, date of birth, gender, UPI ID), jewels, game progress, wallet and rewards history, referrals, server message archive, contacts list, group memberships and push-notification tokens.</p>
  <p><strong>What we can't delete:</strong> messages and media you already sent stay on the devices of the people who received them.</p>
  <p>We process requests within 7 days. This can't be undone.</p>
</div>
<form method="post" action="/account/delete">
  ${error ? `<p role="alert"><strong>${escapeHtml(error)}</strong></p>` : ''}
  <label for="phone">Phone number registered with Jewel Chat</label>
  <input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" required placeholder="+91 98765 43210" value="${escapeHtml(phone)}">
  <label for="reason">Reason (optional)</label>
  <textarea id="reason" name="reason" rows="3" maxlength="1000"></textarea>
  <button type="submit">Request account deletion</button>
</form>
<p class="muted">See our <a href="/privacy">Privacy Policy</a>.</p>`);
}

legal.deleteAccountForm = function (req, res) {
	res.type('html').send(formPage({ phone: typeof req.query.phone === 'string' ? req.query.phone : '' }));
};

legal.submitDeleteAccount = function (req, res, next) {
	const phone = normalizePhone(req.body && req.body.phone);
	if (!phone)
		return res.status(400).type('html').send(formPage({ phone: (req.body && req.body.phone) || '', error: 'Enter a valid Indian mobile number.' }));

	const reason = req.body && typeof req.body.reason === 'string' ? req.body.reason.slice(0, 1000) : null;

	// Same response whether or not the number has an account, so the form can't be used to
	// check who is registered.
	knex('deletion_requests').insert({ phone, reason: reason || null })
		.then(() => {
			res.type('html').send(page('Deletion requested', `
<h1>Request received</h1>
<p>If an account exists for this number, it will be permanently deleted within 7 days.</p>
<p class="muted">Questions? <a href="mailto:support@jewelchat.net">support@jewelchat.net</a></p>`));
		})
		.catch(err => next(err));
};
