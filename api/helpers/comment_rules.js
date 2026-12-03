'use strict';

const { scopeNames } = require('./user_security');

const OWNERSHIP = {
  add_conversation: null,
  update_conversation: null,
  add_comment: null,
  delete_conversation: 'first_comment_author_or_admin',
  update_comment: 'comment_author',
  delete_comment: 'comment_author_or_admin',
  post_comment_file: 'comment_author',
  delete_comment_file: 'comment_author'
};

const forbidden = (message) => ({ message, details: [], http_code_at_source: 403 });
const conflict = (message) => ({ message, details: [], http_code_at_source: 409 });

function ruleFor(operationId) {
  const match = /^(procedure_)?element_(.+)$/.exec(operationId || '');
  if (!match || !Object.prototype.hasOwnProperty.call(OWNERSHIP, match[2])) {
    return undefined;
  }
  return { root: match[1] ? 'procedure' : 'execution', ownership: OWNERSHIP[match[2]] };
}

async function checkOwnership({ ownership, username, isAdmin, ids, loaders, key }) {
  const { root, root_id, version, elem_id, conversation_id, comment_id } = ids;
  const loadComment = () => (root === 'execution'
    ? loaders.getExecutionComment(root_id, elem_id, conversation_id, comment_id, key)
    : loaders.getProcedureComment(root_id, version, elem_id, conversation_id, comment_id, key));

  switch (ownership) {
    case 'comment_author': {
      const comment = await loadComment();
      return comment && comment.user_name === username ? null : forbidden('Only the author of the comment can change it.');
    }
    case 'comment_author_or_admin': {
      if (isAdmin) {
        return null;
      }
      const comment = await loadComment();
      return comment && comment.user_name === username ? null : forbidden('Only the author of the comment or an admin can delete it.');
    }
    case 'first_comment_author_or_admin': {
      if (isAdmin) {
        return null;
      }
      const conversation = root === 'execution'
        ? await loaders.getExecutionConversation(root_id, elem_id, conversation_id, key)
        : await loaders.getProcedureConversation(root_id, version, elem_id, conversation_id, key);
      const comments = conversation && Array.isArray(conversation.comments) ? conversation.comments : [];
      if (comments.length === 0 || (comments[0] && comments[0].user_name === username)) {
        return null;
      }
      return forbidden('Only the author of the first comment or an admin can delete the conversation.');
    }
    default:
      return null;
  }
}

async function checkCommentRule({ rule, decoded, ids, key, loaders }) {
  if (rule.root === 'execution') {
    const execution = await loaders.getExecution(ids.root_id, key);
    if (execution && execution.status === 'FINALIZED') {
      return conflict(`Execution ${ids.root_id} is FINALIZED. Comments can no longer be changed.`);
    }
  } else if (`${ids.version}` === '0') {
    return conflict('Comments are not available on the working copy (version 0).');
  }
  return checkOwnership({
    ownership: rule.ownership,
    username: decoded ? decoded.username : undefined,
    isAdmin: scopeNames(decoded ? decoded.scopes : undefined).includes('admin'),
    ids,
    loaders,
    key
  });
}

const valueOf = (params, name) => (params[name] ? params[name].value : undefined);

function createCommentRuleGuard(loaders, log) {
  return async function commentRuleGuard(req, res, next) {
    const operation = req.swagger ? req.swagger.operation : undefined;
    const params = req.swagger ? req.swagger.params : undefined;
    const rule = operation && params ? ruleFor(operation.operationId) : undefined;
    if (!rule) {
      return next();
    }
    try {
      const error = await checkCommentRule({
        rule,
        decoded: req.jwt,
        ids: {
          root: rule.root,
          root_id: valueOf(params, rule.root === 'execution' ? 'execution_id' : 'procedure_id'),
          version: valueOf(params, 'version'),
          elem_id: valueOf(params, 'elem_id'),
          conversation_id: valueOf(params, 'conversation_id'),
          comment_id: valueOf(params, 'comment_id')
        },
        key: req.headers['authorization'] || '',
        loaders
      });
      if (error) {
        return res.status(error.http_code_at_source).json(error);
      }
    } catch (err) {
      if (log) {
        log.error(`comment rule check failed. operationId: ${operation.operationId}`, err);
      }
      const status = err && err.http_code_at_source ? err.http_code_at_source : 500;
      return res.status(status).json({
        message: 'Error when checking the comment rules',
        details: [err && err.message ? err.message : `${err}`],
        http_code_at_source: status
      });
    }
    return next();
  };
}

module.exports.OWNERSHIP = OWNERSHIP;
module.exports.ruleFor = ruleFor;
module.exports.checkCommentRule = checkCommentRule;
module.exports.createCommentRuleGuard = createCommentRuleGuard;
