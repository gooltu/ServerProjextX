'use strict';

// Pure mapper from a MongooseIM mod_push_service_mongoosepush v3 request
// (POST <prefix>v3/notification/<device_id>) to a firebase-admin
// messaging().send() payload. Kept free of DB/network so it can be unit tested
// against captured payloads.
//
// v3 body shape (built by mod_push_service_mongoosepush from XEP-0357's
// publish-options + mod_event_pusher_push's default plugin):
//   { service: 'fcm', mode: 'prod'|'dev',
//     alert: { title: <sender>, body: <message text>, badge: <count>, tag?: ... },
//     priority?: 'normal'|'high', topic?: ... }
// alert.title is the bare sender JID for 1:1 chat (`<userId>@jewelchat.net`)
// and the room JID for MUC Light groupchat (`<room>@muclight.jewelchat.net`,
// sometimes with the occupant as resource). Both are handled.

const GROUP_DOMAIN_PREFIX = 'muclight.';
const ANDROID_CHANNEL_ID = 'messages';
const FALLBACK_BODY = 'New message';

function parseSender(alertTitle) {
  const raw = typeof alertTitle === 'string' ? alertTitle.trim() : '';
  const slash = raw.indexOf('/');
  const bare = slash >= 0 ? raw.slice(0, slash) : raw;
  const resource = slash >= 0 ? raw.slice(slash + 1) : null;
  const at = bare.indexOf('@');
  const node = at >= 0 ? bare.slice(0, at) : bare;
  const domain = at >= 0 ? bare.slice(at + 1) : '';
  const isGroup = domain.startsWith(GROUP_DOMAIN_PREFIX);

  // For groups the occupant (sender) may arrive as the resource: either a full
  // JID or just the user's node.
  let senderUserId = null;
  if (isGroup) {
    if (resource) senderUserId = resource.split('@')[0] || null;
  } else if (/^\d+$/.test(node)) {
    senderUserId = node;
  }

  return { bareJid: bare, isGroup, senderUserId };
}

/**
 * @param {object} args
 * @param {string} args.deviceToken FCM registration token (the :deviceid path param)
 * @param {object} args.payload MongooseIM v3 request body
 * @param {string|null} args.senderName resolved display name of the sender, if known
 * @returns {object|null} firebase-admin Message, or null if the payload is unusable
 */
function buildFcmMessage({ deviceToken, payload, senderName }) {
  if (!deviceToken || !payload || typeof payload !== 'object') return null;

  const alert = payload.alert || {};
  const sender = parseSender(alert.title);
  if (!sender.bareJid) return null;

  const body = typeof alert.body === 'string' && alert.body.trim() ? alert.body : FALLBACK_BODY;

  let title;
  if (sender.isGroup) {
    title = senderName ? `${senderName} (group)` : 'New group message';
  } else {
    title = senderName || 'New message';
  }

  return {
    token: deviceToken,
    notification: { title, body },
    // FCM data values must all be strings. The app's notification-tap handler
    // (src/notifications/pushNotifications.ts) reads exactly these keys.
    data: {
      chatRoomJid: sender.bareJid,
      title: sender.isGroup ? '' : (senderName || ''),
      isGroup: sender.isGroup ? 'true' : 'false'
    },
    android: {
      priority: 'high',
      notification: {
        channelId: ANDROID_CHANNEL_ID,
        // One notification per conversation, newer replaces older.
        tag: sender.bareJid
      }
    }
  };
}

module.exports = { buildFcmMessage, parseSender };
