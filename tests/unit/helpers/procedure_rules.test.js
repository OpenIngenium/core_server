'use strict';

const fs = require('fs');
const path = require('path');
const jsyaml = require('js-yaml');
const {
  VERSION_ACTIONS, VERSION_EDITORS, versionStatus, ruleFor, checkProcedureRule, createProcedureRuleGuard
} = require('../../../api/helpers/procedure_rules');

const spec = jsyaml.load(fs.readFileSync(path.join(__dirname, '../../../api/swagger/swagger.yaml'), 'utf8'));
const operations = [];
for (const [p, ops] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(ops)) {
    if (op && op.operationId) {
      operations.push({ path: p, method, id: op.operationId, scopes: (op.security || spec.security)[0].UserSecurity });
    }
  }
}
const ruleOf = (o) => ruleFor(o.id, o.scopes, o.path.includes('{procedure_id}'));

const tok = (username, ...scopes) => ({ username, scopes: scopes.map((scope) => ({ scope, venue_group_id: '' })) });
const loaders = (procedure = { locked_by: '' }, version = { status: 'VERSIONED' }) => ({
  getProcedure: jest.fn().mockResolvedValue(procedure),
  getVersion: jest.fn().mockResolvedValue(version)
});
const check = (rule, decoded, extra = {}) => checkProcedureRule({
  rule, decoded, procedure_id: 'p1', version: extra.version, body: extra.body, key: 'Bearer t',
  loaders: loaders(extra.procedure, extra.versionInfo)
});

describe('ruleFor over swagger.yaml', () => {
  test('every author-scoped procedure operation needs the lock, except the listed ones', () => {
    const author = operations.filter((o) => o.path.startsWith('/procedures') && o.scopes.length === 1 && o.scopes[0] === 'author');
    expect(author).toHaveLength(116);
    const byRule = {};
    for (const o of author) {
      const r = ruleOf(o) || 'none';
      (byRule[r] = byRule[r] || []).push(o.id);
    }
    expect(byRule.none.sort()).toEqual(['create_procedure', 'import_procedure_versions']);
    expect(byRule.update_procedure).toEqual(['update_procedure']);
    expect(byRule.version_edit).toEqual(['update_version']);
    expect(byRule.validate_version).toEqual(['validate_procedure_version']);
    expect(byRule.validate_element).toEqual(['validate_procedure_element']);
    expect(byRule.lock).toHaveLength(110);
    for (const id of ['create_version', 'load_working_copy', 'replace_procedure', 'import_procedure_version', 'procedure_create_tag',
      'procedure_element_apply_tag', 'procedure_upload_file', 'procedure_update_element', 'create_procedure_cmd_step',
      'update_procedure_cmd_step_input', 'procedure_replace_element', 'procedure_move_element', 'procedure_delete_element']) {
      expect([id, byRule.lock.includes(id)]).toEqual([id, true]);
    }
  });

  test('the version status operation has its own rule; admin, basic and read operations have none', () => {
    expect(ruleOf(operations.find((o) => o.id === 'update_version_status'))).toBe('version_status');
    for (const o of operations.filter((x) => x.path.startsWith('/procedures') && !x.scopes.includes('author'))) {
      expect([o.id, ruleOf(o)]).toEqual([o.id, undefined]);
    }
  });

  test('nothing without a procedure id or scopes', () => {
    expect(ruleFor('update_procedure', ['author'], false)).toBeUndefined();
    expect(ruleFor('procedure_create_tag', undefined, true)).toBeUndefined();
  });
});

describe('versionStatus', () => {
  test('uses the stored status, else derives it like archive', () => {
    expect(versionStatus({ status: 'APPROVED' })).toBe('APPROVED');
    expect(versionStatus({ time_obsoleted: 't' })).toBe('OBSOLETE');
    expect(versionStatus({ time_released: 't' })).toBe('RELEASED');
    expect(versionStatus({ time_approved: 't' })).toBe('APPROVED');
    expect(versionStatus({ time_submitted: 't' })).toBe('SUBMITTED');
    expect(versionStatus({})).toBe('VERSIONED');
  });
});

describe('the working-copy lock (CORE-07)', () => {
  test.each([
    [undefined, 'bob', null],
    [null, 'bob', null],
    ['', 'bob', null],
    ['bob', 'bob', null],
    ['amy', 'bob', 409]
  ])('locked_by %j, caller %s', async (locked_by, user, code) => {
    const error = await check('lock', tok(user, 'author'), { procedure: { locked_by } });
    expect(error ? error.http_code_at_source : null).toBe(code);
  });

  test('the refusal names the lock holder', async () => {
    expect(await check('lock', tok('bob', 'author'), { procedure: { locked_by: 'amy' } })).toEqual({
      message: 'Procedure p1 is locked by amy. Only the lock holder can edit the working copy.', details: [], http_code_at_source: 409
    });
  });

  test('PATCH /procedures: any author unlocks; the lock can only be taken for yourself, when free', async () => {
    const amy = { locked_by: 'amy' };
    expect(await check('update_procedure', tok('bob', 'author'), { body: { locked_by: '' }, procedure: amy })).toBeNull();
    expect(await check('update_procedure', tok('bob', 'author'), { body: { locked_by: 'bob' }, procedure: { locked_by: '' } })).toBeNull();
    expect(await check('update_procedure', tok('bob', 'author'), { body: { locked_by: 'bob' }, procedure: { locked_by: 'bob' } })).toBeNull();
    expect((await check('update_procedure', tok('bob', 'author'), { body: { locked_by: 'bob' }, procedure: amy })).http_code_at_source).toBe(409);
    expect(await check('update_procedure', tok('bob', 'author'), { body: { locked_by: 'amy' }, procedure: { locked_by: '' } }))
      .toEqual({ message: 'locked_by can only be set to yourself, or cleared.', details: [], http_code_at_source: 403 });
  });

  test('PATCH /procedures metadata is not lock-checked (any author in the UI)', async () => {
    expect(await check('update_procedure', tok('bob', 'author'), { body: { title: 't', author: 'x' }, procedure: { locked_by: 'amy' } })).toBeNull();
    expect(await check('update_procedure', tok('bob', 'author'), { body: undefined, procedure: { locked_by: 'amy' } })).toBeNull();
  });

  test('validate a version: a dry run is open; an update needs the lock and the working copy', async () => {
    const locked = { locked_by: 'amy' };
    expect(await check('validate_version', tok('bob', 'author'), { version: 3, body: { update: false }, procedure: locked })).toBeNull();
    expect(await check('validate_version', tok('bob', 'author'), { version: 3, body: undefined, procedure: locked })).toBeNull();
    expect((await check('validate_version', tok('bob', 'author'), { version: 3, body: { update: true } })).http_code_at_source).toBe(409);
    expect((await check('validate_version', tok('bob', 'author'), { version: '0', body: { update: true }, procedure: locked })).http_code_at_source).toBe(409);
    expect(await check('validate_version', tok('bob', 'author'), { version: 0, body: { update: true }, procedure: { locked_by: 'bob' } })).toBeNull();
  });

  test('validate an element: updates (also without a body) need the lock; update:false is a dry run', async () => {
    const locked = { locked_by: 'amy' };
    expect(await check('validate_element', tok('bob', 'author'), { body: { update: false }, procedure: locked })).toBeNull();
    expect((await check('validate_element', tok('bob', 'author'), { body: { update: true }, procedure: locked })).http_code_at_source).toBe(409);
    expect((await check('validate_element', tok('bob', 'author'), { body: undefined, procedure: locked })).http_code_at_source).toBe(409);
  });

  test('a token without scopes or username', async () => {
    expect((await check('lock', undefined, { procedure: { locked_by: 'amy' } })).http_code_at_source).toBe(409);
    expect((await check('version_status', undefined, { version: 1, body: { action: 'SUBMIT' } })).http_code_at_source).toBe(403);
  });
});

describe('the version workflow (CORE-08, matches ProcedureVersionDropdownButton)', () => {
  const ROLES = ['author', 'test_lead', 'imcm', 'admin'];
  const expected = {
    SUBMIT: ['VERSIONED', ['author', 'imcm', 'admin']],
    UNSUBMIT: ['SUBMITTED', ['author', 'imcm', 'admin']],
    APPROVE: ['SUBMITTED', ['test_lead', 'imcm', 'admin']],
    UNAPPROVE: ['APPROVED', ['test_lead', 'imcm', 'admin']],
    RELEASE: ['APPROVED', ['imcm', 'admin']],
    UNRELEASE: ['RELEASED', ['imcm', 'admin']],
    OBSOLETE: ['RELEASED', ['imcm', 'admin']],
    UNOBSOLETE: ['OBSOLETE', ['imcm', 'admin']]
  };

  test.each(Object.entries(expected))('%s: from %j by %j', async (action, [from, allowed]) => {
    expect(VERSION_ACTIONS[action].from).toBe(from);
    for (const role of ROLES) {
      const error = await check('version_status', tok('u', role), { version: 2, body: { action }, versionInfo: { status: from } });
      expect([role, error ? error.http_code_at_source : 200]).toEqual([role, allowed.includes(role) ? 200 : 403]);
    }
    const wrong = await check('version_status', tok('u', 'admin'), { version: 2, body: { action }, versionInfo: { status: from === 'VERSIONED' ? 'RELEASED' : 'VERSIONED' } });
    expect(wrong.http_code_at_source).toBe(409);
    expect(wrong.message).toMatch(new RegExp(`Cannot ${action} a \\w+ version \\(needs ${from}\\)`));
  });

  test('the working copy has no workflow; unknown actions get 400', async () => {
    expect((await check('version_status', tok('u', 'admin'), { version: 0, body: { action: 'SUBMIT' } })).http_code_at_source).toBe(409);
    expect((await check('version_status', tok('u', 'admin'), { version: 1, body: { action: 'BURN' } }))).toEqual({
      message: 'Unknown version action BURN.', details: [], http_code_at_source: 400
    });
    expect((await check('version_status', tok('u', 'admin'), { version: 1, body: undefined })).http_code_at_source).toBe(400);
  });

  test('editing version metadata: the roles that can act on the version in its status', async () => {
    expect(Object.keys(VERSION_EDITORS)).toEqual(['VERSIONED', 'SUBMITTED', 'APPROVED', 'RELEASED', 'OBSOLETE']);
    const allowed = async (status, role) => !(await check('version_edit', tok('u', 'author', role), { version: 2, versionInfo: { status } }));
    expect(await allowed('VERSIONED', 'basic')).toBe(true);
    expect(await allowed('SUBMITTED', 'basic')).toBe(true);
    expect(await allowed('APPROVED', 'basic')).toBe(false);
    expect(await allowed('APPROVED', 'test_lead')).toBe(true);
    expect(await allowed('RELEASED', 'test_lead')).toBe(false);
    expect(await allowed('RELEASED', 'imcm')).toBe(true);
    expect(await allowed('OBSOLETE', 'admin')).toBe(true);
    expect((await check('version_edit', tok('u', 'admin'), { version: 2, versionInfo: { status: 'WORKING' } })).message)
      .toBe('Editing a WORKING version needs one of these scopes: none.');
    expect((await check('version_edit', tok('u', 'admin'), { version: 0, body: { version_description: 'd' } })).message)
      .toBe('The working copy (version 0) has no version metadata to edit; only its dictionary versions can be changed.');
  });

  test('the Dictionaries dropdown (round 7e): working copy only, with the lock', async () => {
    const amy = { locked_by: 'amy' };
    for (const field of ['sse_dictionary_version', 'flight_dictionary_version']) {
      expect(await check('version_edit', tok('amy', 'author'), { version: 0, body: { [field]: 'v1' }, procedure: amy })).toBeNull();
      expect(await check('version_edit', tok('bob', 'author'), { version: '0', body: { [field]: '' }, procedure: { locked_by: '' } })).toBeNull();
      expect((await check('version_edit', tok('bob', 'author'), { version: 0, body: { [field]: 'v1' }, procedure: amy })).http_code_at_source).toBe(409);
      expect(await check('version_edit', tok('u', 'admin'), { version: 2, body: { [field]: 'v1' }, versionInfo: { status: 'VERSIONED' } })).toEqual({
        message: 'Dictionary versions can only be changed on the working copy (version 0).', details: [], http_code_at_source: 409
      });
    }
    expect((await check('version_edit', tok('amy', 'author'), { version: 0, body: { sse_dictionary_version: 'v1', version_description: 'd' }, procedure: amy })).http_code_at_source).toBe(409);
    expect(await check('version_edit', tok('amy', 'author'), { version: 0, body: undefined, procedure: amy })).toBeNull();
  });
});

describe('createProcedureRuleGuard (express middleware)', () => {
  const createRes = () => {
    const res = { statusCode: 0, body: undefined };
    res.status = jest.fn((code) => { res.statusCode = code; return res; });
    res.json = jest.fn((payload) => { res.body = payload; return res; });
    return res;
  };
  const reqFor = (operationId, scopes, decoded, extra = {}) => ({
    swagger: {
      operation: { operationId, security: scopes === null ? undefined : [{ UserSecurity: scopes }] },
      params: { procedure_id: { value: 'p1', schema: { in: 'path' } }, ...extra.params }
    },
    jwt: decoded,
    headers: extra.headers || { authorization: 'Bearer t' },
    body: extra.body
  });

  test('passes requests without a rule', async () => {
    const guard = createProcedureRuleGuard(loaders());
    for (const req of [{ headers: {} }, { swagger: { operation: {} }, headers: {} },
      reqFor('get_procedure', null, tok('bob')), reqFor('procedure_create_tag', [], tok('bob'))]) {
      const next = jest.fn();
      await guard(req, createRes(), next);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  test('refuses an edit of a working copy locked by someone else, allows the holder', async () => {
    const l = loaders({ locked_by: 'amy' });
    const guard = createProcedureRuleGuard(l);
    let res = createRes();
    const next = jest.fn();
    await guard(reqFor('procedure_create_tag', ['author'], tok('bob', 'author')), res, next);
    expect(res.statusCode).toBe(409);
    expect(next).not.toHaveBeenCalled();
    expect(l.getProcedure).toHaveBeenCalledWith('p1', 'Bearer t');
    res = createRes();
    await guard(reqFor('procedure_create_tag', ['author'], tok('amy', 'author'), { headers: {} }), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(l.getProcedure).toHaveBeenLastCalledWith('p1', '');
  });

  test('reads the body parameter (or req.body) and the version parameter', async () => {
    const l = loaders({ locked_by: '' }, { status: 'VERSIONED' });
    const guard = createProcedureRuleGuard(l);
    let res = createRes();
    await guard(reqFor('update_version_status', ['author', 'imcm', 'admin', 'test_lead'], tok('t', 'test_lead'), {
      params: { version: { value: 3 }, version_status_input: { value: { action: 'APPROVE' }, schema: { in: 'body' } } }
    }), res, jest.fn());
    expect(res.statusCode).toBe(409);
    expect(l.getVersion).toHaveBeenCalledWith('p1', 3, 'Bearer t');
    res = createRes();
    await guard(reqFor('update_procedure', ['author'], tok('bob', 'author'), { body: { locked_by: 'amy' }, params: { x: null } }), res, jest.fn());
    expect(res.statusCode).toBe(403);
  });

  test('refuses (fails closed) when archive cannot be read', async () => {
    const log = { error: jest.fn() };
    const l = loaders();
    l.getProcedure.mockRejectedValue({ message: 'not found', http_code_at_source: 404 });
    let res = createRes();
    await createProcedureRuleGuard(l, log)(reqFor('procedure_create_tag', ['author'], tok('bob', 'author')), res, jest.fn());
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ message: 'Error when checking the procedure rules', details: ['not found'], http_code_at_source: 404 });
    expect(log.error).toHaveBeenCalled();
    l.getProcedure.mockRejectedValue('boom');
    res = createRes();
    await createProcedureRuleGuard(l)(reqFor('procedure_create_tag', ['author'], tok('bob', 'author')), res, jest.fn());
    expect(res.statusCode).toBe(500);
    expect(res.body.details).toEqual(['boom']);
    l.getProcedure.mockRejectedValue(undefined);
    res = createRes();
    await createProcedureRuleGuard(l)(reqFor('procedure_create_tag', ['author'], tok('bob', 'author')), res, jest.fn());
    expect(res.statusCode).toBe(500);
  });
});
