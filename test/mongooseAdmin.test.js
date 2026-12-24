'use strict';

// Unit tests for utils/mongooseAdmin.js. Every other test file mocks this module out, so this is
// the only coverage of the ASG instance lookup, node failover and GraphQL response handling.
// node-fetch is auto-mocked (__mocks__/node-fetch.js); the EC2 client is mocked here. Its
// send() hands a DescribeInstancesCommand's input to mockDescribeInstances.

const mockDescribeInstances = jest.fn();
const mockInstanceRole = { instanceRole: true };
jest.mock('@aws-sdk/credential-providers', () => ({ fromInstanceMetadata: jest.fn(() => mockInstanceRole) }));
jest.mock('@aws-sdk/client-ec2', () => {
  const actual = jest.requireActual('@aws-sdk/client-ec2');
  return {
    DescribeInstancesCommand: actual.DescribeInstancesCommand,
    EC2Client: jest.fn(() => ({
      send: command => command instanceof actual.DescribeInstancesCommand
        ? mockDescribeInstances(command.input)
        : Promise.reject(new Error(`EC2 mock: no handler for ${command.constructor.name}`))
    }))
  };
});

const { EC2Client } = require('@aws-sdk/client-ec2');
const { fromInstanceMetadata } = require('@aws-sdk/credential-providers');

const fetch = require('node-fetch');
const config = require('../utils/config');
const mongooseAdmin = require('../utils/mongooseAdmin');

const ORIGINAL = {
  url: config.mongooseAdminUrl,
  asg: config.mongooseAdminAsgName,
  port: config.mongooseAdminPort,
  user: config.mongooseAdminUser,
  pass: config.mongooseAdminPassword
};

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)) };
}

function instances(...ips) {
  return Promise.resolve({ Reservations: [{ Instances: ips.map(ip => ({ PrivateIpAddress: ip })) }] });
}

beforeEach(() => {
  fetch.mockReset();
  mockDescribeInstances.mockReset();
  Object.assign(config, {
    mongooseAdminUrl: 'http://mim.test:5551/api/graphql',
    mongooseAdminAsgName: 'mongooseim-asg',
    mongooseAdminPort: 5551,
    mongooseAdminUser: 'admin',
    mongooseAdminPassword: 'secret'
  });
});

afterAll(() => {
  Object.assign(config, {
    mongooseAdminUrl: ORIGINAL.url,
    mongooseAdminAsgName: ORIGINAL.asg,
    mongooseAdminPort: ORIGINAL.port,
    mongooseAdminUser: ORIGINAL.user,
    mongooseAdminPassword: ORIGINAL.pass
  });
});

describe('graphql transport', () => {
  test('uses MIM_ADMIN_URL with basic auth and skips the ASG lookup', async () => {
    fetch.mockResolvedValueOnce(reply(200, { data: { account: { removeUser: { jid: '42@jewelchat.net', message: 'ok' } } } }));

    const result = await mongooseAdmin.removeUser(42);

    expect(result).toEqual({ jid: '42@jewelchat.net', message: 'ok' });
    expect(mockDescribeInstances).not.toHaveBeenCalled();
    const [url, opts] = fetch.mock.calls[0];
    expect(url).toBe('http://mim.test:5551/api/graphql');
    expect(opts.headers.Authorization).toBe(`Basic ${Buffer.from('admin:secret').toString('base64')}`);
    expect(JSON.parse(opts.body).variables).toEqual({ user: `42@${config.xmppDomain}` });
  });

  test('without MIM_ADMIN_URL, finds running instances of the ASG and calls one by private IP', async () => {
    config.mongooseAdminUrl = null;
    mockDescribeInstances.mockReturnValueOnce(instances('10.0.1.5', '10.0.2.6'));
    fetch.mockResolvedValueOnce(reply(200, { data: { account: { removeUser: { jid: 'x', message: 'ok' } } } }));

    await mongooseAdmin.removeUser(7);

    expect(mockDescribeInstances).toHaveBeenCalledWith({
      Filters: [
        { Name: 'tag:aws:autoscaling:groupName', Values: ['mongooseim-asg'] },
        { Name: 'instance-state-name', Values: ['running'] }
      ]
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('http://10.0.1.5:5551/api/graphql');
    // The instance role, never the default chain (which would find the S3 uploader's static keys).
    expect(EC2Client).toHaveBeenCalledWith({ region: process.env.AWS_REGION, credentials: mockInstanceRole });
    expect(fromInstanceMetadata).toHaveBeenCalled();
  });

  test('moves to the next node only when the first cannot be reached', async () => {
    config.mongooseAdminUrl = null;
    mockDescribeInstances.mockReturnValueOnce(instances('10.0.1.5', '10.0.2.6'));
    fetch
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
      .mockResolvedValueOnce(reply(200, { data: { account: { removeUser: { jid: 'x', message: 'ok' } } } }));

    await mongooseAdmin.removeUser(7);

    expect(fetch.mock.calls.map(c => c[0])).toEqual([
      'http://10.0.1.5:5551/api/graphql',
      'http://10.0.2.6:5551/api/graphql'
    ]);
  });

  test('a node that answers with an error is not retried elsewhere (no double mutation)', async () => {
    config.mongooseAdminUrl = null;
    mockDescribeInstances.mockReturnValueOnce(instances('10.0.1.5', '10.0.2.6'));
    fetch.mockResolvedValueOnce(reply(503, 'busy'));

    await expect(mongooseAdmin.removeUser(7)).rejects.toThrow('MongooseIM admin API HTTP 503: busy');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('throws when every node is unreachable', async () => {
    config.mongooseAdminUrl = null;
    mockDescribeInstances.mockReturnValueOnce(instances('10.0.1.5'));
    fetch.mockRejectedValueOnce(new Error('ETIMEDOUT'));

    await expect(mongooseAdmin.removeUser(7)).rejects.toThrow('MongooseIM admin API unreachable: ETIMEDOUT');
  });

  test('throws when the ASG has no running instances', async () => {
    config.mongooseAdminUrl = null;
    mockDescribeInstances.mockReturnValueOnce(Promise.resolve({ Reservations: [] }));

    await expect(mongooseAdmin.removeUser(7)).rejects.toThrow('no running instances in ASG mongooseim-asg');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('refuses to run without admin credentials', async () => {
    config.mongooseAdminPassword = null;
    await expect(mongooseAdmin.removeUser(7)).rejects.toThrow('not configured');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('GraphQL errors throw, and a non-JSON body is reported with its status', async () => {
    fetch.mockResolvedValueOnce(reply(200, { data: null, errors: [{ message: 'not_allowed' }] }));
    await expect(mongooseAdmin.removeUser(7)).rejects.toThrow('MongooseIM admin API error: not_allowed');

    fetch.mockResolvedValueOnce(reply(200, '<html>'));
    await expect(mongooseAdmin.removeUser(7)).rejects.toThrow('HTTP 200');
  });
});

describe('kickUser', () => {
  test('counts only the sessions that were kicked', async () => {
    fetch.mockResolvedValueOnce(reply(200, { data: { session: { kickUser: [{ kicked: true }, { kicked: false }, { kicked: true }] } } }));

    expect(await mongooseAdmin.kickUser(9, 'Account reset')).toBe(2);
    expect(JSON.parse(fetch.mock.calls[0][1].body).variables).toEqual({ user: `9@${config.xmppDomain}`, reason: 'Account reset' });
  });
});

describe('getUserOverview', () => {
  const stanza = (from, to, body) =>
    `<message xmlns='jabber:client' from='${from}/res' to='${to}' type='chat' id='m'><body>${body}</body></message>`;

  test('maps every section, newest message first, with XML unescaped', async () => {
    fetch.mockResolvedValueOnce(reply(200, {
      data: {
        account: { checkUser: { exist: true } },
        roster: { listContacts: [{ jid: '2@jewelchat.net', name: 'Bob', subscription: 'both', ask: null, groups: [] }] },
        muc_light: { listUserRooms: ['room1@muclight.jewelchat.net'] },
        stanza: {
          getLastMessages: {
            stanzas: [
              { sender: '9@jewelchat.net/res', timestamp: 't1', stanza_id: 'a', stanza: stanza('9@jewelchat.net', '2@jewelchat.net/x', 'first') },
              { sender: '2@jewelchat.net/x', timestamp: 't2', stanza_id: 'b', stanza: stanza('2@jewelchat.net', '9@jewelchat.net', 'a &amp; b &lt;3 &#x1F600;') }
            ]
          }
        },
        session: { listUserSessions: [{ ip: '1.2.3.4', connection: 'c2s', uptime: 10 }] },
        vcard: { getVcard: null }
      },
      errors: [
        { message: 'no vcard', path: ['vcard', 'getVcard'], extensions: { code: 'vcard_not_found' } },
        { message: 'boom', path: ['roster', 'listContacts'] }
      ]
    }));

    const o = await mongooseAdmin.getUserOverview(9);

    expect(o).toMatchObject({
      jid: `9@${config.xmppDomain}`,
      exists: true,
      rooms: ['room1@muclight.jewelchat.net'],
      sessions: [{ ip: '1.2.3.4', connection: 'c2s', uptime: 10 }],
      vcard: null,
      messagesTruncated: false,
      errors: ['roster.listContacts: boom']
    });
    expect(o.contacts).toHaveLength(1);
    expect(o.messages.map(m => m.id)).toEqual(['b', 'a']);
    expect(o.messages[0]).toEqual({ id: 'b', timestamp: 't2', from: '2@jewelchat.net', to: '9@jewelchat.net', type: 'chat', body: 'a & b <3 😀' });
    expect(o.messages[1].to).toBe('2@jewelchat.net');
  });

  test('a user MongooseIM does not know comes back empty, not as an error', async () => {
    fetch.mockResolvedValueOnce(reply(200, { data: { account: { checkUser: { exist: false } } } }));

    const o = await mongooseAdmin.getUserOverview(9);

    expect(o).toMatchObject({ exists: false, contacts: [], rooms: [], messages: [], sessions: [], vcard: null, errors: [] });
  });
});
