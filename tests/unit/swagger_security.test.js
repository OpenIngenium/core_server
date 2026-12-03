'use strict';

// Checks the scopes swagger.yaml requires (round 7a of the scope audit).
const fs = require('fs');
const path = require('path');
const jsyaml = require('js-yaml');

const spec = jsyaml.load(fs.readFileSync(path.join(__dirname, '../../api/swagger/swagger.yaml'), 'utf8'));
const EXECUTE = ['execute:wsts', 'execute:testbed', 'execute:sit', 'execute:other'];

const operations = [];
for (const [p, ops] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(ops)) {
    if (op && op.operationId) {
      operations.push({ path: p, method, op });
    }
  }
}
const scopesOf = (operationId) => {
  const { op } = operations.find((o) => o.op.operationId === operationId);
  return (op.security || spec.security)[0].UserSecurity;
};

describe('swagger.yaml security', () => {
  test('the default (reads) requires basic only (decision D1)', () => {
    expect(spec.security).toEqual([{ UserSecurity: ['basic'] }]);
  });

  test('only GET operations use the default', () => {
    const nonGetOnDefault = operations.filter((o) => !o.op.security && o.method !== 'get')
      .map((o) => `${o.method.toUpperCase()} ${o.path}`);
    expect(nonGetOnDefault).toEqual([]);
  });

  test.each([
    ['get_logging', ['admin']],
    ['update_logging', ['admin']],
    ['delete_execution', ['admin']],
    ['search_execution', ['basic']],
    ['search_procedure_version', ['basic']],
    ['set_boundary_element', EXECUTE],
    ['post_execution_message', EXECUTE]
  ])('%s requires %j', (operationId, scopes) => {
    expect(scopesOf(operationId)).toEqual(scopes);
  });

  test('health is public', () => {
    const health = operations.find((o) => o.path === '/health' && o.method === 'get');
    expect(health.op.security).toEqual([{ UserSecurity: [] }]);
  });
});

describe('swagger.yaml execution input schemas (round 7c-1)', () => {
  const defs = spec.definitions;
  const bodyRef = (operationId) => {
    const { op } = operations.find((o) => o.op.operationId === operationId);
    return op.parameters.find((p) => p.in === 'body').schema.$ref;
  };

  test('POST /executions takes only venue_id (what the UI sends)', () => {
    expect(bodyRef('create_execution')).toBe('#/definitions/ExecutionInfoInput');
    expect(defs.ExecutionInfoInput.additionalProperties).toBe(false);
    expect(Object.keys(defs.ExecutionInfoInput.properties)).toEqual(['venue_id']);
    expect(defs.ExecutionInfoInput.required).toEqual(['venue_id']);
  });

  test('PATCH /executions/{id} takes only the UI and execution-service fields', () => {
    expect(bodyRef('update_execution')).toBe('#/definitions/ExecutionUpdateInput');
    const input = defs.ExecutionUpdateInput;
    expect(input.additionalProperties).toBe(false);
    expect(Object.keys(input.properties).sort()).toEqual([
      'activity_report_content', 'current_step_id', 'current_step_number', 'current_step_title',
      'data_review_content', 'delay', 'description', 'flight_dictionary_version', 'mode',
      'participants', 'pause_conditions', 'redline_approvers', 'sse_dictionary_version', 'status'
    ]);
    expect(input.properties.status.enum).toEqual(['IDLE', 'RUNNING', 'PAUSED', 'HALTED']);
    for (const name of Object.keys(input.properties)) {
      if (name !== 'status') {
        expect([name, input.properties[name]]).toEqual([name, defs.ExecutionInfo.properties[name]]);
      }
    }
  });

  test('POST /executions/{id}/status keeps the execute scopes only (archive needs them too; an admin holds them through the seeded Admin role)', () => {
    expect(scopesOf('update_execution_status')).toEqual(EXECUTE);
  });
});


describe('swagger.yaml authoring input schemas (round 7d)', () => {
  const defs = spec.definitions;
  const bodyRef = (operationId) => {
    const { op } = operations.find((o) => o.op.operationId === operationId);
    return op.parameters.find((p) => p.in === 'body').schema.$ref;
  };

  test('PATCH /procedures/{id} takes only the fields the UI sends (no obsolete)', () => {
    expect(bodyRef('update_procedure')).toBe('#/definitions/ProcedurePatchInput');
    expect(defs.ProcedurePatchInput.additionalProperties).toBe(false);
    expect(Object.keys(defs.ProcedurePatchInput.properties).sort()).toEqual([
      'author', 'description', 'hazardous', 'institutional_id', 'labels', 'locked_by', 'procedure_type', 'title'
    ]);
  });

  test('PATCH /procedures/{id}/versions/{v} takes the description and revision, and (round 7e) the dictionary versions', () => {
    expect(bodyRef('update_version')).toBe('#/definitions/ProcedureVersionPatchInput');
    expect(defs.ProcedureVersionPatchInput.additionalProperties).toBe(false);
    expect(Object.keys(defs.ProcedureVersionPatchInput.properties).sort()).toEqual([
      'flight_dictionary_version', 'institutional_release_id', 'sse_dictionary_version', 'version_description'
    ]);
  });

  test('a procedure label needs a name and a description', () => {
    expect(bodyRef('create_procedure_label')).toBe('#/definitions/ProcedureLabelInput');
    expect(defs.ProcedureLabelInput.required).toEqual(['name', 'description']);
    expect(defs.ProcedureLabelInput.properties.name.minLength).toBe(1);
    expect(defs.ProcedureLabelInput.properties.description.minLength).toBe(1);
  });
});

describe('swagger.yaml comment and venue status input schemas (round 7e)', () => {
  const defs = spec.definitions;
  const bodyRef = (operationId) => {
    const { op } = operations.find((o) => o.op.operationId === operationId);
    return op.parameters.find((p) => p.in === 'body').schema.$ref;
  };
  const strict = (name, fields) => {
    expect(defs[name].additionalProperties).toBe(false);
    expect(Object.keys(defs[name].properties).sort()).toEqual([...fields].sort());
  };

  test('comments and conversations take only what the UI sends (no user_name, ids or comments)', () => {
    for (const op of ['element_add_comment', 'element_update_comment', 'procedure_element_add_comment', 'procedure_element_update_comment']) {
      expect([op, bodyRef(op)]).toEqual([op, '#/definitions/CommentInput']);
    }
    for (const op of ['element_add_conversation', 'element_update_conversation']) {
      expect([op, bodyRef(op)]).toEqual([op, '#/definitions/ConversationInput']);
    }
    for (const op of ['procedure_element_add_conversation', 'procedure_element_update_conversation']) {
      expect([op, bodyRef(op)]).toEqual([op, '#/definitions/ProcedureConversationInput']);
    }
    strict('CommentInput', ['content']);
    strict('ConversationInput', ['type', 'status']);
    strict('ProcedureConversationInput', ['type', 'status']);
    expect(defs.ProcedureConversationInput.properties.type.enum).toEqual(['COMMENT']);
  });

  test('the comment and conversation models no longer inherit the strict inputs', () => {
    for (const name of ['Comment', 'Conversation', 'ProcedureConversation']) {
      expect([name, defs[name].allOf, defs[name].additionalProperties]).toEqual([name, undefined, undefined]);
    }
    expect(Object.keys(defs.Comment.properties).sort()).toEqual(['comment_id', 'content', 'files', 'time_updated', 'user_name']);
    expect(Object.keys(defs.Conversation.properties).sort()).toEqual(['comments', 'conversation_id', 'resolved_by', 'status', 'time_resolved', 'type']);
    expect(defs.ProcedureConversation.properties.type.enum).toEqual(['COMMENT']);
  });

  test('venue status: only the four values of Change Status, nothing else', () => {
    expect(bodyRef('set_venue_status')).toBe('#/definitions/VenueStatusInput');
    strict('VenueStatusInput', ['status']);
    expect(defs.VenueStatusInput.required).toEqual(['status']);
    expect(defs.VenueStatusInput.properties.status.enum).toEqual(['AVAILABLE', 'DOWN', 'UNKNOWN', 'RETIRED']);
  });

  test('venue admin operations stay admin-only', () => {
    for (const op of ['create_venue', 'update_venue', 'delete_venue', 'set_venue_status', 'create_venue_group', 'update_venue_group']) {
      expect([op, scopesOf(op)]).toEqual([op, ['admin']]);
    }
  });
});
