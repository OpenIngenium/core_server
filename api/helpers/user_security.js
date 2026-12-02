'use strict';

const jwt = require('jsonwebtoken');
const _ = require('lodash');

function scopeNames(scopes) {
  if (!Array.isArray(scopes)) {
    return [];
  }
  return scopes.map(scope => (scope && typeof scope === 'object' && scope.hasOwnProperty('scope')) ? scope.scope : scope);
}

function createUserSecurity(public_pem) {
  return function UserSecurity(req, security_defs, required_scopes, cb) {
    // if the scope is explicitly specified as an empty list, do not check the token (e.g., 'health' end point)
    if (Array.isArray(required_scopes) && (required_scopes.length == 0)) {
      return cb(null);
    }

    let key = '';
    let authorization_header = req.headers['authorization'] || req.headers['Authorization'] || '';
    if (authorization_header.toLowerCase().startsWith('bearer ')) {
      key = authorization_header.substring(7);
    }

    if (key) {
      let decoded = '';
      try {
        // log.debug(`jwt.verify key: ${key}`);
        decoded = jwt.verify(key, public_pem, {
          algorithms: ['RS256']
        });
      } catch (e) {
        let err = new Error('access denied: ' + e.toString());
        err.statusCode = 403;
        return cb(err);
      }

      req.jwt = decoded;

      const intersection_scopes = _.intersection(scopeNames(decoded['scopes']), required_scopes);

      if (intersection_scopes.length > 0) {
        return cb(null);
      } else {
        req.res.status(403).json({'message': 'user does not have the permission'});
        req.res.end();
      }
    } else {
      req.res.status(401).json({'message': 'api key was not provided'});
      req.res.end();
    }
  };
}

module.exports.scopeNames = scopeNames;
module.exports.createUserSecurity = createUserSecurity;
