'use strict';

// Unit tests for utils/twoFactorSms.js. node-fetch is auto-mocked (__mocks__/node-fetch.js).
// The helper isn't called from any route while the 2factor.in account is inactive.

const config = require('../utils/config');
const fetch = require('node-fetch');
const twoFactorSms = require('../utils/twoFactorSms');

describe('twoFactorSms', () => {
  const originalKey = config.twoFactorApiKey;
  afterEach(() => { config.twoFactorApiKey = originalKey; });
  beforeEach(() => fetch.mockClear());

  test('sendOtp builds the OTP template URL from the configured key', async () => {
    config.twoFactorApiKey = 'test-2factor-key';

    await twoFactorSms.sendOtp(919000000501, 'abc123');

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('https://2factor.in/API/V1/test-2factor-key/SMS/919000000501/abc123/JewelChatRegistrationOTP');
  });

  test('with no key, skips the send and warns once without a URL', async () => {
    config.twoFactorApiKey = null;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await twoFactorSms.sendTemplate({ TemplateName: 'JCinvitation' });

      expect(result).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0].join(' ')).toMatch(/TWOFACTOR_API_KEY/);
      expect(warn.mock.calls[0].join(' ')).not.toMatch(/https?:/);
    } finally {
      warn.mockRestore();
    }
  });
});
