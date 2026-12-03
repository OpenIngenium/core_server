'use strict';

const _ = require('lodash');
const { scopeNames } = require('./user_security');

const ROLES = {
  tc: {
    allowed: (r) => r.isTC,
    who: 'the test conductor'
  },
  participants: {
    allowed: (r) => r.isTC || r.isParticipant,
    who: 'the test conductor or a participant'
  },
  approvers: {
    allowed: (r) => r.isTC || r.isApprover,
    who: 'the test conductor or a redline approver'
  },
  members: {
    allowed: (r) => r.isTC || r.isParticipant || r.isApprover,
    who: 'the test conductor, a participant or a redline approver'
  },
  one_of_tcs: {
    allowed: (r) => r.isOneOfTCs,
    who: 'one of the test conductors of this execution'
  },
  one_of_tcs_or_admin: {
    allowed: (r) => r.isOneOfTCs || r.isAdmin,
    who: 'one of the test conductors of this execution or an admin'
  },
  tc_or_one_of_tcs_or_admin: {
    allowed: (r) => r.isTC || r.isOneOfTCs || r.isAdmin,
    who: 'the test conductor, one of the test conductors of this execution or an admin'
  }
};

const NEEDS_VENUE = ['tc', 'participants', 'approvers', 'members', 'tc_or_one_of_tcs_or_admin'];

// delete_execution has no role rule: the execute:* scope in swagger.yaml is its only guard (the UI never calls it).
const UNGUARDED = [
  'create_execution', 'import_execution', 'resume_execution', 'run_execution', 'continue_execution',
  'execution_upload_file', 'execution_delete_file', 'get_switch_wait', 'get_switch_wait_flag',
  'delete_execution'
];

const STATIC_RULES = {
  pause_execution: 'tc',
  halt_execution: 'tc',
  remove_break_points: 'tc',
  set_switch_wait: 'tc',
  delete_switch_wait_flag: 'tc',
  set_boundary_element: 'tc',
  suspend_resume_execution: 'tc',
  create_new_run: 'tc',
  execution_compute_element: 'tc',
  import_procedure_section: 'tc',
  call_procedure_section: 'tc',
  refresh_execution: 'tc_or_one_of_tcs_or_admin',
  override_step: 'one_of_tcs_or_admin',
  update_override_step: 'one_of_tcs_or_admin',
  discard_override_step: 'one_of_tcs_or_admin',
  // the kernel writes with the TC's token, also after Force Close released the venue
  update_step_result: 'one_of_tcs',
  post_execution_message: 'one_of_tcs',
  execution_modify_element: 'members',
  execution_discard_element: 'members',
  execution_approve_element: 'approvers',
  execution_bulk_approve: 'approvers',
  move_execution_element: 'participants',
  copy_execution_element: 'participants',
  execution_delete_element: 'participants',
  element_upload_file: 'participants',
  element_delete_file: 'participants'
};

const EXECUTION_FIELD_ROLES = {
  description: 'members',
  mode: 'tc',
  delay: 'tc',
  pause_conditions: 'tc',
  flight_dictionary_version: 'tc',
  sse_dictionary_version: 'tc',
  participants: 'tc',
  redline_approvers: 'tc',
  current_step_id: 'tc',
  current_step_title: 'tc',
  current_step_number: 'tc',
  status: 'tc'
};
// Report content is open to anyone with an execute:* scope, as in the UI (IngWorkflow only blocks FINALIZED).
const OPEN_FIELDS = ['activity_report_content', 'data_review_content'];

const OPEN_STATUSES = ['IDLE', 'RUNNING', 'PAUSED', 'HALTED', 'SUSPENDED'];

const isApproved = (elem) => _.get(elem, 'procedure_modification.approval.status') === 'APPROVED';

function executionUpdateRoles({ body }) {
  return Object.keys(body || {})
    .filter((field) => !OPEN_FIELDS.includes(field))
    .map((field) => EXECUTION_FIELD_ROLES[field] || 'tc');
}

function statusRoles({ execution }) {
  return OPEN_STATUSES.includes(execution.status) ? ['tc_or_one_of_tcs_or_admin'] : [];
}

function elementUpdateRoles({ body }) {
  return body && body.execution !== undefined ? ['participants', 'one_of_tcs'] : ['participants'];
}

async function singleRedlineRoles({ loaders, execution_id, elem_id, key }) {
  const elem = await loaders.getExecutionElement(execution_id, elem_id, key);
  return isApproved(elem) ? ['members', 'approvers'] : ['members'];
}

async function bulkRedlineRoles({ loaders, execution_id, body, key }) {
  const elem_ids = body && Array.isArray(body.elem_ids) ? body.elem_ids : [];
  if (elem_ids.length === 0) {
    return ['members'];
  }
  const elems = await loaders.getExecutionSimpleElements(execution_id, key);
  const approved = (elems || []).some((elem) => elem_ids.includes(elem.elem_id) && isApproved(elem));
  return approved ? ['members', 'approvers'] : ['members'];
}

const DYNAMIC_RULES = {
  update_execution: executionUpdateRoles,
  update_execution_status: statusRoles,
  execution_update_element: elementUpdateRoles,
  execution_justify_element: singleRedlineRoles,
  execution_bulk_justify: bulkRedlineRoles,
  execution_discard_elements: bulkRedlineRoles
};

const ELEMENT_CREATE = /^create_((\w+_)?step|section|paragraph|procedure_section)$/;
const ELEMENT_INPUT = /^update_\w+_input$/i;
const ELEMENT_UPDATE = /^update_((\w+_)?step|section|paragraph|procedure_section)$/;

function ruleFor(operationId) {
  if (UNGUARDED.includes(operationId)) {
    return undefined;
  }
  if (STATIC_RULES[operationId]) {
    return STATIC_RULES[operationId];
  }
  if (DYNAMIC_RULES[operationId]) {
    return DYNAMIC_RULES[operationId];
  }
  if (ELEMENT_CREATE.test(operationId) || ELEMENT_INPUT.test(operationId)) {
    return 'participants';
  }
  if (ELEMENT_UPDATE.test(operationId)) {
    return elementUpdateRoles;
  }
  return undefined;
}

function resolveRoles(decoded, execution, venue_status) {
  const username = decoded ? decoded.username : undefined;
  const listed = (name) => !!username && Array.isArray(execution[name]) && execution[name].includes(username);
  return {
    username,
    isTC: !!username && !!venue_status && venue_status.test_conductor === username,
    isOneOfTCs: listed('test_conductors'),
    isParticipant: listed('participants'),
    isApprover: listed('redline_approvers'),
    isAdmin: scopeNames(decoded ? decoded.scopes : undefined).includes('admin')
  };
}

async function checkExecutionRole({ operationId, decoded, execution_id, elem_id, body, key, loaders }) {
  const rule = ruleFor(operationId);
  if (!rule) {
    return null;
  }
  const execution = await loaders.getExecution(execution_id, key);
  if (!execution) {
    return { message: `Execution ${execution_id} was not found.`, details: [], http_code_at_source: 404 };
  }
  const required = typeof rule === 'function'
    ? await rule({ execution, execution_id, elem_id, body, key, loaders })
    : [rule];
  if (required.length === 0) {
    return null;
  }
  let venue_status = null;
  if (required.some((role) => NEEDS_VENUE.includes(role)) && execution.venue_id) {
    venue_status = await loaders.getVenueStatus(execution.venue_id, key);
  }
  const roles = resolveRoles(decoded, execution, venue_status);
  const missing = required.find((role) => !ROLES[role].allowed(roles));
  if (!missing) {
    return null;
  }
  return {
    message: `Not allowed: ${operationId} on execution ${execution_id} can only be done by ${ROLES[missing].who}.`,
    details: [`user: ${roles.username}`],
    http_code_at_source: 403
  };
}

function bodyOf(req) {
  const params = Object.values(req.swagger.params);
  const param = params.find((p) => p && p.schema && p.schema.in === 'body');
  return param ? param.value : req.body;
}

function createExecutionRoleGuard(loaders, log) {
  return async function executionRoleGuard(req, res, next) {
    const operation = req.swagger ? req.swagger.operation : undefined;
    const params = req.swagger ? req.swagger.params : undefined;
    if (!operation || !params || !params.execution_id || !ruleFor(operation.operationId)) {
      return next();
    }
    try {
      const error = await checkExecutionRole({
        operationId: operation.operationId,
        decoded: req.jwt,
        execution_id: params.execution_id.value,
        elem_id: params.elem_id ? params.elem_id.value : undefined,
        body: bodyOf(req),
        key: req.headers['authorization'] || '',
        loaders
      });
      if (error) {
        return res.status(error.http_code_at_source).json(error);
      }
    } catch (err) {
      if (log) {
        log.error(`execution role check failed. operationId: ${operation.operationId}`, err);
      }
      const status = err && err.http_code_at_source ? err.http_code_at_source : 500;
      return res.status(status).json({
        message: 'Error when checking the execution roles',
        details: [err && err.message ? err.message : `${err}`],
        http_code_at_source: status
      });
    }
    return next();
  };
}

module.exports.ROLES = ROLES;
module.exports.UNGUARDED = UNGUARDED;
module.exports.EXECUTION_FIELD_ROLES = EXECUTION_FIELD_ROLES;
module.exports.ruleFor = ruleFor;
module.exports.resolveRoles = resolveRoles;
module.exports.checkExecutionRole = checkExecutionRole;
module.exports.createExecutionRoleGuard = createExecutionRoleGuard;
