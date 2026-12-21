# Krikbuzz Live — M1 Developer Handoff

## 1. Current Architecture

The application uses Node.js, SQLite, WebSockets and HTML/JavaScript.

| File | Responsibility |
|---|---|
| `src/server.js` | HTTP routes and application lifecycle |
| `src/store.js` | Demo match state and deliveries |
| `src/scorearchive.js` | Provider deliveries and corrections |
| `src/ballhub.js` | WebSocket broadcasting and replay |
| `src/predictions.js` | Prediction persistence and scoring |
| `src/chat.js` | Persistent chat history |
| `src/provider.js` | Sportmonks integration |
| `web/index.html` | Main application interface |
| `web/demo.html` | Simulated match interface |

## 2. Missing M1 Functionality

The following features are not implemented:

- User signup and login.
- Persistent user accounts.
- Session management.
- Current authenticated user profile.
- Server-side fan/admin role enforcement.
- Authenticated prediction submission.
- Authenticated chat submission.

Existing prediction and chat records use textual subject identifiers.

## 3. Required API Contracts

Signup, login, logout and current-user APIs are proposed contracts. None of the routes below is implemented in `src/server.js`.

| Method | Endpoint | Request |
|---|---|---|
| POST | `/api/auth/signup` | `{email,password,name}` |
| POST | `/api/auth/login` | `{email,password}` |
| POST | `/api/auth/logout` | Current session |
| GET | `/api/auth/me` | Current session |

Successful signup and login should return `{token,user}`.

## 4. Role Requirements

**Fan**
- View matches and live scores.
- Submit predictions.
- Participate in chat.
- View personal statistics.

**Admin**
- All fan permissions.
- Authorized administrative operations.

Public registration must never grant admin privileges.

## 5. Database Requirements

Proposed new entities:

**Users**
- ID
- Name
- Normalized email
- Secure password credential
- Role
- Account status
- Created and updated timestamps

**Sessions**
- Session identifier
- Associated user ID
- Expiry
- Revocation status

Preserve existing tables, including:
- `fan_predictions`
- `over_predictions`
- `match_chat`
- `match_state`
- `balls`

Historical `subject` values are text and do not establish account ownership. Do not automatically map them to users. Preserve existing records unless an approved migration mapping exists.

## 6. M4 Predictions Integration

Existing `src/predictions.js` contains internal prediction creation, locking, settlement and leaderboard logic.

The two prediction types use separate tables and rules. `over_predictions` stores per-over buckets, scored 10/3/0 for exact, adjacent and other buckets. Demo overs are settled by the simulator and recovered from stored balls on startup. Real-provider over settlement is not connected. `fan_predictions` stores fixture winner and innings-score picks, closed at the fixture start. Completed fixtures award 10 or 0 for winners, and 10 for an exact innings score, 5 within 10 runs, or 0 otherwise. The leaderboard aggregates settled rows from both tables.

The developer must:
- Associate new predictions with verified account IDs.
- Enforce one prediction per fan per over.
- Preserve over locking.
- Preserve 10/3/0 scoring.
- Add personal prediction history.
- Reject unauthorized submissions.

## 7. M5 Chat Integration

Existing `src/chat.js` handles persistent chat history and internal message insertion.

The hub broadcasts stored messages and can replay them using `chatSince`. There is no public authenticated message submission route. The WebSocket `since` cursor tracks match events, including provider corrections, while `chatSince` tracks chat message IDs. These cursors are independent.

The developer must:
- Associate new messages with authenticated users.
- Enforce 5 messages per 10 seconds per user.
- Add AI moderation.
- Return HTTP 422 for rejected abusive messages.
- Preserve message persistence and WebSocket replay.

## 8. Security Requirements

- Use a well-reviewed password hashing implementation.
- Never store plain-text passwords.
- Validate and normalize email addresses.
- Use secure session/token handling.
- Enforce authorization on the server.
- Protect admin-only operations.
- Add rate limits to authentication endpoints.
- Avoid exposing credentials or tokens in logs.
- Review session expiry and revocation.
- Perform independent security testing.

## 9. Acceptance Tests

Verify:

1. Successful registration.
2. Duplicate email rejection.
3. Successful login.
4. Invalid credentials rejection.
5. Session expiry and logout.
6. Fan/admin permission separation.
7. Unauthorized prediction rejection.
8. Prediction ownership and duplicate prevention.
9. Correct prediction locking and scoring.
10. Chat rate limiting and moderation.
11. Chat persistence and replay.
12. Existing live feed and WebSocket regression tests.

## 10. Files Requiring Developer Attention

- `src/server.js`
- `src/predictions.js`
- `src/chat.js`
- `src/ballhub.js`
- `src/config.js`
- `web/index.html`
- `web/demo.html`
- `test/`
- `browser/`
- `README.md`

Additional authentication modules and database migrations will be required.

## 11. Recommended Implementation Order

1. Review existing database and historical identifiers.
2. Design account and session persistence.
3. Implement signup, login and logout.
4. Implement server-side role enforcement.
5. Integrate authenticated predictions.
6. Integrate authenticated chat and moderation.
7. Add frontend account workflows.
8. Run regression and security tests.
9. Update documentation.

## Final Status

This document is a developer handoff only.

Authentication has not been implemented. No existing functionality should be treated as authenticated until the developer has implemented and tested it.

Implementation and independent security review must be performed in a supported development environment by a qualified developer.
