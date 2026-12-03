'use strict';

const { scopeNames } = require('./user_security');

const SUBMITTERS = ['imcm', 'author', 'admin'];
const APPROVERS = ['test_lead', 'imcm', 'admin'];
const RELEASERS = ['imcm', 'admin'];
const VERSION_ACTIONS = {
  SUBMIT: { from: 'VERSIONED', scopes: SUBMITTERS },
  UNSUBMIT: { from: 'SUBMITTED', scopes: SUBMITTERS },
  APPROVE: { from: 'SUBMITTED', scopes: APPROVERS },
  UNAPPROVE: { from: 'APPROVED', scopes: APPROVERS },
  RELEASE: { from: 'APPROVED', scopes: RELEASERS },
  UNRELEASE: { from: 'RELEASED', scopes: RELEASERS },
  OBSOLETE: { from: 'RELEASED', scopes: RELEASERS },
  UNOBSOLETE: { from: 'OBSOLETE', scopes: RELEASERS }
};

const VERSION_EDITORS = {
  VERSIONED: SUBMITTERS,
  SUBMITTED: [...new Set([...SUBMITTERS, ...APPROVERS])],
  APPROVED: [...new Set([...APPROVERS, ...RELEASERS])],
  RELEASED: RELEASERS,
  OBSOLETE: RELEASERS
};

const DICTIONARY_FIELDS = ['flight_dictionary_version', 'sse_dictionary_version'];

const NO_LOCK = ['create_procedure', 'import_procedure_versions'];

// Same as archive's deriveVersionStatus, for version records without a status.
function versionStatus(version) {
  if (version.status) {
    return version.status;
  }
  if (version.time_obsoleted) return 'OBSOLETE';
  if (version.time_released) return 'RELEASED';
  if (version.time_approved) return 'APPROVED';
  if (version.time_submitted) return 'SUBMITTED';
  return 'VERSIONED';
}

const forbidden = (message) => ({ message, details: [], http_code_at_source: 403 });
const conflict = (message) => ({ message, details: [], http_code_at_source: 409 });

const isFree = (locked_by) => locked_by === undefined || locked_by === null || locked_by === '';

function checkLock(procedure, username, procedure_id) {
  if (isFree(procedure.locked_by) || procedure.locked_by === username) {
    return null;
  }
  return conflict(`Procedure ${procedure_id} is locked by ${procedure.locked_by}. Only the lock holder can edit the working copy.`);
}

function checkLockChange(procedure, username, procedure_id, locked_by) {
  if (locked_by === '') {
    return null;
  }
  if (locked_by !== username) {
    return forbidden('locked_by can only be set to yourself, or cleared.');
  }
  return checkLock(procedure, username, procedure_id);
}

function ruleFor(operationId, scopes, hasProcedureId) {
  if (!hasProcedureId || !Array.isArray(scopes)) {
    return undefined;
  }
  const special = {
    update_procedure: 'update_procedure',
    update_version: 'version_edit',
    update_version_status: 'version_status',
    validate_procedure_version: 'validate_version',
    validate_procedure_element: 'validate_element'
  };
  if (special[operationId]) {
    return special[operationId];
  }
  if (scopes.length === 1 && scopes[0] === 'author' && !NO_LOCK.includes(operationId)) {
    return 'lock';
  }
  return undefined;
}

async function checkProcedureRule({ rule, decoded, procedure_id, version, body, key, loaders }) {
  const username = decoded ? decoded.username : undefined;
  const scopes = scopeNames(decoded ? decoded.scopes : undefined);
  const lock = async () => checkLock(await loaders.getProcedure(procedure_id, key), username, procedure_id);

  switch (rule) {
    case 'lock':
      return lock();
    case 'update_procedure':
      if (body && Object.prototype.hasOwnProperty.call(body, 'locked_by')) {
        return checkLockChange(await loaders.getProcedure(procedure_id, key), username, procedure_id, body.locked_by);
      }
      return null;
    case 'validate_version':
      if (!body || body.update !== true) {
        return null;
      }
      if (`${version}` !== '0') {
        return conflict('Only the working copy (version 0) can be updated by validation.');
      }
      return lock();
    case 'validate_element':
      return body && body.update === false ? null : lock();
    case 'version_status': {
      const action = VERSION_ACTIONS[body ? body.action : undefined];
      if (!action) {
        return { message: `Unknown version action ${body ? body.action : undefined}.`, details: [], http_code_at_source: 400 };
      }
      if (!action.scopes.some((scope) => scopes.includes(scope))) {
        return forbidden(`${body.action} needs one of these scopes: ${action.scopes.join(', ')}.`);
      }
      return checkVersionStatus(await loaders.getVersion(procedure_id, version, key), version, body.action, action.from);
    }
    case 'version_edit': {
      const fields = body ? Object.keys(body) : [];
      const dictionaryFields = fields.filter((field) => DICTIONARY_FIELDS.includes(field));
      if (`${version}` === '0') {
        if (dictionaryFields.length !== fields.length) {
          return conflict('The working copy (version 0) has no version metadata to edit; only its dictionary versions can be changed.');
        }
        return lock();
      }
      if (dictionaryFields.length > 0) {
        return conflict('Dictionary versions can only be changed on the working copy (version 0).');
      }
      const status = versionStatus(await loaders.getVersion(procedure_id, version, key));
      const editors = VERSION_EDITORS[status] || [];
      if (!editors.some((scope) => scopes.includes(scope))) {
        return forbidden(`Editing a ${status} version needs one of these scopes: ${editors.join(', ') || 'none'}.`);
      }
      return null;
    }
    /* istanbul ignore next */
    default:
      return null;
  }
}

function checkVersionStatus(versionInfo, version, action, from) {
  if (`${version}` === '0') {
    return conflict('The working copy (version 0) has no workflow status.');
  }
  const status = versionStatus(versionInfo);
  if (status !== from) {
    return conflict(`Cannot ${action} a ${status} version (needs ${from}).`);
  }
  return null;
}

function bodyOf(req) {
  const param = Object.values(req.swagger.params).find((p) => p && p.schema && p.schema.in === 'body');
  return param ? param.value : req.body;
}

function createProcedureRuleGuard(loaders, log) {
  return async function procedureRuleGuard(req, res, next) {
    const operation = req.swagger ? req.swagger.operation : undefined;
    const params = req.swagger ? req.swagger.params : undefined;
    if (!operation || !params) {
      return next();
    }
    const security = Array.isArray(operation.security) && operation.security[0] ? operation.security[0].UserSecurity : undefined;
    const rule = ruleFor(operation.operationId, security, !!params.procedure_id);
    if (!rule) {
      return next();
    }
    try {
      const error = await checkProcedureRule({
        rule,
        decoded: req.jwt,
        procedure_id: params.procedure_id.value,
        version: params.version ? params.version.value : undefined,
        body: bodyOf(req),
        key: req.headers['authorization'] || '',
        loaders
      });
      if (error) {
        return res.status(error.http_code_at_source).json(error);
      }
    } catch (err) {
      if (log) {
        log.error(`procedure rule check failed. operationId: ${operation.operationId}`, err);
      }
      const status = err && err.http_code_at_source ? err.http_code_at_source : 500;
      return res.status(status).json({
        message: 'Error when checking the procedure rules',
        details: [err && err.message ? err.message : `${err}`],
        http_code_at_source: status
      });
    }
    return next();
  };
}

module.exports.VERSION_ACTIONS = VERSION_ACTIONS;
module.exports.VERSION_EDITORS = VERSION_EDITORS;
module.exports.versionStatus = versionStatus;
module.exports.ruleFor = ruleFor;
module.exports.checkProcedureRule = checkProcedureRule;
module.exports.createProcedureRuleGuard = createProcedureRuleGuard;
