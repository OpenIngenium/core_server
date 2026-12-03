'use strict';

const fs = require('fs');
const path = require('path');
const jsyaml = require('js-yaml');
const { OWNERSHIP, ruleFor, checkCommentRule, createCommentRuleGuard } = require('../../../api/helpers/comment_rules');

const spec = jsyaml.load(fs.readFileSync(path.join(__dirname, '../../../api/swagger/swagger.yaml'), 'utf8'));
const operations = [];
for (const [p, ops] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(ops)) {
    if (op && op.operationId) {
      operations.push({ path: p, method, id: op.operationId });
    }
  }
}

const tok = (username, ...scopes) => ({ username, scopes: scopes.map((scope) => ({ scope, venue_group_id: '' })) });
const loaders = ({ execution = { status: 'IDLE' }, conversation = { comments: [{ user_name: 'amy' }, { user_name: 'bob' }] }, comment = { user_name: 'amy' } } = {}) => ({
  getExecution: jest.fn().mockResolvedValue(execution),
  getExecutionConversation: jest.fn().mockResolvedValue(conversation),
  getExecutionComment: jest.fn().mockResolvedValue(comment),
  getProcedureConversation: jest.fn().mockResolvedValue(conversation),
  getProcedureComment: jest.fn().mockResolvedValue(comment)
});
const execIds = { root: 'execution', root_id: 'x1', elem_id: 'e1', conversation_id: 'c1', comment_id: 'm1' };
const procIds = { root: 'procedure', root_id: 'p1', version: 2, elem_id: 'e1', conversation_id: 'c1', comment_id: 'm1' };
const code = async (operationId, decoded, extra = {}) => {
  const rule = ruleFor(operationId);
  const error = await checkCommentRule({
    rule, decoded, ids: extra.ids || (rule.root === 'execution' ? execIds : procIds), key: 'Bearer t', loaders: extra.loaders || loaders(extra.data)
  });
  return error ? error.http_code_at_source : 200;
};

describe('ruleFor over swagger.yaml', () => {
  test('every non-GET comment / conversation operation has a rule (16), reads have none', () => {
    const commentOps = operations.filter((o) => /\/conversations/.test(o.path));
    const writes = commentOps.filter((o) => o.method !== 'get');
    expect(writes).toHaveLength(16);
    for (const o of writes) {
      expect([o.id, ruleFor(o.id)]).toEqual([o.id, expect.any(Object)]);
    }
    for (const o of commentOps.filter((x) => x.method === 'get')) {
      expect([o.id, ruleFor(o.id)]).toEqual([o.id, undefined]);
    }
    const ruled = operations.filter((o) => ruleFor(o.id)).map((o) => o.id);
    expect(ruled.sort()).toEqual(writes.map((o) => o.id).sort());
  });

  test('root and ownership per operation', () => {
    expect(ruleFor('element_update_comment')).toEqual({ root: 'execution', ownership: 'comment_author' });
    expect(ruleFor('procedure_element_delete_conversation')).toEqual({ root: 'procedure', ownership: 'first_comment_author_or_admin' });
    expect(ruleFor('element_add_conversation')).toEqual({ root: 'execution', ownership: null });
    expect(Object.keys(OWNERSHIP)).toHaveLength(8);
    expect(ruleFor('element_get_comment')).toBeUndefined();
    expect(ruleFor('update_execution')).toBeUndefined();
    expect(ruleFor(undefined)).toBeUndefined();
  });
});

describe('ownership (CORE-10, matches IngComment / IngConversation)', () => {
  test.each(['element', 'procedure_element'])('%s: edit a comment = the author only (not even admin)', async (prefix) => {
    expect(await code(`${prefix}_update_comment`, tok('amy', 'basic'))).toBe(200);
    expect(await code(`${prefix}_update_comment`, tok('bob', 'basic'))).toBe(403);
    expect(await code(`${prefix}_update_comment`, tok('root', 'basic', 'admin'))).toBe(403);
  });

  test.each(['element', 'procedure_element'])('%s: delete a comment = the author or admin', async (prefix) => {
    expect(await code(`${prefix}_delete_comment`, tok('amy', 'basic'))).toBe(200);
    expect(await code(`${prefix}_delete_comment`, tok('bob', 'basic'))).toBe(403);
    const l = loaders();
    expect(await code(`${prefix}_delete_comment`, tok('root', 'basic', 'admin'), { loaders: l })).toBe(200);
    expect(l.getExecutionComment).not.toHaveBeenCalled();
    expect(l.getProcedureComment).not.toHaveBeenCalled();
  });

  test.each(['element', 'procedure_element'])('%s: comment files = the author only', async (prefix) => {
    for (const op of ['post_comment_file', 'delete_comment_file']) {
      expect(await code(`${prefix}_${op}`, tok('amy', 'basic'))).toBe(200);
      expect(await code(`${prefix}_${op}`, tok('root', 'basic', 'admin'))).toBe(403);
    }
  });

  test.each(['element', 'procedure_element'])('%s: delete a conversation = first comment author, admin, or empty', async (prefix) => {
    const op = `${prefix}_delete_conversation`;
    expect(await code(op, tok('amy', 'basic'))).toBe(200);
    expect(await code(op, tok('bob', 'basic'))).toBe(403);
    expect(await code(op, tok('root', 'admin'))).toBe(200);
    expect(await code(op, tok('bob', 'basic'), { data: { conversation: { comments: [] } } })).toBe(200);
    expect(await code(op, tok('bob', 'basic'), { data: { conversation: {} } })).toBe(200);
    expect(await code(op, tok('bob', 'basic'), { data: { conversation: { comments: [null] } } })).toBe(403);
  });

  test('anyone may resolve, change the type, start a conversation or reply', async () => {
    for (const op of ['element_add_conversation', 'element_update_conversation', 'element_add_comment',
      'procedure_element_add_conversation', 'procedure_element_update_conversation', 'procedure_element_add_comment']) {
      expect([op, await code(op, tok('eve', 'basic'))]).toEqual([op, 200]);
    }
  });

  test('loaders get the ids from the path', async () => {
    const l = loaders();
    await code('element_update_comment', tok('amy'), { loaders: l });
    expect(l.getExecution).toHaveBeenCalledWith('x1', 'Bearer t');
    expect(l.getExecutionComment).toHaveBeenCalledWith('x1', 'e1', 'c1', 'm1', 'Bearer t');
    await code('element_delete_conversation', tok('amy'), { loaders: l });
    expect(l.getExecutionConversation).toHaveBeenCalledWith('x1', 'e1', 'c1', 'Bearer t');
    await code('procedure_element_update_comment', tok('amy'), { loaders: l });
    expect(l.getProcedureComment).toHaveBeenCalledWith('p1', 2, 'e1', 'c1', 'm1', 'Bearer t');
    await code('procedure_element_delete_conversation', tok('amy'), { loaders: l });
    expect(l.getProcedureConversation).toHaveBeenCalledWith('p1', 2, 'e1', 'c1', 'Bearer t');
  });

  test('a token without username or scopes; a missing comment', async () => {
    expect(await code('element_update_comment', undefined)).toBe(403);
    expect(await code('element_delete_comment', undefined)).toBe(403);
    expect(await code('element_update_comment', tok('amy'), { data: { comment: null } })).toBe(403);
    expect(await code('element_delete_comment', tok('amy'), { data: { comment: null } })).toBe(403);
  });
});

describe('FINALIZED executions and working copies', () => {
  test('every execution comment change is refused on a FINALIZED execution, even for admin and the author', async () => {
    for (const op of Object.keys(OWNERSHIP)) {
      const data = { execution: { status: 'FINALIZED' } };
      expect([op, await code(`element_${op}`, tok('amy', 'basic', 'admin'), { data })]).toEqual([op, 409]);
    }
    for (const status of ['IDLE', 'CLOSED', 'IN_REVIEW']) {
      expect(await code('element_add_comment', tok('eve'), { data: { execution: { status } } })).toBe(200);
    }
    expect(await code('element_add_comment', tok('eve'), { data: { execution: null } })).toBe(200);
  });

  test('procedure comments are refused on the working copy (version 0)', async () => {
    for (const op of Object.keys(OWNERSHIP)) {
      expect([op, await code(`procedure_element_${op}`, tok('amy', 'admin'), { ids: { ...procIds, version: 0 } })]).toEqual([op, 409]);
    }
    expect(await code('procedure_element_add_comment', tok('amy'), { ids: { ...procIds, version: '0' } })).toBe(409);
    expect(await code('procedure_element_add_comment', tok('amy'), { ids: { ...procIds, version: 1 } })).toBe(200);
  });
});

describe('createCommentRuleGuard (express middleware)', () => {
  const createRes = () => {
    const res = { statusCode: 0, body: undefined };
    res.status = jest.fn((c) => { res.statusCode = c; return res; });
    res.json = jest.fn((payload) => { res.body = payload; return res; });
    return res;
  };
  const p = (value) => ({ value });
  const reqFor = (operationId, decoded, params, headers = { authorization: 'Bearer t' }) => ({
    swagger: { operation: { operationId }, params }, jwt: decoded, headers
  });
  const execParams = { execution_id: p('x1'), elem_id: p('e1'), conversation_id: p('c1'), comment_id: p('m1') };

  test('passes requests without a rule', async () => {
    const guard = createCommentRuleGuard(loaders());
    for (const req of [{ headers: {} }, { swagger: { operation: {} }, headers: {} }, reqFor('element_get_comment', tok('a'), execParams)]) {
      const next = jest.fn();
      await guard(req, createRes(), next);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  test('refuses another user\'s comment edit, allows the author', async () => {
    const l = loaders();
    const guard = createCommentRuleGuard(l);
    let res = createRes();
    const next = jest.fn();
    await guard(reqFor('element_update_comment', tok('bob', 'basic'), execParams), res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.message).toBe('Only the author of the comment can change it.');
    expect(next).not.toHaveBeenCalled();
    res = createRes();
    await guard(reqFor('element_update_comment', tok('amy', 'basic'), execParams, {}), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(l.getExecutionComment).toHaveBeenLastCalledWith('x1', 'e1', 'c1', 'm1', '');
  });

  test('reads the procedure id and version', async () => {
    const l = loaders();
    const res = createRes();
    await createCommentRuleGuard(l)(reqFor('procedure_element_add_conversation', tok('amy'),
      { procedure_id: p('p1'), version: p(0), elem_id: p('e1') }), res, jest.fn());
    expect(res.statusCode).toBe(409);
    const next = jest.fn();
    await createCommentRuleGuard(l)(reqFor('procedure_element_delete_comment', tok('amy'),
      { procedure_id: p('p1'), version: p(3), elem_id: p('e1'), conversation_id: p('c1'), comment_id: p('m1') }), createRes(), next);
    expect(next).toHaveBeenCalled();
    expect(l.getProcedureComment).toHaveBeenCalledWith('p1', 3, 'e1', 'c1', 'm1', 'Bearer t');
  });

  test('refuses (fails closed) when archive cannot be read', async () => {
    const log = { error: jest.fn() };
    const l = loaders();
    l.getExecution.mockRejectedValue({ message: 'not found', http_code_at_source: 404 });
    let res = createRes();
    await createCommentRuleGuard(l, log)(reqFor('element_add_comment', tok('a'), execParams), res, jest.fn());
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ message: 'Error when checking the comment rules', details: ['not found'], http_code_at_source: 404 });
    expect(log.error).toHaveBeenCalled();
    l.getExecution.mockRejectedValue('boom');
    res = createRes();
    await createCommentRuleGuard(l)(reqFor('element_add_comment', tok('a'), execParams), res, jest.fn());
    expect(res.statusCode).toBe(500);
    expect(res.body.details).toEqual(['boom']);
    l.getExecution.mockRejectedValue(undefined);
    res = createRes();
    await createCommentRuleGuard(l)(reqFor('element_add_comment', tok('a'), execParams), res, jest.fn());
    expect(res.statusCode).toBe(500);
  });
});
