'use strict';

const fs = require('fs');
const path = require('path');
const jsyaml = require('js-yaml');
const {
  ROLES, UNGUARDED, EXECUTION_FIELD_ROLES, ruleFor, resolveRoles, checkExecutionRole, createExecutionRoleGuard
} = require('../../../api/helpers/execution_roles');

const spec = jsyaml.load(fs.readFileSync(path.join(__dirname, '../../../api/swagger/swagger.yaml'), 'utf8'));
const operations = [];
for (const [p, ops] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(ops)) {
    if (op && op.operationId) {
      const scopes = (op.security || spec.security)[0].UserSecurity;
      operations.push({ path: p, method, id: op.operationId, execute: scopes.some((s) => s.startsWith('execute:')) });
    }
  }
}

// Users: tc = venue's current TC (also in test_conductors), old = an earlier TC,
// part = participant, appr = redline approver, other = any executor, adm = admin.
const EXECUTION = {
  execution_id: 'e1', venue_id: 'v1', status: 'IDLE',
  test_conductors: ['old', 'tc'], participants: ['part'], redline_approvers: ['appr']
};
const tok = (username, scopes = [{ scope: 'execute:wsts', venue_group_id: 'G1' }]) => ({ username, scopes });
const ADMIN = tok('adm', [{ scope: 'execute:wsts', venue_group_id: '' }, { scope: 'admin', venue_group_id: '' }]);
const USERS = { tc: tok('tc'), old: tok('old'), part: tok('part'), appr: tok('appr'), other: tok('other'), adm: ADMIN };

const makeLoaders = (execution = EXECUTION, elems = []) => ({
  getExecution: jest.fn().mockResolvedValue(execution),
  getVenueStatus: jest.fn().mockResolvedValue({ status: 'IN_USE', test_conductor: 'tc', execution_id: 'e1' }),
  getExecutionElement: jest.fn(async (_e, elem_id) => elems.find((el) => el.elem_id === elem_id)),
  getExecutionSimpleElements: jest.fn().mockResolvedValue(elems)
});

const allowedUsers = async (operationId, { body, elem_id, execution, elems } = {}) => {
  const out = [];
  for (const [name, decoded] of Object.entries(USERS)) {
    const error = await checkExecutionRole({
      operationId, decoded, execution_id: 'e1', elem_id, body, key: 'Bearer t', loaders: makeLoaders(execution, elems)
    });
    if (!error) {
      out.push(name);
    }
  }
  return out;
};

describe('ruleFor covers every execute operation (and nothing else)', () => {
  // The guard only runs for operations with an execution_id parameter (see the middleware).
  const executionOps = operations.filter((o) => o.path.includes('{execution_id}'));
  const guarded = executionOps.filter((o) => ruleFor(o.id));

  test('every execute-scoped operation has a rule or is listed as unguarded', () => {
    const missing = operations.filter((o) => o.execute && !ruleFor(o.id) && !UNGUARDED.includes(o.id)).map((o) => o.id);
    expect(missing).toEqual([]);
  });

  test('every execute-scoped operation except POST /executions and /executions/import has an execution_id', () => {
    expect(operations.filter((o) => o.execute && !o.path.includes('{execution_id}')).map((o) => o.id).sort())
      .toEqual(['create_execution', 'import_execution']);
  });

  test('among the execution operations, only execute-scoped ones are guarded (comments, search, delete are not)', () => {
    expect(guarded.filter((o) => !o.execute).map((o) => o.id)).toEqual([]);
  });

  test('the unguarded list only names execute-scoped operations', () => {
    const ids = operations.filter((o) => o.execute).map((o) => o.id);
    expect(UNGUARDED.filter((id) => !ids.includes(id))).toEqual([]);
  });

  test('134 execute operations: 124 guarded, 10 unguarded', () => {
    expect(operations.filter((o) => o.execute)).toHaveLength(134);
    expect(guarded).toHaveLength(124);
    expect(UNGUARDED).toHaveLength(10);
  });

  test('unknown operations are not guarded', () => {
    expect(ruleFor('get_execution')).toBeUndefined();
    expect(ruleFor('element_add_comment')).toBeUndefined();
  });
});

describe('resolveRoles', () => {
  test('roles from the execution, the venue status and the scopes', () => {
    expect(resolveRoles(USERS.tc, EXECUTION, { test_conductor: 'tc' })).toEqual({
      username: 'tc', isTC: true, isOneOfTCs: true, isParticipant: false, isApprover: false, isAdmin: false
    });
    expect(resolveRoles(ADMIN, EXECUTION, null)).toMatchObject({ isTC: false, isAdmin: true });
    expect(resolveRoles({ username: 's', scopes: ['admin'] }, EXECUTION, null).isAdmin).toBe(true);
  });

  test('no token, no username or missing lists give no roles', () => {
    expect(resolveRoles(undefined, EXECUTION, { test_conductor: 'tc' })).toEqual({
      username: undefined, isTC: false, isOneOfTCs: false, isParticipant: false, isApprover: false, isAdmin: false
    });
    expect(resolveRoles({ scopes: [] }, { test_conductors: [undefined] }, { test_conductor: undefined }).isTC).toBe(false);
    expect(resolveRoles(USERS.part, {}, { test_conductor: '' })).toMatchObject({ isParticipant: false, isOneOfTCs: false });
  });
});

describe('checkExecutionRole: who may do what (matches the UI)', () => {
  test.each([
    ['pause_execution', ['tc']],
    ['halt_execution', ['tc']],
    ['remove_break_points', ['tc']],
    ['set_switch_wait', ['tc']],
    ['delete_switch_wait_flag', ['tc']],
    ['set_boundary_element', ['tc']],
    ['suspend_resume_execution', ['tc']],
    ['create_new_run', ['tc']],
    ['execution_compute_element', ['tc']],
    ['import_procedure_section', ['tc']],
    ['call_procedure_section', ['tc']],
    ['refresh_execution', ['tc', 'old', 'adm']],
    ['override_step', ['tc', 'old', 'adm']],
    ['update_override_step', ['tc', 'old', 'adm']],
    ['discard_override_step', ['tc', 'old', 'adm']],
    ['update_step_result', ['tc', 'old']],
    ['post_execution_message', ['tc', 'old']],
    ['execution_modify_element', ['tc', 'part', 'appr']],
    ['execution_discard_element', ['tc', 'part', 'appr']],
    ['execution_approve_element', ['tc', 'appr']],
    ['execution_bulk_approve', ['tc', 'appr']],
    ['create_cmd_step', ['tc', 'part']],
    ['create_execution_step', ['tc', 'part']],
    ['create_section', ['tc', 'part']],
    ['create_paragraph', ['tc', 'part']],
    ['create_procedure_section', ['tc', 'part']],
    ['move_execution_element', ['tc', 'part']],
    ['copy_execution_element', ['tc', 'part']],
    ['execution_delete_element', ['tc', 'part']],
    ['element_upload_file', ['tc', 'part']],
    ['element_delete_file', ['tc', 'part']],
    ['update_cmd_step_input', ['tc', 'part']],
    ['update_GDS_step_input', ['tc', 'part']],
    ['update_step_input', ['tc', 'part']],
    ['update_procedure_section_input', ['tc', 'part']],
    ['update_cmd_step', ['tc', 'part']],
    ['update_step', ['tc', 'part']],
    ['update_section', ['tc', 'part']],
    ['update_paragraph', ['tc', 'part']],
    ['update_procedure_section', ['tc', 'part']],
    ['execution_update_element', ['tc', 'part']],
    ['execution_upload_file', ['tc', 'old', 'part', 'appr', 'other', 'adm']],
    ['run_execution', ['tc', 'old', 'part', 'appr', 'other', 'adm']]
  ])('%s: %j', async (operationId, users) => {
    expect(await allowedUsers(operationId, { body: {}, elem_id: 'el1' })).toEqual(users);
  });

  test('a step breakpoint (element PATCH) is a participant change (Outline menu)', async () => {
    expect(await allowedUsers('update_cmd_step', { body: { break_point: 'ACTIVE' } })).toEqual(['tc', 'part']);
  });

  test('an element PATCH that carries execution results needs a participant who is one of the TCs', async () => {
    expect(await allowedUsers('update_cmd_step', { body: { execution: { meta_data: { status: 'PASS' } } } })).toEqual(['tc']);
    expect(await allowedUsers('update_step', { body: { execution: {} }, execution: { ...EXECUTION, participants: ['part', 'old'] } }))
      .toEqual(['tc', 'old']);
  });

  test('PATCH /executions: per field', async () => {
    expect(await allowedUsers('update_execution', { body: { description: 'd' } })).toEqual(['tc', 'part', 'appr']);
    expect(await allowedUsers('update_execution', { body: { activity_report_content: 'a' } })).toEqual(Object.keys(USERS));
    expect(await allowedUsers('update_execution', { body: { data_review_content: 'a' } })).toEqual(Object.keys(USERS));
    expect(await allowedUsers('update_execution', { body: {} })).toEqual(Object.keys(USERS));
    expect(await allowedUsers('update_execution', { body: undefined })).toEqual(Object.keys(USERS));
    for (const field of Object.keys(EXECUTION_FIELD_ROLES).filter((f) => f !== 'description')) {
      expect([field, await allowedUsers('update_execution', { body: { [field]: 'x' } })]).toEqual([field, ['tc']]);
    }
    expect(await allowedUsers('update_execution', { body: { description: 'd', mode: 'AUTO' } })).toEqual(['tc']);
    expect(await allowedUsers('update_execution', { body: { unknown_field: 1 } })).toEqual(['tc']);
  });

  test('POST /status: closing or suspending an open run needs the TC, one of the TCs or admin', async () => {
    for (const status of ['IDLE', 'RUNNING', 'PAUSED', 'HALTED', 'SUSPENDED']) {
      expect([status, await allowedUsers('update_execution_status', { body: { status: 'CLOSED' }, execution: { ...EXECUTION, status } })])
        .toEqual([status, ['tc', 'old', 'adm']]);
    }
  });

  test('POST /status: the as-run review edges stay open to any executor (D4)', async () => {
    for (const status of ['CLOSED', 'IN_REVIEW', 'FINALIZED']) {
      expect(await allowedUsers('update_execution_status', { body: { status: 'IN_REVIEW' }, execution: { ...EXECUTION, status } }))
        .toEqual(Object.keys(USERS));
    }
  });

  describe('redlines', () => {
    const elems = [
      { elem_id: 'open1', procedure_modification: { approval: { status: 'PENDING' } } },
      { elem_id: 'open2' },
      { elem_id: 'ok1', procedure_modification: { approval: { status: 'APPROVED' } } }
    ];

    test('justify a step: members; an approved redline needs an approver', async () => {
      expect(await allowedUsers('execution_justify_element', { elem_id: 'open1', elems })).toEqual(['tc', 'part', 'appr']);
      expect(await allowedUsers('execution_justify_element', { elem_id: 'ok1', elems })).toEqual(['tc', 'appr']);
      expect(await allowedUsers('execution_justify_element', { elem_id: 'missing', elems })).toEqual(['tc', 'part', 'appr']);
    });

    test('bulk justify and bulk discard: participants only for unapproved redlines (canBulkRedlineElement)', async () => {
      for (const operationId of ['execution_bulk_justify', 'execution_discard_elements']) {
        expect(await allowedUsers(operationId, { body: { elem_ids: ['open1', 'open2'] }, elems })).toEqual(['tc', 'part', 'appr']);
        expect(await allowedUsers(operationId, { body: { elem_ids: ['open1', 'ok1'] }, elems })).toEqual(['tc', 'appr']);
        expect(await allowedUsers(operationId, { body: { elem_ids: [] }, elems })).toEqual(['tc', 'part', 'appr']);
        expect(await allowedUsers(operationId, { body: {}, elems })).toEqual(['tc', 'part', 'appr']);
        expect(await allowedUsers(operationId, { body: undefined, elems })).toEqual(['tc', 'part', 'appr']);
        expect(await allowedUsers(operationId, { body: { elem_ids: ['ok1'] }, elems: null })).toEqual(['tc', 'part', 'appr']);
      }
    });

    test('discarding an approved redline on the step itself stays open to members (IngRedline)', async () => {
      expect(await allowedUsers('execution_discard_element', { elem_id: 'ok1', elems })).toEqual(['tc', 'part', 'appr']);
    });
  });

  test('the refusal names the operation, the execution and who may do it', async () => {
    const error = await checkExecutionRole({
      operationId: 'halt_execution', decoded: USERS.part, execution_id: 'e1', key: 'k', loaders: makeLoaders()
    });
    expect(error).toEqual({
      message: 'Not allowed: halt_execution on execution e1 can only be done by the test conductor.',
      details: ['user: part'],
      http_code_at_source: 403
    });
  });

  test('every role has a description', () => {
    for (const role of Object.values(ROLES)) {
      expect(typeof role.who).toBe('string');
    }
  });

  test('the venue status is read only when the rule needs the TC', async () => {
    const loaders = makeLoaders();
    await checkExecutionRole({ operationId: 'update_step_result', decoded: USERS.tc, execution_id: 'e1', key: 'k', loaders });
    expect(loaders.getVenueStatus).not.toHaveBeenCalled();
    await checkExecutionRole({ operationId: 'halt_execution', decoded: USERS.tc, execution_id: 'e1', key: 'k', loaders });
    expect(loaders.getExecution).toHaveBeenCalledWith('e1', 'k');
    expect(loaders.getVenueStatus).toHaveBeenCalledWith('v1', 'k');
  });

  test('an execution without a venue has no TC', async () => {
    const loaders = makeLoaders({ ...EXECUTION, venue_id: '' });
    expect(await checkExecutionRole({ operationId: 'halt_execution', decoded: USERS.tc, execution_id: 'e1', key: 'k', loaders }))
      .toMatchObject({ http_code_at_source: 403 });
    expect(loaders.getVenueStatus).not.toHaveBeenCalled();
  });

  test('a missing execution gives 404; an unguarded operation reads nothing', async () => {
    const loaders = makeLoaders(null);
    expect(await checkExecutionRole({ operationId: 'halt_execution', decoded: USERS.tc, execution_id: 'e9', key: 'k', loaders }))
      .toEqual({ message: 'Execution e9 was not found.', details: [], http_code_at_source: 404 });
    const unguarded = makeLoaders();
    expect(await checkExecutionRole({ operationId: 'get_execution', decoded: USERS.tc, execution_id: 'e1', key: 'k', loaders: unguarded })).toBeNull();
    expect(unguarded.getExecution).not.toHaveBeenCalled();
  });
});

describe('createExecutionRoleGuard (express middleware)', () => {
  const createRes = () => {
    const res = { statusCode: 0, body: undefined };
    res.status = jest.fn((code) => { res.statusCode = code; return res; });
    res.json = jest.fn((payload) => { res.body = payload; return res; });
    return res;
  };
  const reqFor = (operationId, decoded, extra = {}) => ({
    swagger: {
      operation: { operationId },
      params: { execution_id: { value: 'e1', schema: { in: 'path' } }, ...extra.params }
    },
    jwt: decoded,
    headers: extra.headers || { authorization: 'Bearer t' },
    body: extra.body
  });

  test('passes requests that are not guarded execution operations', async () => {
    const guard = createExecutionRoleGuard(makeLoaders());
    for (const req of [{ headers: {} }, { swagger: {}, headers: {} }, { swagger: { operation: { operationId: 'halt_execution' } }, headers: {} },
      { swagger: { operation: { operationId: 'halt_execution' }, params: {} }, headers: {} }, reqFor('get_execution', USERS.other)]) {
      const next = jest.fn();
      await guard(req, createRes(), next);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  test('lets an allowed caller through and refuses the others with 403', async () => {
    const loaders = makeLoaders();
    const guard = createExecutionRoleGuard(loaders);
    const next = jest.fn();
    await guard(reqFor('halt_execution', USERS.tc), createRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(loaders.getExecution).toHaveBeenCalledWith('e1', 'Bearer t');

    const res = createRes();
    const next2 = jest.fn();
    await guard(reqFor('halt_execution', USERS.other), res, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.message).toMatch(/can only be done by the test conductor/);
  });

  test('reads the body parameter, falls back to req.body, and passes elem_id', async () => {
    const elems = [{ elem_id: 'ok1', procedure_modification: { approval: { status: 'APPROVED' } } }];
    const guard = createExecutionRoleGuard(makeLoaders(EXECUTION, elems));
    let res = createRes();
    await guard(reqFor('update_execution', USERS.part, { params: { execution_meta_data: { value: { mode: 'AUTO' }, schema: { in: 'body' } } } }), res, jest.fn());
    expect(res.statusCode).toBe(403);
    res = createRes();
    await guard(reqFor('update_execution', USERS.part, { body: { mode: 'AUTO' }, params: { other: null } }), res, jest.fn());
    expect(res.statusCode).toBe(403);
    res = createRes();
    await guard(reqFor('execution_justify_element', USERS.part, { params: { elem_id: { value: 'ok1', schema: { in: 'path' } } } }), res, jest.fn());
    expect(res.statusCode).toBe(403);
  });

  test('uses an empty key when there is no authorization header', async () => {
    const loaders = makeLoaders();
    await createExecutionRoleGuard(loaders)(reqFor('halt_execution', USERS.tc, { headers: {} }), createRes(), jest.fn());
    expect(loaders.getExecution).toHaveBeenCalledWith('e1', '');
  });

  test('refuses (fails closed) when archive cannot be read', async () => {
    const log = { error: jest.fn() };
    const loaders = makeLoaders();
    loaders.getExecution.mockRejectedValue({ message: 'not found', http_code_at_source: 404 });
    let res = createRes();
    const next = jest.fn();
    await createExecutionRoleGuard(loaders, log)(reqFor('halt_execution', USERS.tc), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ message: 'Error when checking the execution roles', details: ['not found'], http_code_at_source: 404 });
    expect(log.error).toHaveBeenCalled();

    loaders.getExecution.mockRejectedValue('boom');
    res = createRes();
    await createExecutionRoleGuard(loaders)(reqFor('halt_execution', USERS.tc), res, jest.fn());
    expect(res.statusCode).toBe(500);
    expect(res.body.details).toEqual(['boom']);

    loaders.getExecution.mockRejectedValue(undefined);
    res = createRes();
    await createExecutionRoleGuard(loaders)(reqFor('halt_execution', USERS.tc), res, jest.fn());
    expect(res.statusCode).toBe(500);
  });
});
