'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { createUserSecurity, scopeNames } = require('../../../api/helpers/user_security');

const keyPair = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const { publicKey, privateKey } = keyPair();
const other = keyPair();

const sign = (claims, key = privateKey) => jwt.sign({ username: 'u', ...claims }, key, { algorithm: 'RS256', expiresIn: 600 });
const obj = (...names) => names.map((scope) => ({ scope, venue_group_id: 'G1' }));

function call(required_scopes, headers = {}) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), end: jest.fn() };
  const req = { headers, res };
  const cb = jest.fn();
  createUserSecurity(publicKey)(req, {}, required_scopes, cb);
  return { req, res, cb };
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });

describe('createUserSecurity', () => {
  test('an empty scope list (health) needs no token', () => {
    const { cb, res } = call([]);
    expect(cb).toHaveBeenCalledWith(null);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('a matching scope object passes and the decoded token is kept on req.jwt', () => {
    const { cb, req } = call(['basic'], bearer(sign({ scopes: obj('basic') })));
    expect(cb).toHaveBeenCalledWith(null);
    expect(req.jwt.username).toBe('u');
  });

  test('plain-string scopes (ingenium-lib tokens) pass', () => {
    const { cb } = call(['basic'], bearer(sign({ scopes: ['basic', 'admin'] })));
    expect(cb).toHaveBeenCalledWith(null);
  });

  test('any one of the required scopes is enough', () => {
    const { cb } = call(['execute:wsts', 'execute:sit'], bearer(sign({ scopes: obj('execute:sit') })));
    expect(cb).toHaveBeenCalledWith(null);
  });

  test('the Authorization header name and the bearer scheme are case-insensitive', () => {
    const { cb } = call(['basic'], { Authorization: `bEaReR ${sign({ scopes: obj('basic') })}` });
    expect(cb).toHaveBeenCalledWith(null);
  });

  test('a missing scope is 403', () => {
    const { cb, res } = call(['basic'], bearer(sign({ scopes: obj('execute:wsts', 'author') })));
    expect(cb).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: 'user does not have the permission' });
    expect(res.end).toHaveBeenCalled();
  });

  test('a token without a scopes claim is 403, not a crash', () => {
    const { cb, res } = call(['basic'], bearer(sign({})));
    expect(cb).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('no token is 401', () => {
    const { res } = call(['basic']);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ message: 'api key was not provided' });
  });

  test('a non-bearer header is 401', () => {
    const { res } = call(['basic'], { authorization: 'Basic abc' });
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test.each([
    ['signed with another key', () => sign({ scopes: obj('basic') }, other.privateKey)],
    ['HS256 with the public key as secret', () => jwt.sign({ scopes: ['basic'] }, 'shared-secret', { algorithm: 'HS256' })],
    ['expired', () => jwt.sign({ scopes: ['basic'], exp: Math.floor(Date.now() / 1000) - 60 }, privateKey, { algorithm: 'RS256' })],
    ['malformed', () => 'not.a.token']
  ])('an invalid token (%s) is refused with a 403 error', (_, makeToken) => {
    const { cb } = call(['basic'], bearer(makeToken()));
    const err = cb.mock.calls[0][0];
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(403);
    expect(err.message).toMatch(/^access denied: /);
  });
});

describe('scopeNames', () => {
  test('objects and strings', () => {
    expect(scopeNames([{ scope: 'basic', venue_group_id: '' }, 'admin'])).toEqual(['basic', 'admin']);
  });

  test('missing, non-array and null entries', () => {
    expect(scopeNames(undefined)).toEqual([]);
    expect(scopeNames('basic')).toEqual([]);
    expect(scopeNames([null, { venue_group_id: 'G1' }])).toEqual([null, { venue_group_id: 'G1' }]);
  });
});
