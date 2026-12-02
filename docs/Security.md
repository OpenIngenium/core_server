# Security

This page documents what is **actually implemented** in this repository. It
does not assert the service is "secure" — only what mechanisms exist and
where their boundaries are.

## Authentication: RS256 JWT

Every request (except the exceptions below) must carry
`Authorization: Bearer <jwt>`. The `UserSecurity` handler registered with
`swaggerTools.swaggerSecurity()` in `index.js` is created by
`createUserSecurity(public_pem)` (`api/helpers/user_security.js`, unit-tested
at 100% in `tests/unit/helpers/user_security.test.js`). It does the following
on every request that reaches it:

1. If the operation's `required_scopes` is an explicitly **empty array**,
   skip verification entirely and call back with no error
   — see [the health exception](#the-health-exception).
2. Read `Authorization` (or `authorization`) from request headers; if it does
   not start with `bearer ` (case-insensitive), respond `401
   {"message": "api key was not provided"}` and end the response directly.
3. Otherwise, verify the token with `jwt.verify(token, public_pem, {
   algorithms: ['RS256']})`. **`RS256` is hardcoded** — no other algorithm is
   accepted, and critically, `public_pem` (from `config.public_pem` /
   `PUBLIC_PEM`) means the server verifies against a public key, not a
   shared secret, consistent with an external identity provider signing
   tokens with a private key this service never sees.
4. On verification failure, respond `403 {"message": "access denied:
   <error>"}`.
5. On success, take the scope names from the token's `scopes` claim
   (`{scope, venue_group_id}` objects or plain strings; a missing claim means
   no scopes) and intersect them with the operation's `required_scopes` (via
   `lodash.intersection`); if the intersection is non-empty, proceed with
   `req.jwt = decoded` set; otherwise respond `403 {"message": "user does not
   have the permission"}`. The `venue_group_id` of each scope is not checked
   here.

`core_server` never issues, refreshes, or stores tokens — it is a **verifier
only**. Where tokens come from (an SSO/identity provider) is outside this
repository and not documented here.

## Authorization: scopes

Scopes are declared once, document-wide, in
`api/swagger/swagger.yaml#securityDefinitions.UserSecurity.scopes`:

| Scope | Declared meaning (verbatim from the spec) |
|---|---|
| `admin` | Administrative permission such as adding venues, managing users, etc. |
| `execute:wsts` | Execute procedures on WSTS Venues |
| `execute:testbed` | Execute procedures on Testbed Venues |
| `execute:sit` | Execute procedures on System I&T Venues |
| `execute:other` | Execute procedures on other Venues |
| `config_mgmt` | Make changes to project configurations such as command dictionary |
| `imcm` | Information management configuration management to release procedure |
| `test_lead` | Test lead |
| `author` | authoring procedure |
| `basic` | basic level permission that includes adding comments |

The document-level `security:` block requires **`basic`** (decision D1 of
the scope audit; until 2026-11-19 it listed all ten scopes). It applies to
every operation without its own `security:` block, and only GET operations
rely on it (265 of them; `tests/unit/swagger_security.test.js` fails if a
non-GET operation falls back to it). Individual operations declare other
scopes: e.g. `POST /executions` requires one of
`execute:wsts`/`execute:testbed`/`execute:sit`/`execute:other`; `GET` and
`POST /logging` require `admin`; the
two search POSTs (`/executions/{id}/search`,
`/procedures/{id}/versions/{v}/search`) require `basic`; `boundary_elem`,
`message` and `DELETE /executions/{execution_id}` require an `execute:*` scope
(the UI grants `delete` on `Execution` to the `execute:*` scopes only, and has no
delete-execution button). A role without `basic` therefore
can't read through core (the UI's Execution and Authoring pages require
`basic` too). **Scope
requirements are declared per-operation in the spec** — consult
`api/swagger/swagger.yaml` for any specific endpoint rather than assuming
the document default applies.

### Venue availability at the execution entry point

The scope check above uses scope **names** only: any execute scope is enough to
start, resume, continue or run an execution, whatever the venue's type or group.

- `POST /executions` requires the venue to be `AVAILABLE` (`409` otherwise);
  archive already refused `IN_USE` and `DOWN`. The venue group's status is
  **not** checked, so venues of INACTIVE groups can still be started from the
  venue detail page, as before.
- Other execution operations are allowed by role (see below).

### Execution roles

After the scope check and the schema validation, `api/helpers/execution_roles.js`
(an Express middleware mounted in `index.js` before the router) checks the
caller's role in the execution for every `execute:*` operation on
`/executions/{execution_id}/...`. The roles are the UI's
(`execution-store.js`):

- **TC**: the venue's current test conductor (`venue_status.test_conductor`);
- **one of the TCs**: in the execution's `test_conductors`;
- **participant**: in `participants`; **approver**: in `redline_approvers`;
- **admin**: the `admin` scope.

| Who | Operations |
|---|---|
| TC | pause, halt, `DELETE break_points`, `PUT switch_wait`, `DELETE switch_wait_flag`, `boundary_elem`, `suspend_resume`, `new_run`, `compute`, procedure-section `import`/`call` |
| TC, one of the TCs or admin | `refresh`; `POST /status` when the execution is open or `SUSPENDED` (Close, Suspend, Force Close) |
| one of the TCs or admin | override, update override, discard override |
| one of the TCs | `POST steps/{id}/result`, `message` (the execution service, with the TC's token, also after Force Close released the venue) |
| TC or participant | creating, moving, copying and deleting elements; element files; element `PATCH` (title, description, breakpoint); step and procedure-section inputs. An element `PATCH` that carries `execution` (results) also needs one of the TCs |
| TC, participant or approver | modify (start a redline), justify, discard. Justifying an `APPROVED` redline, and bulk justify/discard of a set that includes one, needs the TC or an approver |
| TC or approver | approve (single and bulk) |
| per field | `PATCH /executions/{id}`: `description` → TC, participant or approver; `activity_report_content`/`data_review_content` → anyone with the execute scope; every other field (mode, delay, pause conditions, dictionaries, participants, approvers, current step, status) → TC |
| unchanged | create, import, delete (the UI has no delete flow; the execute scope is all it grants), resume, run, continue (their own checks), execution-level files (activity report / data review), the switch-wait GETs, as-run review status changes (`CLOSED`/`IN_REVIEW`/`FINALIZED`) |

- Refusal: `403 "Not allowed: <operationId> on execution <id> can only be done
  by <role>."`. An unknown execution gives `404`; if archive can't be read the
  request is refused with archive's status (fail closed).
- Overrides also follow the UI's rules: a blank justification gets `400` and a
  `FINALIZED` execution gets `409`.
- `tests/unit/helpers/execution_roles.test.js` fails if an `execute:*`
  operation has no rule and isn't listed as unguarded.
- There is no admin exception for the TC-only operations, as in the UI; script
  tokens (ingenium-lib, user `script`) are not the TC.

### Authoring rules

`api/helpers/procedure_rules.js` (an Express middleware after the execution
roles) applies the UI's authoring rules to the `author`-scoped procedure
operations and to `POST /procedures/{id}/versions/{v}/status`:

- **Working-copy lock.** Every working-copy change (elements, steps, inputs,
  tags, files, search & replace, revert/load, import into the procedure, new
  version, and validation with `update: true`) needs the lock to be free or
  held by the caller (`locked_by` empty, missing, or the caller); otherwise
  `409 "Procedure <id> is locked by <user>."`. Validation with `update: true`
  is only for version 0.
- **`PATCH /procedures/{id}`**: `locked_by` may be cleared by any author
  (Unlock, Done Editing) or set to the caller when the lock is free or already
  theirs; anything else is `403`/`409`. Title, description, institutional id,
  author, hazardous, type and labels can be edited by any author, as in the
  UI. The body is `ProcedurePatchInput` (no `obsolete`). Labels added to a
  procedure must exist (`400` otherwise); labels it already has are kept.
- **Version workflow** (`ProcedureVersionDropdownButton.vue`):

  | Action | From | Scopes |
  |---|---|---|
  | SUBMIT / UNSUBMIT | VERSIONED / SUBMITTED | `author`, `imcm` or `admin` |
  | APPROVE / UNAPPROVE | SUBMITTED / APPROVED | `test_lead`, `imcm` or `admin` |
  | RELEASE / UNRELEASE | APPROVED / RELEASED | `imcm` or `admin` |
  | OBSOLETE / UNOBSOLETE | RELEASED / OBSOLETE | `imcm` or `admin` |

  Wrong scope: `403`; wrong status or version 0: `409`.
- **Version metadata** (`PATCH /procedures/{id}/versions/{v}`,
  `ProcedureVersionPatchInput`): on a numbered version only
  `version_description` and `institutional_release_id` (the Edit menu);
  APPROVED versions also need `test_lead`, `imcm` or `admin`, RELEASED and
  OBSOLETE versions `imcm` or `admin`. On the working copy (version 0) only
  `flight_dictionary_version` and `sse_dictionary_version` (the side panel's
  Dictionaries dropdown in edit mode), with the working-copy lock. Anything
  else is `409`. A new version's `version_author` is always the caller.
- **Labels**: a new label needs a non-empty name and description.
- **Step palette**: a new element must be of a type the step palette offers.
  A built-in type that is `DISABLE`d in the palette, or a custom-script step
  whose `script_id` is not in the custom palette, gets `400`. Types that are
  not in the palette are not checked. If dict_service can't be read, the
  element is not created (`503`).

### Dictionary versions

`PATCH /executions/{id}` (test conductor) and `PATCH /procedures/{id}/versions/0`
accept a `flight_dictionary_version` / `sse_dictionary_version` only if
dict_service has that version (`GET /dictionaries/{flight|sse}/versions/{v}`,
with the caller's token) and it is `PUBLISHED` or `RELEASED`, as the
Dictionaries dropdown lists. `""` clears the selection. Unknown or
unpublished versions get `400`; if dict_service can't be read the change is
refused with its status (`503` if unreachable).

### Comments and conversations

`api/helpers/comment_rules.js` (an Express middleware after the authoring
rules) applies the UI's rules (`IngComment.vue`, `IngConversation.vue`) to the
16 comment and conversation changes, execution and procedure variants:

| Operation | Who |
|---|---|
| edit a comment | its author |
| delete a comment | its author or `admin` |
| delete a conversation | `admin`, the author of its first comment, or anyone if it has no comments |
| add or remove a comment file | the comment's author |
| start a conversation, reply, resolve/unresolve, change the type | anyone with `basic` |

- Every change on a `FINALIZED` execution, and every procedure comment change
  on the working copy (version 0), gets `409`; the UI hides them.
- Refusal: `403 "Only the author of the comment can change it."` (and
  similar). If archive can't be read the request is refused (fail closed).
- The bodies are limited to what the UI sends: `CommentInput` = `{content}`,
  `ConversationInput` / `ProcedureConversationInput` = `{type, status}`
  (`additionalProperties: false`), so the author (`user_name`), ids and the
  comments of a conversation can't be set by the client.

### Venue status (admin)

- `PATCH /venues/{id}/status` (`VenueStatusInput`) takes only
  `{status: AVAILABLE|DOWN|UNKNOWN|RETIRED}`; `IN_USE`, the test conductor and
  the execution are set by core when executions start and end. A venue that is
  `IN_USE` can't change status or be deleted (`400`).
- Venues and venue groups are created and edited as before (`Venue`,
  `VenueInput`, `VenueGroupInput`).

### Execution inputs and status changes

- `POST /executions` accepts only `{venue_id}` (`ExecutionInfoInput`,
  `additionalProperties: false`), which is what the UI sends. Test conductors,
  status, transitions and times are set by the server.
- `PATCH /executions/{execution_id}` accepts only `ExecutionUpdateInput`
  (`additionalProperties: false`): the fields the UI sends (`description`,
  `activity_report_content`, `data_review_content`, `mode`, `delay`,
  `pause_conditions`, the dictionary versions, `participants`,
  `redline_approvers`, `current_step_id/title/number`) plus `status`, which the
  execution service sets with the test conductor's token, limited to
  `IDLE`/`RUNNING`/`PAUSED`/`HALTED`. Anything else (`test_conductors`,
  `transitions`, `run_for_score`, times, venue fields, counts) is a `400`
  schema-validation error.
- `POST /executions/{execution_id}/status` needs one of the execute scopes (as
  before; archive asks for them as well, and the seeded Admin role holds them),
  and allows only the transitions the UI offers:
  - the same status again;
  - an open execution to another open status, `SUSPENDED` or `CLOSED`;
  - `CLOSED → IN_REVIEW` (Approve As-Run), `IN_REVIEW → FINALIZED` (Complete
    Closeout), `IN_REVIEW → CLOSED` (Undo), and `FINALIZED → IN_REVIEW`
    (Unfinalize, `admin` only: `403` otherwise).

  Other changes (for example open → `IN_REVIEW`/`FINALIZED`, which would skip
  closing the execution and releasing its venue, or `CLOSED → FINALIZED`) get
  `409`. Reopening a completed execution was already refused.

### Why OAuth2 for a JWT-only API?

`api/swagger/swagger.yaml`'s own comment (lines 16-20) explains this
directly: Swagger 2.0's native `apiKey` security type has no concept of
scopes, so the spec declares `type: oauth2` (`flow: implicit`) purely as a
vehicle to let `swagger-tools` enforce per-operation scopes — there is
**no actual OAuth2 authorization-code/implicit flow** implemented or
expected; `authorizationUrl: www.sample.com` is a placeholder, never used.

## The health exception

`GET /health` declares `security: []` (an explicitly empty array) in
`api/swagger/swagger.yaml`, which the `UserSecurity` handler special-cases
to skip verification entirely. This is the **only**
endpoint that requires no token at all — confirmed by inspecting every
operation's `security:` block; all others either use the document default
or declare a non-empty scope list.

## Transport security

`api/swagger/swagger.yaml` declares `schemes: [http]`, and `index.js` calls
`http.createServer(app)` (not `https`). **TLS is not implemented in this
repository** — if this service is exposed over HTTPS in any deployment, that
termination happens outside this codebase (a reverse proxy/load balancer).
This is an **observed absence**, not a claim about how it is deployed in
practice (unknown/not documented here).

## Execution Monitor socket secret

`EMS_SECRET` (`config.ems_secret`) is sent in the Socket.IO handshake `auth`
payload (`auth: { secret }`) when opening the connection to the Execution
Monitor's publish namespace (`index.js:58-62`). It is not put in the URL, so it
does not end up in request or proxy logs. The Execution Monitor compares it in
constant time and refuses the connection when it is wrong, missing, or when the
monitor's own `EMS_SECRET` is unset (it still accepts the older `?secret=` query
parameter, with a deprecation warning). The two services must be configured
with the same `EMS_SECRET`.

## Input validation

Request bodies/parameters are validated against the JSON-Schema-like
definitions in `api/swagger/swagger.yaml` by `swaggerValidator()`
middleware — invalid requests are rejected with `400` before reaching any
controller (`index.js:308-338`). Beyond schema-shape validation, individual
`node_funcs.js` functions perform some semantic checks (e.g. "cannot resume
an execution that is not suspended"), but there is no centralized
input-sanitization layer (e.g. HTML sanitization, SQL/NoSQL injection
filtering) visible in this repository — `core_server` has no direct database
access, so classic injection surfaces would live in the ARCHIVE service, not
here.

## Body size limits

`body-parser` is configured with a **500 MB** limit for both JSON and
urlencoded bodies (`index.js:46-47`), explicitly to accommodate large file
uploads through the swagger middleware. This is a functional accommodation,
not a security control — there is no separate request-size-based rate
limiting or throttling implemented.

## What is not implemented (observed absence)

- No rate limiting or brute-force protection on authentication attempts.
- No CORS configuration visible in `index.js` (no `cors` package in
  `package.json`, no manual `Access-Control-*` headers set).
- No CSRF protection (expected for a token-based API with no cookie
  session, but noted for completeness).
- No secrets-management integration (e.g. Vault) — secrets
  (`PUBLIC_PEM`, `FILE_SERVER_SECRET_KEY`, `EMS_SECRET`) are plain
  environment variables.
- No `SECURITY.md` or documented vulnerability-disclosure process (also
  noted in the top-level README).

## Related pages

- [Configuration](Configuration.md) — `PUBLIC_PEM`, `EMS_SECRET`, file-server credentials
- [API Reference](API-Reference.md) — per-resource scope requirements
- [Error Handling](Error-Handling.md) — how auth failures surface to clients
