# @jive-sh/server

Jive's central server: a [Convex](https://www.convex.dev) backend holding Jive's core resources (organizations and
their code repositories) and acting on outside systems through the resources it installs. It
extends [`jive-abstract-backend-convex`](https://github.com/jive-sh/jive-abstract-backend-convex), whose hooks
push the functions and publish the generated client. Design: the Jive API v1 design doc
(`packages/@jive-sh/jive/docs/jive_api_v1_design.md` in the chaine monorepo).

People sign in with a `jive.sh` passkey. Browsers and programs such as the Jive daemon each get their own session.
A pipeline's deploy job or an organization owner can call `provision` with a session token to make sure a resource
such as an npm package exists before the pipeline uses it.

## Signing in, and sessions

Every Jive call takes a **session token** (`jive_…`) as its `sessionToken` argument and nothing else (Alex,
2026-10-28: "There's a session token. That's it"). A token is returned once, when its session opens; only its SHA-256
is stored. Alex (2026-11-01): "a session should only be obtainable via human passkey, cicd oidc token exchange, or
jive mints a token and hands it off to a compute provider running an agent workflow". Two of those exist:

| Way in | Session | Opened by | Lasts |
| --- | --- | --- | --- |
| A person's passkey | A person's (`sessions`) | `auth:register`, `auth:signIn`, or `signInRequests:claim` for a program whose request a passkey approved | A day after its last use (below), revocable with `sessions:signOut` |
| A deploy job's GitHub Actions ID token | A code repository's pipeline (`pipelineSessions`) | `pipelineSessions:signIn` (below) | 1 hour, deleted when it expires |

The third, a session Jive mints for a compute provider running an agent workflow, waits on the compute resource kind.
Each table has one function that writes it, `insertAccountSession` (`convex/model/sessions.ts`) and
`insertPipelineSession` (`convex/model/pipelineSessions.ts`), and `test/sessions.test.ts` fails if any other file in
`convex/` inserts a session or calls either from anywhere but the check before it. A function that acts for a person
starts with `liveSession`, one that acts for a pipeline with `livePipelineSession`; neither accepts the other's
token.

**A person's session lasts a day after its last use** (Alex, 2026-11-06: "Let's do session length of a day and then
the each use you talked about extends the expiry to a day after that moment of use"). A new session lasts 24 hours.
Adding or renaming a passkey resets the expiry to 24 hours after the call. The server checks that the session is
still active before extending it.
Each successful signed-in check-in renews the account session for 24 hours. Online computers use
their regular daemon check-in. Visible app and web clients can also call `sessions:renew` on opening, returning to
view and while a person is reading. Background queries and notification delivery leave the expiry alone.
Pipeline session lifetimes are independent.

Queries (`keychain:list`, `accounts:me`, `approvalDevices:list`) cannot write in Convex, so they check the session
without moving its end. There is no upper limit: a session used at least once a day never ends, until it is signed
out. The end a client got at sign-in goes stale with the first use, so `accounts:me` returns the current one as
`sessionExpiresAt`. Pipeline sessions keep their fixed hour. `test/end-to-end.test.ts` covers passkey sign-up,
a program's sign-in, and how renaming a passkey extends only the caller's session. It also checks that an expired
session cannot read or rename passkeys.

Passkeys use relying party `jive.sh`, so a passkey made on any `*.jive.sh` page (skill-sync's included) works. Two
kinds of origin are accepted: `https://${WEBSITE_DOMAIN}` (`convex/model/webAuthn.ts`), and an Android app's
`android:apk-key-hash:<signing certificate SHA-256, base64url>` when the website's `/.well-known/assetlinks.json`
grants that app `delegate_permission/common.get_login_creds` (`convex/model/androidApps.ts`). The file is read only
for a response claiming an app origin; `@jive-sh/app`'s deploy writes it from the signing keys EAS holds, so it is the
one list of apps allowed to use Jive passkeys. Ceremonies are verified in
actions with `@simplewebauthn/server`; what they record is written by one mutation, so no session exists without
its account and passkey.

| Call | Kind | What it does |
| --- | --- | --- |
| `auth:registrationOptions`, `auth:register` | actions | Create an account (handle derived from a random WebAuthn user id) and its passkey; opens a session |
| `auth:signInOptions`, `auth:signIn` | actions | Usernameless sign-in with any registered passkey; opens a session |
| `auth:addPasskeyOptions` | action | The options of a new passkey, for a session a phone link opened (a phone whose platform does not sync the account's passkey): the account's own WebAuthn user handle, its existing passkeys excluded |
| `keychain:addPasskeyChallenge`, `keychain:authorizeAddPasskey` | actions | The same options for any other session, once an existing passkey answered an assertion for it |
| `auth:addPasskey` | action | Record the passkey made for either's options |
| `keychain:phoneLinkChallenge`, `keychain:openPhoneLink` | actions | Open a phone link, once an existing passkey answered an assertion for it: an approved request whose session may add one passkey |
| `keychain:removePasskeyChallenge`, `keychain:removePasskey` | actions | Remove a passkey, once another of the account's answered an assertion for it |
| `accounts:me` | query | The session's account and passkeys, and when the session ends (`sessionExpiresAt`), or null |
| `sessions:renew` | mutation | Extend a live account session to 24 hours from foreground use. Returns `{ username, sessionExpiresAt }` or null for a signed-out session |
| `sessions:reportPasskeyProvider` | mutation | Record whether the native app holding this session has Jive enabled as an OS passkey provider on its device, extending the live session's expiry |
| `sessions:passkeyProviders` | query | Live sessions of the caller's account that currently report `passkeyProviderEnabled === true`, with device labels when linked |
| `accounts:setUsername` | mutation | Set what the account is shown as: 3 to 32 letters, digits and inner hyphens, unique ignoring case. A name an account had stays its own |
| `accounts:gitIdentity` | query | Read the signed-in account's Git commit identity, returning gitUsername and gitEmail as strings or null |
| `accounts:setGitIdentity` | mutation | Update either Git commit identity field. Omit a field to keep it, or set it to null or a blank string to clear it. Returns both fields |
| `accounts:preferences` | query | Read the signed-in account's chosen appearance, theme, and tab style. Fields are absent until chosen |
| `accounts:setPreferences` | mutation | Update the supplied appearance, theme, or tabStyle fields and return the current preferences. Omitted fields keep their previous values |
| `packageIndex:list` | public query | List indexed npm packages with optional `kind`. Returns `{ name, kind, firstSeenAt, npmUrl }[]` in name order |
| `GET <site>/package-index` | public HTTP | The same JSON array. Optionally pass `?kind=abstraction`, `?kind=connector`, `?kind=resource-provider`, or `?kind=workflow` |
| `GET <site>/completion-index` | public HTTP | Versioned package names and typed inputs for local shell completion. See [Shell completion](#shell-completion). |
| `workflows:list` | query | Compatibility read for older apps, returning workflow names and npm links |
| `sessions:signOut` | mutation | Signs out the device that presents it: every session it holds |
| `signInRequests:open`, `:describe`, `:claim`, `:addCaller` | action, query, action, action | Sign a program in (below) |
| `signInRequests:describeExpired` | query | What the approval page showed of a request that expired, for a live session of the account it asked (below) |
| `signInRequests:refuse` | mutation | A session admin refuses a request opened for the caller's account |
| `POST <site>/sign-in-requests` | HTTP action | Open a sign-in request for a machine, signed with the machine's key (below) |
| `linkedDevices:list`, `:history`, `:rename`, `:trust`, `:untrust` | queries, mutations | The account's devices and their login history (below) |
| `linkedDevices:signOut` | mutation | End this device’s sessions, or another device’s sessions if the caller is a session admin |
| `keychain:list`, `keychain:renamePasskey` | query, mutation | List the account's passkeys or rename one |
| `linkedDevices:sessionAdminChallenge`, `:turnOnSessionAdmin` | action, action | Prove a passkey on this device and grant it session admin |
| `linkedDevices:turnOffSessionAdmin`, `:forget` | mutation, mutation | Clear the role on this device or another if admin, and forget another device if admin |
| `signInRequests:approveOptions`, `:approve` | action, action | Approve an incoming request with a fresh assertion from a session admin |

Account → Profile holds the account name and Git commit identity. Account → Preferences holds appearance, theme,
and tab style. Both preferences calls require the account's own live session. `@jive-sh/server-client` exports the supported
choices as `APPEARANCE_CHOICES`, `LOOK_NAMES`, and `TAB_STYLES`. Clients supply their display defaults for
preferences the account has yet to choose.

**A sign-up sent twice makes one account.** When the answer to `auth:register` is lost, send the same call again, with the
same `challenge` and `response`. The challenge is the sign-up's id. If the first call never arrived, this one creates the
account, within the challenge's five minutes. If it did, the repeat is refused, also when both arrive at the same moment:
"This sign-up was already sent. Sign in with the passkey you just made. If that opens no account, create one again." A repeat
never gets a session, since whoever captured the request could send it too. The refusal doesn't say whether an account was
made, and only a caller who holds the challenge gets it. The server remembers a sent sign-up as its challenge's SHA-256
alone, and a scheduled function deletes it after an hour. From then on, as with any unknown challenge, the answer is "This
passkey prompt expired. Try again." `test/passkey-changes.test.ts` holds each of these, and `test/end-to-end.test.ts` sends
sign-ups, posts and comments at the same moment to a real backend.

The package index looks up unscoped public npm names every minute through the replication API's ordered
`_all_docs` ranges. Each new name is stored with its kind and first-seen time. A later scan keeps each name it finds
again, with its first-seen time, and removes each name npm no longer lists, such as an unpublished package; a scan that
fails part way removes nothing. A complete scan finding the same names as the last one stored touches no stored name: it
reads only the one-row `packageIndexFingerprint`, the SHA-256 of those names, so a minute with no change costs one tiny read. Community Workflows calls the public index with kind `workflow`. See the [Package index API](https://docs.jive.sh/packages/index-api/).

**Changing which passkeys open an account takes a passkey it already has** (`convex/keychain.ts`). A session alone changes
none: each change takes an assertion by one of the account's own passkeys over a challenge issued to that session for that
one change, which the answer spends. The mutation that makes the change checks the session and that passkey again.
Adding one on this device: `keychain:addPasskeyChallenge`, the assertion, `keychain:authorizeAddPasskey` (whose options
hold a challenge only that caller learns), then `auth:addPasskey`. Adding one on a phone that has none: the computer's
passkey opens a link with `keychain:phoneLinkChallenge` and `keychain:openPhoneLink`, the phone claims its session with
the link's secret, and that session adds one passkey within ten minutes (`auth:addPasskeyOptions`, `auth:addPasskey`).
Removing one: `keychain:removePasskeyChallenge` says which devices have a session that ends with it, and another of the
account's passkeys answers, never the one removed, so the last can't be removed and one that works always stays. Every
live session it opened ends, and every one from before 0.26.0 it may have opened, except the caller's; a phone left with
none gets no more requests, and what it approved and nobody claimed opens nothing.
`test/keychain.test.ts` and `test/phone-approval.test.ts` hold every step to that.

**A program signs in through a sign-in request**, since it holds no passkey: it calls `signInRequests:open` and keeps
the claim secret; the person opens the `loginUrl` it returns (`https://jive.sh/login?request=<id>&approval=<secret>`) and signs in or
registers there with a passkey, which approves the request; the program then calls `signInRequests:claim` until it
answers `approved` with a session token of its own. There is no confirmation code (Alex, 2026-11-01: "a human just
signs in with the passkey. none of this code bullshit"). A request lasts 10 minutes and
is claimed once. All of it is plain Convex, so a program calls it with `ConvexHttpClient` or
`POST <deployment>/api/action`.

**A machine's sign-in request names the machine and the programs asking.** `jive-daemon` is the only program on a
machine that signs in (jive 0.13 and later). It holds the machine's key, an ECDSA P-256 pair whose private half never
leaves the machine, and opens its request at `POST <site>/sign-in-requests` (`convex/http.ts`). The request carries:
- the key's public half, the operating system's name for the machine and where the key is kept;
- the programs that asked, as process names, never command lines;
- a signature of `jive-sign-in-open\n<public key>\n<signedAt>` within 5 minutes of the server's clock
  (`convex/model/machineKeys.ts`).

It is an HTTP route only so the server records the address the request came from (`x-forwarded-for`); an action sees
no address. A program that asks while the request waits joins it (`signInRequests:addCaller`, proven by the claim
secret), so one prompt names every program. `claim` on such a request needs the key's signature of
`jive-sign-in-claim\n<requestId>`, so only that machine gets the session.

A machine is one of the account's linked devices (below), keyed by its public key. Approving with "Trust this
machine" (`trustedMachineName` on `auth:signIn` or `auth:register`) trusts the machine under that nickname, which
starts as the operating system's name. Trust is a label only: every sign-in still needs a passkey. Its job is to make a
fake machine stand out (Alex, 2026-11-28: "if it shows up as not trusted then it'll immediately be sus"), so
`describe` and the page show:
- the machine's nickname, or its OS name until it is trusted;
- ✓ trusted or ⚠ untrusted, never a color alone;
- the key's name: three words from the SHA-256 of its public key (`machineKeyNameOf` in `convex/model/naming.ts`), so a
  machine that copies a trusted machine's nickname still shows another key name. Trust follows the whole key, so a key
  made to match a name still shows as untrusted;
- the programs, the address, and roughly where it is.

**A request that expired unanswered keeps what its page showed.** The request is deleted when it expires. Its entry in the
account's login history already holds the programs (executable names only), time, address and place, and the deletion adds
the machine's name, trust and key name as the page last showed them, and the jive version. `signInRequests:describeExpired`
returns them for as long as the entry is kept (at most 90 days, and the newest 50 expired requests of each device), to a live
session of the account the request asked. A visitor who isn't signed in, another account and an ended session get null, the
same answer as for a request that never existed. A request that was approved, refused or claimed also returns null, even
when another account approved it, and so does one that expired before the server kept these details. An expired request
can't be approved, refused or claimed. `test/expired-requests.test.ts` holds each of these.

**The account's linked devices** (`convex/linkedDevices.ts`) are every phone, browser and computer signed in to it, one row
each however many sessions it opens. A device is recognised again by what it proves, within the account: a computer by its
machine key, a phone's app or a browser profile by a secret only it holds (stored as its SHA-256). It says what it is with
a check-in, over HTTP so the server sees its address:

- `POST <site>/device-check-in` `{ sessionToken, deviceSecret, kind: "phone" | "browser", osName, expoPushToken?, running? }`,
  where `running` is `{ release, app?: { runtime, channel?, update?: { id, publishedAt }, updateCheck? } }`: the
  @jive-sh/app release the device runs and, in the app, the APK's runtime version and EAS Update channel, the update it
  launched (absent for the APK's own code) and what its last finished update check ended in (`upToDate` only when the
  update server had nothing newer). The row keeps the latest one sent, each name cut to 80 characters.
  `linkedDevices:phoneCheckIns` counts every phone that checked in by the version it runs, reading them a page at a
  time so the numbers are whole however many there are, and the Phone check-ins workflow
  (`.github/workflows/phone-check-ins.yml`, run by hand) prints that from production, so whether a release reached
  the phones is read there;
- `POST <site>/computer-check-in` `{ sessionToken, machine: { publicKey, osName, keyStorage }, signedAt, signature }`, where
  the machine key signs
  `jive-device-check-in\n<publicKey>\n<signedAt>\n<SHA-256 of sessionToken, hex>\n<keyStorage>\n<osName>`.

A successful check-in renews the live session. A session whose device nothing
identifies yet becomes the reported one; a session of an identified device is refused any other identity, so a copied
token can't move to another row or rename one. What a device was never told of is absent, never made up: a sign-in from
before 0.26.0, or from a client that doesn't check in, is a row with its dates and no name, and leaves the list when its
session ends. A machine's claimed request needs no check-in: its key names the row.

`linkedDevices:list` gives each device's name, kind, trust, last use, place, session admin status, the start of its current session, and (when a live session on the device has reported it) its OS passkey provider readiness (`passkeyProviderEnabled`, `passkeyProviderUpdatedAt`). A device is **active now** when it is signed in and was used within 15 minutes (a check-in, or any call that moves its session's end).

**OS passkey provider readiness lives on `sessions`.** Each signed-in native Jive app session reports whether Jive is enabled as an OS passkey provider on its device via `sessions:reportPasskeyProvider` (patching only its own session row with `passkeyProviderEnabled` and `passkeyProviderUpdatedAt` and extending session expiry). Web sessions on `jive.sh` (desktop or mobile) read readiness reactively through `sessions:passkeyProviders` or `linkedDevices:list` to detect whether the account has at least one ready device for same-device or WebAuthn QR cross-device passkey setup without localhost probes or Universal Link hacks. Keeping readiness on live session rows also ensures a signed-out or expired native session immediately stops reporting as ready.

`linkedDevices:history` gives its newest entries, at most 50 of each outcome: each passkey sign-in, phone link and program's request, with when,
where, the program chain, whether it was approved, refused or expired, and by which device. History is kept 90 days
(`convex/crons.ts` deletes older entries daily), and limited per outcome (100 sign-ins and 100 approvals, 50 each of the rest),
so requests nobody answered never push out a sign-in or a decision; it starts with 0.26.0. A request from a machine the
account never let in is in no device's history until it is approved. The place is found from the address the request
reported (`x-forwarded-for`): what was reported, not proof of where a device is. `:rename`,
`:trust` and `:untrust` change one device and refuse another account's. `machines:*` are the same for computers only,
for apps that came before. The deploy's `linkedDevices:backfill` gives every session, machine and phone from before a row.

A device may sign itself out. Another device on the same account may sign it out or forget it only when the
calling session belongs to a session admin. Sign-out clears that device's role and push registration. Forgetting
also deletes its device row, sessions, login history and device-bound requests. A device cannot forget itself.

**Ending access is never done in part.** Signing out a device ends every live session it has, and removing a passkey every
one it opened, in one transaction. A Convex transaction makes at most 4,096 reads, and each session it ends takes one, so
one call ends about 4,000 sessions (about 1,000 when each is on a device of its own). A call that would have to end more is
refused and ends none. The same transaction tells every organization the account is in that each session ended, or the
call is refused and ends none ([Who is told of a session](#who-is-told-of-a-session)). `linkedDevices:list` likewise shows every device that is signed in, recognisable or a session admin,
or is refused, beyond about 4,000 devices (2,000 if none ever checked in) or 8,000 live sessions. `sessions:passkeyProviders`
reads every live session of the account and is refused beyond 8,000 of them; `organizationMemberships:list` shows every user
of the organization and is refused beyond about 4,000, since it reads each one's account. Code that is wrong when a row is
missing reads with `everyDocument` (`convex/model/documents.ts`), which refuses a range it can't answer whole.

Turning on session admin takes a fresh passkey assertion on the calling device. A phone may register its push
token in that ceremony. The migrated role goes to the devices that already received remote approval. A session
admin or the device itself can turn off its role. Admins approve incoming requests with a request-bound passkey
assertion. The person's own sign-in link has a separate proof that permits direct approval with a passkey on any
device. Notifications carry the request ID only.

`keychain:list` returns `{ passkeys }`, ordered by when each passkey was added, oldest first. Each entry includes
its ID, when it was added, whether it opened or approved this session, and its name and last use when available.
Use `keychain:renamePasskey` to name one.

**Organizations.** An organization is a Convex server: the Convex app its organization package
(`jive-abstract-organization`) deploys. `organizations:create({ sessionToken, name, convexServer, repository, pendingConnectionId? })` creates one for a
signed-in person, who chooses how its server is hosted (`convex/model/convexServers.ts`):

- `{ hosting: "managed" }`: Jive creates the server in its own Convex team (Alex, 2026-11-29: "for now the managed orgs
  can just be extra convex servers in the same team"), with the team access token this deployment holds
  (`CONVEX_TEAM_ACCESS_TOKEN`): a project whose slug is the organization's name (one already in the team is refused,
  never adopted, so nobody can take over another project by naming an organization after it), and its production deployment (region `aws-us-east-1`).
- `{ hosting: "selfHosted", url, adminKey }`: a Convex backend the person runs, at `url`, with its admin key.

The organization records `convexServer`: `{ hosting: "managed", url, team }` (`team` is the id of the Convex team it was
created in, read with Convex's `GET /token_details`) or `{ hosting: "selfHosted", url }`; `create` and `list` show
`{ hosting, url }`. A self-hosted server's admin key is sealed in
`accountKeys` (`convexServer.ts`), never on the record; a managed server has no stored key. The record also names the one
code repository that deploys to it (`convex/model/deployTarget.ts`). A name already taken, a name that isn't
3 to 64 lowercase letters, digits and inner hyphens, or a self-hosted address that isn't an http or https URL is
refused before anything is created in Convex.

Every `organizations:create` call requires a valid, non-conflicting `repository: { owner, name, immutableId, ownerImmutableId }`
(`validateDeployingRepository` and `deployingRepositoryConflict`), so an unbound organization can never be created.
The server atomically creates the organization's `codeRepositories` row, binds `convexServer.codeRepositoryId` and
`githubOwner`, and marks `awaitingFirstDeploy: true` until the bound deploying repository completes its first CI deploy
(`organizationHandoff:markDeployed`). For repairing legacy unbound organizations, an owner can call
`organizations:bindRepository({ sessionToken, organization, repository })` once (refusing non-owners, registered
organizations, already-bound servers, conflicting rows/owners, and invalid GitHub identities). The legacy unbound `organizationBootstraps` and `organizations:chooseRequiredResource` (`"Infrastructure repository"`)
paths were removed in `0.74.0`; `organizations:requiredResources` stays as a read-only compatibility shim returning `[]`
for authenticated members on pre-`0.84.0` clients.

**Pending `git-host` connector setup and single-use OIDC handoff (`convex/pendingGitHostConnections.ts`, `convex/organizationHandoff.ts`).**
Before an organization exists (`+ New` and `jive org create`), a signed-in person sets up a `git-host` connector using
the same connector sign-in protocol as organization connectors:
- `pendingGitHostConnections:options({ sessionToken })` lists available `git-host` connectors and their
  `resourcePermissions` (starting with GitHub `jive-connector-github`, extensible via `convex/model/gitHostConnectors.ts`).
- `pendingGitHostConnections:startSignIn({ sessionToken, system, inputs? })` and
  `pendingGitHostConnections:pollSignIn({ sessionToken, system, requestId })` run the connector sign-in flow (GitHub
  OAuth device flow requesting `repo` and `read:org`), sealing device codes and credentials at rest under
  `@jive-sh/server`'s `deploymentKey()` (`CONNECTION_KEY`) scoped strictly to `accountId` with a 30-minute TTL
  (`expiresAt`), scheduled per-row deletion, and hourly expiry cleanup (`crons.ts`).
- `pendingGitHostConnections:list({ sessionToken })` and `:cancel({ sessionToken, pendingConnectionId })` list or delete
  the caller's own unattached pending connections (never returning credentials).
- `pendingGitHostConnections:listRepositories({ sessionToken, pendingConnectionId, owner? })` lists writable and
  read-only repositories across both personal GitHub accounts (`/user/repos?affiliation=owner`, never hitting
  `/orgs/<personal>/repos`) and GitHub organizations (`/user/orgs` + `/orgs/<org>/repos`).
- Passing `pendingConnectionId` to `organizations:create` verifies caller ownership, unexpired TTL, push access,
  immutable repository identity, and absence of a conflicting `package.json` before allocating any Convex project;
  atomically creates the organization with the pending connection attached for single-use handoff; and commits the
  starter `jive-abstract-organization` package (preinstalling Convex and the chosen `git-host` connector in `package.json`
  and declarative `src/index.ts`, plus `.github/workflows/pipeline.yml`, with `dist/convex/` generated at build time) to the
  repository's default branch (initializing empty repositories cleanly).
- `organizationHandoff:claimPendingConnection({ sessionToken, organization })` accepts **only** a live GitHub Actions
  OIDC pipeline session (`pipelineSessions:signIn`) from the organization's bound deploying repository running Jive's
  shared pipeline on `main`, returns the handoff connection payload (`organization`, `system`, `mount`, `packageName`,
  opened `credential`, `expiresAt`, `refreshable`, `account`, `reach`, `resources`) for the first deploy to import via
  `connectors:sealForImport` / `connection:importSealed`, and **immediately deletes** the pending connection row
  (refusing wrong org, sibling repos, non-deploy jobs, person sessions, expired, or already-claimed rows).
- When the organization has no deployment-key connection, its bound deploy job calls
  `organizationHandoff:claimConvexSelfConnection({ sessionToken, organizationName })` under the same session rules.
  For a managed server, Jive requests a key without an expiry for the organization's recorded production deployment.
  For a self-hosted server, Jive returns the saved admin key. The job passes the credential to
  `backendHostConvex` on the organization's own server. The connector stores it for that organization's server alone.
- `organizationHandoff:markDeployed({ sessionToken, organization })` accepts the same bound deploying repository OIDC
  pipeline session and idempotently marks `awaitingFirstDeploy: false` and `firstDeployedAt`.

`organizations:list` returns only the organizations the account is a member of, with every one of their registered
repositories (it is refused for an organization with more than 8,000, rather than list part of them), `convexServer` (`{ hosting, url }`) when present, `awaitingFirstDeploy`, and `deployingRepository` (`{ owner, name }`)
when bound. `organizations:convexServerUrl({ name, sessionToken })` reads a member's
recorded server address, or null. Without a live session or membership it returns null, just as for a missing name.
CI jobs call `organizationBuildPlan:authenticatedUrl({ name })` with an Actions ID token passed through
`ConvexHttpClient.setAuth`, audience `https://api.jive.sh`, never as a function argument. Convex verifies the JWT;
the query allows narrow shared-pipeline CI jobs (`jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main`,
`pipeline.yml`, GitHub-hosted runner) on a branch (`push` or `workflow_dispatch`) or pull request merge ref
(`pull_request`), resolves both immutable repository and owner IDs, and returns only that repository's organization's
recorded URL. It creates no session, key or resource. Builds and pull request jobs need no deploy environment; the
existing pipeline sign-in, deploy-key provisioning and credential paths still require a `main` deploy job with an
environment (`push` or `workflow_dispatch`).

`organizationBuildPlan:authenticatedConnections({ name })` keeps the strict deploy-job check (`refs/heads/main`,
`push` or `workflow_dispatch`, deploy environment) and requires an explicitly registered repository row. It returns
the recorded URL and the attached connections' mount-qualified IDs, systems and declared resource types. It returns
null if the caller is refused or the organization has no recorded deployment. This read leaves connection grants and
workflow bindings in place.

**What each managed organization costs.** Convex bills Jive's team as one bill, so `organizations:usage({ sessionToken })`
returns, to the account that owns the organizations, each managed organization's usage this calendar month (UTC), read
from its deployment with Jive's team access token, only when that deployment is recorded in Jive's own team (`GET <deployment URL>/api/v1/get_current_usage`, a beta Convex endpoint,
`convex/model/convexDeploymentUsage.ts`): `{ name, usage }`, where `usage` is `{ status: "measured", seedStatus, metrics }`,
each metric `{ metric, unit, currentMonth }` (a `dollars` unit is money), or `{ status: "unavailable", reason }` when
the deployment does not answer. Below `seedStatus` `complete`, Convex has not loaded all earlier usage, so figures may
be too low. A self-hosted organization is not listed.

**What an organization's tabs read**, for its members only (`model/memberOrganization.ts`), each called with
`{ sessionToken, name }`; a nonmember is refused in the same words as for a missing organization.
- `organizations:connectors` answers three, `github`, `npm` and `convex`, each `{ kind, state, resources }`
  (`convex/model/organizationConnectors.ts`): the registered repositories, the packages Jive made ready on npm, and the
  server's `{ hosting, url }`. GitHub is `notConnected` until its connector is installed here. No credential is in it.
- `organizations:billing` answers the hosting and, to an owner, a managed server's usage this month by label, with its
  projected cost (`convex/model/organizationBilling.ts`): use so far carried to the month's end at the prices in
  `convex/model/convexPrices.ts`, which names their source and the day they were read. Included amounts are the team's,
  so organizations that together exceed one cost more than their projections add up to. Convex's documented usage API
  reports no storage figure, so this live read lists database, file and search storage without one.
- `organizations:billingSnapshot` is a query for subscriptions answering the same billing shape, with `null` while the
  first read of the current deployment is outstanding. Jive samples managed billing every hour, at minute 2, at the UTC
  month boundary, and once when a managed organization is created (`convex/organizationSnapshots.ts`), so a figure is
  up to an hour old; the page shows when it was measured. The figures are for display only: Convex enforces the limits. Central server workflow-count polling was removed; each
  organization's installed workflows are read directly from that organization's own Convex server.
- **Storage figures** (`convex/organizationStorage.ts`, `convex/model/convexStorageUsage.ts`). `billing:organization`
  and `organizations:billingSnapshot` fill the database, file and search storage lines with what Convex last measured
  of the organization's project: `value` and `projectedValue` in GB (1024³ bytes, as Convex's dashboard shows them),
  their cost past the plan's included amount, which joins `projectedCost` when that total is known, and `measuredOn`,
  the UTC day Convex measured it on, as that day's first instant. A line with no figure, or one measured more than three
  days ago, keeps no `value` and is unknown. The figures come from the undocumented usage endpoint Convex's dashboard
  uses (`GET https://api.convex.dev/api/dashboard/teams/<team>/usage/query`), asked with Jive's team access token. Each
  managed organization is its own project, so a project's figures are the organization's, any dev deployment in it
  included. Only complete UTC days are read (the last seven up to yesterday). Convex sends no row for a kind a project
  holds none of, so an empty file or search answer is 0 on the database's latest day, and unknown when the database
  answer is empty too. Each query's answer is decoded exactly,
  and any other shape, a row of another project or day, or no answer within 10 seconds gives no figure. The hourly
  `organizationSnapshots:refresh` starts `organizationStorage:refresh` for the organizations it read.
  That read rewrites an organization's `organizationStorage` row only when a figure changed, and records in the one
  `convexDashboardUsageAccess` row how the endpoint answered: `accepted`, `refused` with Convex's HTTP status (the first
  refusal ends the hour's read), or `failed` with Jive's reason. Neither row holds the token or Convex's reply.
- **Organization usage-limit tiers and Convex Deployment Usage Limits sync** (`convex/model/billingTiers.ts`,
  `convex/model/convexUsageLimits.ts`, `convex/billing.ts`): `@jive-sh/server` is the single source of truth for
  monthly per-deployment Convex usage-limit tiers (exported through `@jive-sh/server-client` as `BILLING_TIERS`),
  enforcing 80% warning and 100% disable thresholds directly on each managed deployment via Convex's Deployment API
  (`GET /api/v1/list_usage_limits`, `POST /api/v1/create_usage_limit`, `POST /api/v1/update_usage_limit/{id}`,
  `POST /api/v1/delete_usage_limit/{id}`):

  | Tier | Database I/O | Function calls | Data egress | Query & mutation compute |
  | --- | --- | --- | --- | --- |
  | Free (default) | 5 GB (warn 4 GB) | 2,000,000 (warn 1,600,000) | 5 GB (warn 4 GB) | 25 GB-hours (warn 20 GB-hours) |
  | Pro (`jive-sh` default) | 15 GB (warn 12 GB) | 8,000,000 (warn 6,400,000) | 15 GB (warn 12 GB) | 80 GB-hours (warn 64 GB-hours) |
  | Scale | 50 GB (warn 40 GB) | 25,000,000 (warn 20,000,000) | 50 GB (warn 40 GB) | 250 GB-hours (warn 200 GB-hours) |

  Managed organizations receive their tier limits immediately on creation (`organizationCreations:managed`), when an
  administrator changes the tier (`billing:setOrganizationTier`), idempotently on deploy (`afterDeploy:run` ->
  `billing:syncAllOrganizationLimits`), and every hour at minute 5 UTC (`convex/crons.ts`, the same action). The hourly
  run applies a limit Convex refused (`UsageLimitBelowCurrentUsage` while the month's usage is already above it; Convex
  resets its count on the 1st at 00:00 UTC, so the month's first run is 00:05), one it couldn't be reached for, and one
  deleted in Convex while the stored status says synced, without a deploy. A run where every limit is already set makes
  one `list_usage_limits` call per organization and writes nothing, so the synced status keeps the time the limits were
  first applied; an organization whose sync throws counts as failed and the rest are still synced.
  `billing:organization({ sessionToken, name })` returns the organization's hosting, active tier, every tier's limits,
  Convex sync status (a refused limit shows as failed with Convex's reason and the time of the latest hourly attempt),
  and (for owners) current-month usage against active limits.

`organizations:connectorGroups({ sessionToken, name })` returns the organization’s connector categories,
the installed systems in each, and the accounts and recorded resources under each connection. Only members
read it. `canConnect` reports whether the member is an owner. Each installed connector reports its connect
hosts and resource types, and each connector returns its account listing with opaque connection IDs.
A singleton connection can reuse its row ID when its account is replaced. An empty array makes the system
available for the picker without creating a connection. Groups are the provider types reported by the mounted connectors. A legacy npm registration without a recorded account name returns null
for the name.
Each connector's `connect` declaration describes the inputs and server sign-in steps, if available. An organization's
owner calls `connections:start` with `{ sessionToken, organizationName, system, inputs }`, then `connections:poll`
with `{ sessionToken, organizationName, system, requestId }`. Both return renderable waiting, completed, or refusal
data. An OAuth provider calls `/connectors/oauth/callback`; the callback consumes single-use state before allowing
the mounted connector to exchange the code.

**One deployment per managed organization.** A managed organization's deployment is created as its project's default
production deployment. With no default, opening the project's Production page in Convex's dashboard creates another.

**Where a request came from.** The server alone looks the address up at ipinfo.is (`convex/model/ipLocation.ts`), whose
privacy policy on https://ipinfo.is/ says "Lookup queries are not stored or logged". It sends only the address, skips
private, loopback and carrier-grade NAT addresses, waits at most 2 seconds, and keeps only the city, region, country
code and coordinates rounded to a tenth of a degree (about 11 km); the ISP and postal code it is also given are dropped.
A failed or slow lookup leaves the location out. `IP_LOCATION_URL` points tests at a fake. `open` without a machine stays for the Jive app and for jive 0.12 and older.

**A request from jive 0.12 or older names no machine and no address**: it comes through `signInRequests:open`, a
plain action, which Convex gives no client address. When the session that program named was opened (`previousSignInAt`)
is the one clue the server has to which machine it is; `describe` returns it as `unidentifiedMachine`. The Jive app's own
requests name no session and get no such warning.

**Phone approval.** Alex (2026-11-01): "once an account is registered someone can enable phone approval such that
authn requests from cli will come to a signed in phone and if i approve on my phone then the session token will be
granted to the requestor". The Jive app on a phone, signed in with the account's passkey, calls
`approvalDevices:enable` with its Expo push token; one registered to another account is refused until that account turns it
off. A program names the account by passing its last session token,
expired or not, as `signInRequests:open({ previousSessionToken })`; a revoked or unknown token names nobody. `open`
then pushes the request to that account's phones through Expo's push service (`approvalDevices:pushSignInRequest`,
scheduled from the same transaction) and returns the number of phones in `approvalDevices`. The “Approve Sign-In?”
notification shows the Jive version, device, city and an “asked by” line, for example `launchd › zsh › jive`.
The line separates callers with ` / `. Older daemons show “unknown” because their labels may contain arguments. Tapping the
notification opens the request in the app, whose passkey ceremony approves it through `auth:signIn`, exactly as the
web page does, and the program's `claim` gets its session. The website keeps working for the same request. A handle
(`jive login --account <handle>`) was rejected as the way to name the account: anyone knowing it could send that
person approval prompts, and one mistaken tap would hand them a session. A phone Expo reports `DeviceNotRegistered`
for is forgotten. `test/phone-approval.test.ts` runs the whole flow against a fake Expo push service and a fake
`assetlinks.json`, with software passkeys for the desktop and the app.

## A pull request's own server

Each pull request gets a Convex deployment of its own, with an empty database (`Preview` in `package.json`, deployed by
[jive-abstract-backend-convex](https://github.com/jive-sh/jive-abstract-backend-convex#previews-beside-a-production-deploy-key)).
Its website is every preview of the app: `WEBSITE_DOMAIN` is `jive-sh--*.expo.app`. A person or CI creates an account on a
preview and signs in there with a passkey. What it can use is
[limited, and Convex deletes it 3 days after its last deploy](https://github.com/jive-sh/jive-abstract-backend-convex#what-a-preview-can-use).

**What the `*` takes in** (`convex/model/websiteDomain.ts`): one run of letters, digits and inner hyphens, in lowercase, that
ends the hostname's first label. A dot, port, other scheme, trailing dot or anything around it doesn't match. The `*` must follow `--`.
Expo serves a project's deployments at `<project>--<deployment>.expo.app`, and its CLI, which says it follows the backend's
rule, takes no project name with
[two hyphens in a row](https://github.com/expo/eas-cli/blob/main/packages/eas-cli/src/worker/deployment.ts). So only whoever can
deploy the Expo project `jive-sh` gets a hostname that matches. A `*` anywhere else stops every sign-in with an error.

**Each preview has passkeys of its own.** `expo.app` is on the [Public Suffix List](https://publicsuffix.org/list/), so no
passkey can be for all previews. A prompt names no relying party, and the browser takes the page's hostname. The server reads the
origin the passkey signed, matches it against the `*`, and only then checks the signature, that origin and the passkey's hash of that
one hostname. It keeps the hostname with the passkey (`passkeys.relyingPartyId`), and another preview refuses it. A new commit has a
new hostname, so it takes a new account.

Every place that reads `WEBSITE_DOMAIN`, all through `currentWebsite` (`convex/model/ceremony.ts`):

| Place | One address, as in production | With a `*` |
| --- | --- | --- |
| Prompts for a new passkey or an answer (`auth.ts`, `keychain.ts`) | Name the address | Name none |
| Sign-up, sign-in, adding a passkey (`auth.ts`); each change to an account, a phone link, session admin and approving from a phone (`keychain:authorize`) | The response must be from the address or an Android app its asset links allow | The response must be from a preview, by a passkey kept for that preview. Everything else is checked as in production: the challenge, its session, purpose and age, and the person |
| An Android app's response (`model/androidApps.ts`) | Checked against the address's asset links | Refused, asking no website |
| A program's sign-in request (`signInRequests:open`, `POST /sign-in-requests`) | Links to the address's `/login` | Refused: there is no one page to link to |
| Who may read `/device-check-in` from a browser (`http.ts`) | The address, whoever asks | The asking page when it is a preview, else nobody |

Without a `*` nothing differs from before previews. `test/preview-website.test.ts` holds each row, and that production refuses a preview.

**Its variables.** `CONNECTION_KEY` is made for each deployment. `GITHUB_ACTIONS_JWKS` is the address of GitHub's public keys, which
Convex needs before it takes `auth.config.ts`. A job that signs in with them gets nothing, since no repository is registered
there. `DISABLE_CONVEX_PACKAGE_INDEXER` stops the jobs that read npm all day, whose database use every preview would take from the
allowance it shares with production, so a preview lists no packages. No other variable is set, since each would hold a secret of
production’s or point at it, so these are off:

- programs signing in (`jive login`, `jive-daemon`), and with them approving from a phone;
- the Android app;
- managed organizations, their usage and usage limits (`CONVEX_TEAM_ACCESS_TOKEN`);
- organizations' DNS records (`CLOUDFLARE_API_TOKEN`) and the edge's lookups (`EDGE_INTERNAL_TOKEN`);
- workers' reports (`WORKER_REPORT_URL`), and connecting Jira (`JIRA_OAUTH_*`);
- jive-sh's npm connection (`NPM_TOKEN`).

## Community Feedback

Signed-in accounts can read and write in Platform, Workflows, Connectors, and Abstractions. Use
`feedback:listPosts` with a section and Convex pagination options. Posts are ordered by score, then newest.
`feedback:listComments` reads a post’s flat discussion oldest first. Each result includes the viewer’s vote
and whether they can edit or remove the item. An account that was deleted is shown with no author, and its
discussion and votes stay visible.

`feedback:createPost` and `feedback:editPost` take a title of up to 160 characters and a body of up to 8,000.
`feedback:createComment` and `feedback:editComment` take a body of up to 4,000. Text is returned as typed.
Workflows, Connectors, and Abstractions posts may include one verified public npm package name.
Omit the package when editing to keep it, or send null to clear it. Each account can create five posts
and 30 comments in a rolling hour.

`feedback:createPost` and `feedback:createComment` take an optional `attemptId` of up to 64 characters, such as a UUID, that
the client makes up for each new post or comment. A call sent again with the same id, also at the same moment, posts nothing
and answers the id of the one the first call made, whatever text it carries, so changed text needs a new id. A repeat goes
through the same checks as a first call, but counts toward no limit. An id belongs to the account that sent it: from another
account it names a different attempt. The server remembers it for an hour, and an hourly job then deletes it. A call without
an `attemptId` posts each time.

`feedback:votePost` and `feedback:voteComment` accept 1, -1, or 0 to clear. The server updates the account’s
vote and the total in one transaction. Authors can edit their own text. Authors and current jive-sh owners
can remove items using `feedback:deletePost` and `feedback:deleteComment`.

## The organization's npm connection

An organization's owner adds npm from the Connectors tab and approves the session in npm's browser flow. The npm
component seals the issued session. The organization's packages keep their repository bindings when the same account
reconnects. Organizations with an existing legacy credential continue to use the sealed credential in `accountKeys`.
Organization signing passkeys live on each organization's own Convex server (`jive-abstract-organization`), not on
`@jive-sh/server`.

`npmSessions` checks the Jive session and repository ownership (Who may act for an organization, below), then reads or
marks legacy npm connection status in `accountKeys`. No person's session reads or replaces the token:
`npmSessions:token` and `npmSessions:save`, which let any Jive account read or replace any organization's token, were
removed in 0.18.0, with no caller in the monorepo. `connectorCredentials:issue` hands the sealed token from
`accountKeys.npmConnection.token` to a deploy job that may hold it (below).

## How a pipeline calls it

Alex (2026-11-01): "We have a deploy hook in CI. That should do a `jive login --cicd` then `jive provision` for a given
resource". The deploy job of Jive's reusable pipeline has `id-token: write`. It asks GitHub for an ID token with
audience `https://api.jive.sh`, signs the job in with it, then calls `provision` with the session token, both over
Convex's HTTP API. The contract, which the `jive` CLI codes against, is `@jive-sh/jive`'s
`docs/jive_server_provision_api.md`.

```http
POST <deployment URL>/api/action
Authorization: Bearer <GitHub Actions ID token>

{ "path": "pipelineSessions:signIn", "args": {}, "format": "json" }
```

```http
POST <deployment URL>/api/action

{ "path": "provision", "args": { "sessionToken": "jive_…", "kind": "connector-package-registry", "instance": { "packageName": "@scope/name" } }, "format": "json" }
```

**Signing in.** Convex verifies the ID token itself (`convex/auth.config.ts`: a `customJwt` provider with GitHub's
issuer, RS256, and `applicationID` `https://api.jive.sh`); the key set comes from `GITHUB_ACTIONS_JWKS`, GitHub's
`/.well-known/jwks` in production. `signIn` answers `{ status: "signedIn", sessionToken, expiresAt }` or
`{ status: "refused", reason }`. It checks the job (`convex/model/pipelineCaller.ts`). The token must come from:
- `.github/workflows/pipeline.yml`;
- a push or a manual run;
- a GitHub-hosted runner;
- a job that names a GitHub Actions environment;
- a code repository registered with Jive, found by GitHub's immutable `repository_id` and `repository_owner_id` (its
  recorded owner and name become the ones the token gives), or one
  whose owner (`repository_owner_id`) is the GitHub account an organization is bound to (`organizations.githubOwner`),
  which joins that organization on its first sign-in (`convex/model/pipelineSessions.ts`). So a new repository of the
  GitHub organization jive-sh needs no registering.

The session keeps the repository, the environment, the workflow file and the job's claims (`job`: `ref`,
`refProtected`, `eventName`, `jobWorkflowRef`), and each capability decides from them: `provision` needs a protected
branch or tag for an npm package, and for a `convex-deployment` the shared pipeline's deploy job on `main`, which a
connector's credential needs too (below). Until 0.18.0 sign-in itself refused an unprotected ref; most jive-sh repositories leave `main` unprotected.

**`provision`** is the default export of `convex/provision.ts`. So its path is `provision`, and from the typed client
it is `api.provision.default`. It takes `{ sessionToken, kind, instance }`, and from a person also
`pipeline: { repository: { owner, name }, environment? }`, the pipeline they provision for (What `provision` does, 1).
It answers:

| Answer | Meaning |
| --- | --- |
| `{ status: "ready", instanceId, instance, outputs? }` | The instance exists: publish now, by trusted publishing, or deploy to it. `outputs` is what the caller needs to use it, when the kind has any (a `convex-deployment`'s `hosting`, `url` and `deployKey` or `adminKey`), possibly secret; `jive provision` prints it on stdout. |
| `{ status: "inProgress", retryAfterSeconds }` | Another deploy job is provisioning it; ask again after `retryAfterSeconds`. |
| `{ status: "personNeeded", reason, url }` | npm wants a person's second factor on its page `url`. The connector's `resultUrl` stays inside the server. |
| `{ status: "refused", reason }` | Don't publish; `reason` says what to change. |

Any other failure is a function error, and the deploy fails without publishing.

`packages:provision({ sessionToken, registry: "npm", packageName })` is what jive-abstract-library 0.8.0's deploy
calls. It is `provision` for kind `connector-package-registry`, in its older shape: `ready`, `inProgress`, or
`refused`, with `personNeeded` turned into `refused` naming the page. It goes away once callers move to the CLI.

## What `provision` does

1. **Who asks** (`convex/provision.ts`), read from the session token alone. Alex (2026-11-29): "I've told you 1k+ times
   that jive provision APIs take a session token or a pipeline OIDC token".
   - **A deploy job**, with the pipeline session its OIDC token was exchanged for. It must run on a protected branch or
     tag, except for `convex-deployment`, whose job must be the shared pipeline's deploy job on `main` after a push or a
     manual run. Its claims say which repository and environment it is, and it names none.
   - **A person**, with their session (`model/provisionCaller.ts`). They name the pipeline that will use what is
     provisioned: its repository, and its GitHub Actions environment when the kind needs one. The repository must be
     registered to an organization whose record names their account as its owner (below). A repository registered to
     none, and one of another account's organization, are refused with the same words. A person's session carries no
     claims: passing a job's is an argument error.

   A token that opens no live session of either kind is refused.
2. **Which implementation:** the caller names the kind, never the implementation (Alex, 2026-11-01: "it should
   probably only be provisioning the abstract. so `jive provision connector-package-registry` and then it talks to
   the jive org which should have one impl configured"). The session's organization configures one implementation
   per kind (`resourceImplementations`). `convex/model/resourceKinds.ts` lists the kinds and their implementation names: `connector-package-registry`, with `jive-connector-package-registry-npm`, and
   `convex-deployment`, with `jive-connector-backend-host-convex` (below). These are
   refused, each with the organization and the kind named:
   - an unknown kind;
   - an organization with no implementation configured for the kind;
   - a configured implementation this server didn't install.
3. **The implementation's standard call** (`convex/model/packageRegistryNpm.ts` for npm): it checks the instance is
   `{ packageName }`, selects the organization's active npm connection and calls `packageRegistryNpm` (mounted with
   `jive-connector-npm` under the existing component name, while keeping the persisted `resourceImplementations`
   identifier `jive-connector-package-registry-npm`).
   The connector:
   - binds the package to the code repository that first provisioned it;
   - claims it, so two deploy jobs don't act at once;
   - creates the `0.0.0` placeholder if it's missing;
   - keeps or replaces the trusted publisher for the repository, `pipeline.yml` and the environment;
   - records the package in its own tables.

   Its README has the details.

For a person, the trusted publisher is the named pipeline's: npm admits the pipeline, never the person, so a person
provisions what that pipeline will use. The environment is required, and never empty, since npm reads a publisher with no
environment as one that admits every job. Neither asker is handed the npm token.

npm asks for the account's second factor before publishing the placeholder or changing trusted publishers. The
connector never answers it: it hands back npm's own page, where a person answers, so `provision` answers
`personNeeded`. A provisioning that needs no write (the package exists and its publisher for the job has published)
answers `ready`.

### The `convex-deployment` kind

`jive provision convex-deployment <organization>` hands an organization package's deploy job its organization's Convex
server and the key that deploys to it. The instance is `{ name }`, the name of the organization the calling repository
belongs to; any other name is refused, so a repository deploys only its own organization's server.
`convex/model/convexDeploymentOrganization.ts`, the implementation `jive-connector-backend-host-convex`, reads
the organization's `convexServer` and answers `ready` with `outputs` `{ hosting: "managed", url, deployKey }`, a key
minted for that call, expiring after an hour and never stored, or, to a deploy job only,
`{ hosting: "selfHosted", url, adminKey }`: that key doesn't expire and the owner supplied it, so a person is refused it. A deploy
job gets it only from Jive's shared pipeline on the default branch; a person, only as the organization's owner, decided
again before the binding and inside it. Everything after that is the same for both: the repository is the one the server
is bound to, which is the one the organization's registration names, or else the first provisioned for. All of that is
decided before anything is bound or minted, and a key is never minted for this server's own project, whatever a row
says. A key minted for a person is named `jive-<owner>-<repository>-person-<time>` at Convex, and for a deploy job
`jive-<owner>-<repository>-<time>`. An organization with no server
is refused, naming it. `organizations:create` configures this implementation for every organization it creates.

Since 0.31.0 the deploy job's branch needs no protection on GitHub, which protects no branch of a private repository on a
free plan. So whoever can push to `main` of the repository a server is bound to deploys to that server. That rests on
that repository's write access, and on jive-sh/jive's own `main`, which the shared pipeline runs from and which every
such key trusts.

A server bound to nothing, of an organization whose registration names no repository, is bound by the first of that
organization's repositories to ask. To choose it, name the repository when the organization is made, in its registration,
or have its owner run `jive provision convex-deployment` for that repository with their own session before any pipeline
does.

The Management API calls are in `convex/model/convexManagementApi.ts`, the same requests jive-abstract-backend-convex's
deploy makes. `CONVEX_MANAGEMENT_API_URL`, unset in production, points them at a fake in tests.

Until 0.19.0 this kind created a deployment per name, bound to the repository that first asked. That is replaced: each
organization has one server, created with the organization.

## Who may act for an organization

`organizationMemberships` is the authorization source: a live account session sees only organizations with its explicit
membership, including their repositories and recorded server address. A new account has no memberships and sees an empty
list. Missing, foreign and unauthenticated server-address reads all return null. Owner operations (usage, provisioning,
npm and signing) additionally require an owner membership.

**An organization's users** are the accounts with a membership in it. `organizationMemberships:list` answers the caller's role
and every user's current username and role to any member. `organizationMemberships:add` (by the exact username an account is
shown as now, so a name it only had before finds nobody), `:setRole` and `:remove` are an owner's only, decided from the
membership in the transaction that writes. An organization keeps at least one owner: the last one can't be demoted or
removed, even by themself. Someone with no membership is told the same about an organization that exists as about one that
doesn't. A removed user's next call is refused, and adding them again gives only the new role.

`organizations:initializeMemberships`, run by the deploy hook, converts each recorded legacy owner into an owner
membership once. It reads every organization, 512 to a transaction (`organizations:initializeMembershipsPage`), so none
is left out however many there are. `membershipsInitialized` prevents a later deploy from restoring revoked membership, even while
`ownerAccountId` remains on the legacy organization record. New organizations initialize their owner's membership in
the insertion transaction. `organizationMemberships:set`, internal, is a deployment admin's. Usage and person provisioning recheck authorization after external calls before returning data.
- `organizations:create` records the creating account as the owner. Any signed-in account may create a **self-hosted**
  organization, which costs Jive nothing (0.62.0). A **managed** one gets a Convex deployment in Jive's team, which Jive
  pays for, so only an account holding the `admin` platform role, or, once billing details are required, an account
  with billing details on file, may create one (`model/billing.ts`). Every other account is refused before anything is
  reserved or created, at each step that could create one. While billing details aren't required (the default), it is
  told "Managed organizations need billing details, which are coming soon. Create a self-hosted organization meanwhile."
  Once they are, it is told "Add billing details to create a managed organization.", or, after a failed payment, "Your
  last payment failed. Update your billing details to create a managed organization." The gate decides when Jive starts
  paying, at the project claim: once an account's reservation has claimed its project, that account finishes the
  creation whatever its billing status or the setting become, so no server is left in Jive's team without an
  organization. The role is a
  field on the account record, never a name: changing a username, or having any particular sign-up name, grants nothing.
  0.61.0's deploy gave production's admin the role once; only a deployment admin writes it.
- `organizations:remove` lets an owner remove a self-hosted organization that has no code repository and no connection
  (0.64.0): it deletes the organization, its memberships, its provisioning setting, its snapshots, its pending connection
  requests and its server's stored admin key, and the name is free again. A managed organization, which also has a
  deployment in Jive's team, is refused.
- **Billing details before a managed organization** (0.65.0). The card, the payment provider's customer and the
  provider's credential live with Jive's billing organization, `jive-sh`, on its own Convex server, never here. This
  server keeps three things:
  - `platformSettings.managedOrganizationsNeedBilling`, off unless a deployment admin runs
    `billing:setManagedOrganizationsNeedBilling '{"required": true}'`;
  - each account's `billing`: `{ status, changedAt }`, where `status` is `cardOnFile`, `paymentFailed` or `none` and
    `changedAt` is when the provider recorded the change, so a late report never overwrites a newer one. No card
    number, brand, provider id or credential is stored here;
  - each managed organization's `paidByAccountId`: its creator, when an account other than a platform admin created it
    with billing details on file. Absent, Jive pays.

  `billing:mine({ sessionToken })` answers whether billing details are required, whether the account may create a
  managed organization now, its status and, while billing details are required, the billing organization's server
  address. `billing:payer({ sessionToken, name })` answers a member who pays for the organization's server: `none`
  (not managed), `jive`, or the paying account's username and whether it is theirs. `billing:accessToken({ sessionToken })` gives any signed-in account a
  ten-minute token for the billing organization's server, with that server's address, refused while billing details
  aren't required (`model/billingAccessToken.ts`: audience `jive-billing:jive-sh`, type `jive-billing-access+jwt`,
  signed with the access token key, naming only the account). The public key is available at `GET /.well-known/jwks.json`.
  `POST /billing-status` takes `{"token": "…"}` from the
  billing organization's server and records the status it names once the token checks against the key that server
  publishes at `/.well-known/organization-worker-jwks.json` on its site, for audience `jive-billing-status`, type
  `jive-billing-status+jwt` and a lifetime of at most five minutes (`model/billingStatusToken.ts`): 204 when recorded
  or older than the recorded status, 403 otherwise. A token whose issuer, type or lifetime can't pass is refused before
  any key is fetched, and a different status recorded at the same moment as the recorded one is refused as stale. Whoever
  can read jive-sh's server's `WORKER_SIGNING_KEY` can set any account's status, which is why only jive-sh's own server,
  where the payment provider's credential already lives, is trusted.
- A deploy records the platform admin on each organization in `REGISTRATIONS` that has no owner
  (`organizations:recordRegisteredOwner`): `jive-sh` and `open-empires`. It writes no other organization, never replaces
  an owner, and refuses a row a person created.

**What an owner's session can do.** With it, anyone who holds the token gets a one-hour deploy key for each managed
server of the organizations that account owns, and so can deploy code to it and read its tables: today jive-sh's and
open-empires'. Reading lets an organization's deploy move connections between connector components. What they
deploy outlasts the key's hour, and no further approval is asked. The session ends a day after its last use, or at once
with `sessions:signOut`. The mint refuses this server's own deployment.

Until 0.22.3 any account could act for any organization; 0.22.3 to 0.23 named the one account in code.

## Reaching an organization's own server

For each organization, call `deriveOrgSessionToken(sessionToken, organization)` from `@jive-sh/server-client`
and pass the result as `sessionToken` to that organization’s Convex functions. Keep the global Jive session token
on the client. Each organization receives only a hash of its own credential, the session and account IDs, an
optional device ID and the expiry. The organization checks the session locally and applies its own team permissions.

During deployment, `organizationHandoff:claimSessionSyncSetup` supplies the secret for authenticated pushes.
After the first deployment, Jive sends a snapshot of live sessions. Subsequent pushes update sessions on sign-in,
renewal, sign-out and membership changes. Renewing an older session adds any missing credentials for sync.

### Who is told of a session

Each push is written to the organization's outbox in the transaction that changes the session
(`convex/model/sessionSync.ts`), and `convex/sessionSync.ts` delivers the outbox in order, retrying until the
organization's server accepts each push. An organization without session sync set up is told nothing.

- **A session that ends** (signing it out, signing out or forgetting its device, removing the passkey that opened it, or
  a device found to have been signed out since) is told to every organization the account is in: one `revoke` for each
  session or, when the account has no live session left, one `revokeAccount`, which withdraws all of its sessions there.
  When that can't be written in the same transaction, the call is refused and ends nothing. That happens for an account
  in more than 512 organizations (`MOST_ORGANIZATIONS_TOLD`), and when it would take more than 8,000 messages
  (`MOST_MESSAGES_WRITTEN`): the sessions ended times the organizations with session sync. Telling one organization takes
  up to three of the 4,096 index ranges a Convex transaction may read, and one of the 1,000 functions it may schedule, so
  512 leaves a quarter of the reads to the rest of a call that also renews the caller's session. 8,000 messages are half
  of the 16,000 documents a transaction may write. An account in 250 organizations can sign out a device with 32 sessions
  in one call, and one with 33 is refused. Signing out the account's last device takes one message an organization,
  however many sessions it had. The refusal names the numbers.
- **A session that opens or renews** (a renewal is told at most every six hours) is told to the first 512 organizations
  the account joined, which is every one for an account in no more. Such a call is never refused for it: an organization
  that isn't told of a session refuses it, which is safe, but leaves that organization out of reach with the session.
- **A user added to an organization** brings every live session they have. A user with more than 8,000 is refused, and
  isn't added.
- **A user removed from an organization** is withdrawn from it with one `revokeAccount`, and from no other.
- **An organization whose session sync starts** is sent a snapshot: every live session of every member, and no revoked or
  expired one. That happens on its first deploy, on a later deploy while it has never confirmed a push
  (`organizationHandoff:markDeployed`), and when `sessionSync:configureOrganization` runs without `deferInitialSync`.
  The organization drops every session a snapshot leaves out, so none is left out, however many members and sessions
  there are. A snapshot carries the first 250 (`MOST_SESSIONS_A_SNAPSHOT_CARRIES`), by member and then by expiry. Every
  other live session follows it as an `upsert`, queued behind it in the same outbox before it is sent. Applying it costs the
  organization's server two of the 4,096 index ranges and one write a session in a single transaction, and about 250
  bytes a session of the 2 MiB a push may hold. A push waits 1.5 seconds for its answer, so a snapshot is kept small. Queuing the rest takes one transaction for each 250 sessions or 1,000
  members (`MOST_MEMBERS_A_WALK_STEP_READS`), whichever comes first, so no organization outgrows Convex's limits. The
  number of steps and of pushes grows instead: one push for each session past the first 250. Until those arrive, the
  sessions they carry are refused there. The sessions a snapshot carries are fixed the first time its delivery reaches it,
  so a retry sends the same ones and queues nothing again. A delivery that stops part-way leaves the rest of the queuing to
  the next. Each try reads those sessions again and sends only the ones that are still live and whose user is still a
  member. A session that ends after that is told as a `revoke` queued behind the snapshot, and an `upsert` of one that
  ended goes as a `revoke`, so it ends there too. The reads are made once a snapshot: each member and live session. Each
  try at sending it reads the sessions it carries again, and the membership of each user. Until 0.80.1 a snapshot read the
  first 50 unexpired sessions of each of the first 200 members, revoked ones included. It left out every other session,
  on every try.

### How a push reaches the organization

A delivery (`sessionSync:drainOrganization`) pushes up to 25 waiting messages of one organization in order. It ends with
one transaction (`sessionSync:finishDelivery`) that starts the next delivery when a message still waits, so delivery goes
on until the outbox is empty or a push fails. A message queued while a delivery runs is delivered by the next one,
without waiting. A failed push is retried after a backoff that doubles from 2 seconds up to a minute, and the retry goes
on from there. The organization's sync state records whether a delivery is under way (`delivery`). A message queued
while one is under way starts nothing, and one queued while none is starts a delivery.

Two jobs pick up a delivery that was lost, and keep idle organizations hearing from Jive:

- **Every minute**, `sessionSync:resumeStalledDeliveries` restarts each delivery that has gone a minute without
  starting, delivering a message or being retried (`DELIVERY_IS_LOST_AFTER_MS`): one whose action failed, or whose
  retry never ran. A lost delivery is running again within two minutes. The job reads only those organizations, through
  an index. An organization that can't be reached but keeps retrying is never read: it keeps its own backoff, is pushed
  to no more often, and holds no other organization back, however many there are.
- **Every two minutes**, `sessionSync:enqueueHeartbeats` queues a heartbeat for each idle organization whose last
  confirmed push is more than two minutes old, since an organization's server refuses every session after five minutes
  without a push. It skips an organization with messages waiting, and one that has never confirmed a push.

Both jobs also read the organizations whose sync state is from before 0.81.0 and records no delivery. They treat each
one as the rest: the heartbeat job as idle, the other by delivering whatever waits. Each records the delivery, so no
deploy step is needed and no organization is read this way twice.

Each job reads up to 250 organizations of each kind a transaction (`MOST_ORGANIZATIONS_A_JOB_READS`). A run that reads
250 of either kind starts another for the rest, so it reaches every one. When nothing waits and no organization is due a
heartbeat, a run reads two index ranges and no document, as it also does when every organization that can't be reached
keeps retrying. Two deliveries to one organization can still overlap: a delivery that spends more than a minute between
messages, such as one queuing the rest of a snapshot for tens of thousands of members, can be joined by a second. The
organization ignores a `seq` it has already applied.

An organization with messages waiting and no server to send them to (no `convexServer` and no `syncUrlOverride`) has its
delivery started again every one or two minutes while that lasts. Each start stops after reading the organization and
its sync state, and never reaches the transaction that ends a delivery. For 100 such organizations, each round costs one
transaction of the job: 102 index ranges, 200 documents and 100 writes. It also costs 100 delivery starts, each reading two
documents. Holding them back longer would also hold back the snapshot their first deploy queues, so they aren't held back.

Until 0.81.0, a message queued while a delivery ran waited for one of the jobs, which read the 50 messages due longest
and the 100 organizations out of touch longest. Organizations that couldn't be reached filled both. Another
organization's sign-out could then wait until its next delivery, and idle organizations past the first 100 went without
heartbeats.

## Handing a connector's credential to a pipeline

Alex (2026-11-29): "I think we need to work towards a jive api which venda the right connector tokens to the asking
pipeline based on the pipeline step permissions from the OIDC token because it's not sustainable for me to continually
mint new npm tokens." Before 0.18.0 every repository that published to npm needed an `NPM_TOKEN` secret of its own,
pasted in by hand. Now the organization connects npm once, Jive holds the token, and a deploy job asks Jive for it.

1. The deploy job of Jive's shared pipeline (jive-sh/jive's `reusable-pipeline.yml`) runs its Setup Secrets step.
   Every secret a deploy task lists in `requiredSecrets` (from unified `jive:cicd:deploy:plan`, or legacy
   `jive.cicd.requiredSecrets`) that the repository doesn't set is asked of Jive.
2. The job signs in with its GitHub Actions ID token (`pipelineSessions:signIn`, above).
3. It calls `connectorCredentials:issue({ sessionToken, variables: ["NPM_TOKEN"] })`. The answer is
   `{ issued: { NPM_TOKEN: "…" }, refused: [{ variable, reason }] }`, and the step masks each value before writing it
   to the job's environment.
4. `convex/connectorCredentials.ts` finds the connector providing each variable (`convex/model/connectors.ts`). The
   connector checks the job's claims, then issues its credential.

**Who may hold npm's token** comes from Jive, never from the asking repository
(`authorizeSharedPipelineDeployJob` in `convex/model/connectorPermissions.ts`). The job must:
- run the shared pipeline, released from jive-sh/jive's `main`: `job_workflow_ref` is exactly
  `jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main`. A repository's own workflow is refused, and so
  is a pull request's added step or the shared pipeline at another jive-sh/jive branch;
- run on the default branch, `refs/heads/main` by Jive's convention, since the ID token names no default branch;
- run after a push or a manual run. A fork's pull request and `pull_request_target` are refused at sign-in;
- be the deploy job, the only one with an environment; sign-in refuses the build job;
- belong to a repository of an organization registered with Jive (sign-in, above).

The deploy job still runs the package's own `jive:cicd:deploy` hook. So a writer of the repository can read the token
in that job, as they could read a repository secret before. The rules keep the token from every other job and every
other repository.

**npm's route.** The connector hands over the organization's stored token itself (`convex/model/npmConnector.ts`). It
does not mint a token per job, limited to the repository's packages and a day. npm creates a token only with the
account's password and a one-time password ("Always required for this endpoint", and a token that bypasses 2FA gets
403: [createToken](https://api-docs.npmjs.com/#tag/Tokens/operation/createToken)). Answering npm's second factor
unattended is separate work. npm's trusted publishing (OIDC) was the other candidate. It is stronger, a publish-only
credential for one package that npm mints for the job, but it doesn't fit yet:
- a trusted publisher can be added only to a package that already exists;
- adding one needs a one-time password ([configureTrustedPublisher](https://api-docs.npmjs.com/#tag/Trust/operation/configureTrustedPublisher));
- npm matches the calling `pipeline.yml`, which every writer of the repository controls, never the shared pipeline
  ([troubleshooting](https://docs.npmjs.com/trusted-publishers#troubleshooting)).

So the stored token's packages and expiry are the ones it was created with: up to 90 days for a read-write granular
token ([about-access-tokens](https://docs.npmjs.com/about-access-tokens#about-granular-access-tokens)). npm also says
direct publishing with a token that bypasses 2FA "will be removed in January 2027"
([about-access-tokens](https://docs.npmjs.com/about-access-tokens#direct-publishing-is-being-deprecated)). Both point
at the same next step: once the second-factor work lands, this connector mints each job a one-day token for its
repository's packages.

**Decided** (the chaine Command Thread, 2026-11-29): handing out the organization's stored token is the default in
effect. The connector moves to minting a one-day token per job, limited to the repository's packages, once the npm
second-factor work lands. That move has a deadline: npm removes direct publishing with a token that bypasses 2FA in
January 2027, and from then on the stored token can no longer publish.

**Where jive-sh's token comes from.** jive-sh's npm account is the one this server's own pipeline already publishes
`@jive-sh/server-client` with, from its `NPM_TOKEN` secret. The deploy copies that secret into the deployment variable
`NPM_TOKEN` (`fromSecret` in `package.json`). Its after-deploy step stores it, sealed, as jive-sh's npm connection
(`npmConnectionFromDeploymentVariable` in `convex/model/registrations.ts`). Replacing that one secret on
jive-sh/server and deploying rotates that organization's existing credential. Organizations without a legacy
credential connect npm in Jive.

**Adding a connector** (Cloudflare, Expo and GitHub are next) is one module implementing `Connector`, listed in
`CONNECTORS`:
- its `variables`, the names packages already list in `requiredSecrets` (`CLOUDFLARE_API_TOKEN`);
- its `authorize`, a rule from `connectorPermissions.ts` or a new one;
- its `issue`, which reads the organization's credential.

The pipeline needs no change.

## Records

`convex/schema.ts`: `accounts`, `passkeys`, `webAuthnChallenges`, `sessions`, `pipelineSessions`,
`signInRequests`, `linkedDevices`, `deviceEvents`, `approvalDevices`, `organizations`, `connectionRequests`, `codeRepositories`, `resourceImplementations`. Other
components hold the rest:
- `accountKeys` holds legacy npm connections, the billing access token signing key, and each self-hosted Convex server's admin key.
- The npm connector holds each provisioned package and its claims.

A deploy is pushed over the connections organizations already have, so each connector's new version has to read what the
earlier ones stored. `test/stored-connections.test.ts` reads, refuses and renews rows that 0.69.7 stored through every
connector, with fakes' tokens. Convex refuses a push whose tables don't accept a stored row, and the running version stays.

Challenges, sent sign-ups, sign-in requests and pipeline sessions are deleted by a scheduled function when they expire.

A credential (for npm: the token) is stored sealed, never in the clear: AES-256-GCM under `CONNECTION_KEY`, as
`<nonce>.<ciphertext>` beside the key's version (`convex/model/sealing.ts`). `CONNECTION_KEY` is
`<version>:<base64 32 bytes>`, generated once per deployment by the backend abstract.

## Scaffolding

The deploy checks every stored provisioning implementation against the installed packages for its resource kind.
It reports the number of rows it checked. If any values fail the check, it lists them and fails the release before
the client package is published. The check reads the provisioning configuration without changing it.

When enabled in the deploy manifest, `deploys:afterDeploy` registers the organizations, code repositories and resource
implementations listed in `convex/model/registrations.ts`, idempotently, so a repository's pipeline can sign in without
anyone running the commands below. Today it lists `open-empires`, with `open-empires/open-empires-organization` and
`convex-deployment`, and `jive-sh`, bound to the GitHub organization jive-sh (id 214628231), with its npm connection
stored from the deployment variable `NPM_TOKEN` on every deploy. Each registration with `managedConvexServer` (both
today) must have its managed server recorded already. A missing server stops the deploy. The same step
turns each recorded owner into an owner membership (`organizations:initializeMemberships`),
records the owner of each registered organization that has none, and prints how many organizations have no owner
membership, which no account sees, and how many registered ones have one (`organizations:membershipCounts`, which reads
every organization a page at a time, so the numbers are whole however many there are).

The current deploy manifest runs `afterDeploy:run`, which audits the provisioning rows through
`provisioningAudit:afterDeploy`, idempotently backfills missing organization UUIDs through
`organizations:backfillMissingUuids`, schedules Cloudflare DNS reconciliation (`organizations:reconcileAllOrgDns`) when
Cloudflare credentials are configured, and syncs managed organization usage limits through
`billing:syncAllOrganizationLimits`, which `convex/crons.ts` also runs every hour.

Until `codeRepositories.provision` and a CLI call that creates a connection exist, a deployment admin registers
repositories and connections by hand.

The organization and its repository, by GitHub's ids (none of it secret):

```sh
bunx convex run seed:organizationWithRepository '{"organizationName":"…","repository":{"repositoryId":"…","repositoryOwnerId":"…","owner":"…","name":"…"}}' --deployment <deployment>
```

The implementation the organization uses for a resource kind (one per kind):

```sh
bunx convex run seed:resourceImplementation '{"organizationName":"…","kind":"connector-package-registry","implementation":"jive-connector-package-registry-npm"}' --deployment <deployment>
```

Alex's account was made by `seed:accountWithPasskey` (once, on production, 2026-11-01) from the passkey
skill-sync-service holds in its `credentials` table, copied, not moved, so skill-sync keeps it too.

## Verification

`bun run jive:cicd:audit` checks types, lint and formatting, and runs:

- `test/model.test.ts`: the pipeline sign-in checks and sealing.
- `test/connector-permissions.test.ts`: the claims that hand npm's token to a job, through sign-in's checks, the
  repository's organization and npm's rule. A push or a manual run of the shared pipeline's deploy job on `main` gets
  it, an unprotected `main` included. It is refused for a fork's pull request, `pull_request_target`, another branch, a
  tag, an organization not registered with Jive, the repository's own workflow, the shared pipeline at another branch
  or copied into another repository, the build job, a caller other than `pipeline.yml`, and a self-hosted runner.
- `test/sessions.test.ts`: only `insertAccountSession` and `insertPipelineSession` insert sessions, and each is called
  only after its check.
- `test/connect-npm.test.ts`: the hidden prompt's line handling.
- `test/auth.test.ts`: registration, sign-in, sign-out, an imported passkey, and a program's sign-in request, on the
  local backend through `ConvexHttpClient`, with a software passkey (`test/support/softwareAuthenticator.ts`) whose
  real WebAuthn responses `@simplewebauthn/server` verifies; a wrong origin, a reused challenge and an unknown
  passkey are refused.
- `test/preview-website.test.ts`, in Convex's in-memory test runtime: a pull request's server takes sign-ups and sign-ins from
  each preview of the app and from no origin that only looks like one, keeps each passkey to its preview, and opens no
  program's request; production's refuses every preview.
- `test/machine-sign-in.test.ts`: a machine's signed request through `POST /sign-in-requests`: the phone's title and
  text name the programs, ✓ or ⚠, the nickname, the key's name, the place and the address, the location lookup gets
  only the address and private addresses are never looked up, a joining program shares the request, a claim without the machine's
  signature (or with another key's) gets nothing, a forged or stale opening signature is refused, and approving with
  "Trust this machine" names and trusts it for the next request. `machines:list` shows every approved machine with its
  key name, trust, location and last sign-in; trust, rename and untrust change it; another account can neither see nor
  change it, and a dead session is refused.
- `test/linked-devices.test.ts`: one row a device, check-ins and what each is refused, active and signed out, history and
  its limits, the backfill, names and trust, remote approval, the keychain, what no answer holds, and a second account
  refused everywhere.
- `test/complete-reads.test.ts`, in Convex's in-memory test runtime: with hundreds of rows, signing out a device and
  removing a passkey end every session they should and no other, revoked sessions hide no live one, the device list
  shows every signed-in device, an organization keeps its only owner and lists every repository, the deploy migrates
  the owner of every organization past thousands, and what can't be done whole is refused.
- `test/organizations.test.ts`: an account with no memberships reads no organizations; a dead session is refused.
- `test/session-sync.test.ts` covers organization-specific credentials, session updates, revocations, snapshots and
  renewal of sessions created before synchronization was enabled.
- `test/session-sync-reach.test.ts`, in Convex's in-memory test runtime under Convex's own limits: an ended session is
  told to each of 150 organizations, and an account's last one as one `revokeAccount` each; a renewal reaches 150
  organizations, and the first 512 of an account in more without being refused; an added user brings each of 150 live
  sessions and no revoked or expired one; the largest sign-out one transaction holds is told whole, and one more session,
  or an account in more than 512 organizations, is refused and ends nothing. It also holds who may sign out what, that
  an ended session is refused here at once, that an expired or revoked session is never sent as live, that a removed
  user is withdrawn from that organization only, and that no organization is told of another's users. A snapshot brings
  a user's live session past sixty that ended, every user of an organization with 250, and the live sessions past the
  first 250 sessions and past the first 1,000 members, each once. A session that ends between the snapshot and the rest
  is never sent as live. A delivery that fails part-way sends the same snapshot again and queues its rest once. The tests
  apply what was sent as the organization's server does, and check that it ends with every live session. A message
  queued while a delivery runs is delivered right after it. A lost delivery is restarted within two minutes, while an
  organization that can't be reached has sixty messages waiting, and past the first 250 organizations, all of them out of
  reach. An organization that can't be reached keeps its backoff, and the jobs push to it no more often. Heartbeats reach
  every idle organization past the first 250, and none with a delivery due. With no deploy step, an idle organization
  from before 0.81.0 gets its heartbeat on the first run, and one with a lost message waiting gets it delivered.
- `test/membership-isolation.test.ts`: exported queries/actions in Convex's in-memory test runtime deny unauthenticated and nonmember reads, isolate A
  from B including nested repositories and npm access, preserve owner membership,
  enforce revocation across repeated migrations, and withhold usage after revocation during its external read.
- `test/organization-users.test.ts`: an organization's users. Members read the list and owners change it; an account outside
  it is refused as for an unknown organization, a dead or made-up session before anything is read, and a user by their
  exact current username only; the last owner can't be demoted or removed.
- `test/organization-tabs.test.ts`, in Convex's in-memory test runtime: connectors, workflows and billing are refused to
  a nonmember, a removed member and a dead session; the team token goes only to a managed server of Jive's own team; and
  the projected cost. `test/provision.test.ts` reads all three on a local backend.
- `test/account-keys.test.ts` checks that registration and keychain access work without the key storage component
  and that importing a passkey schedules no key generation.
- `test/npm-sessions.test.ts` checks that only the organization's owner can read `npmSessions:status` or call
  `npmSessions:markPasskeyRegistered`. A personal session cannot read or replace the npm token.
- `test/platform-role.test.ts`: any signed-in account creates a self-hosted organization it owns; only an admin may
  start a managed one, and every other account gets the billing message at each step; renaming an account, or giving a
  second account the admin's sign-up name, grants nothing; a deploy records the admin as a registered
  organization's owner and refuses with several admins.
- `test/billing.test.ts`, in Convex's in-memory test runtime: with the setting off, only an admin starts a managed
  organization, whatever the account's billing status, and no billing access token is given; with it on, an account
  without billing details, after a failed payment, or after removing its card is refused at create, reserve and insert,
  and one with a card on file reserves; a creation that claimed its project finishes after the card fails; the account
  that creates a managed organization with billing details pays
  for it, and Jive for one an admin creates; an earlier status never overwrites a later one; a status report passes only when
  signed by the billing organization's published key, for its issuer, audience, type and lifetime; a billing access
  token names only the account, for the billing audience, and ends with the session.
- `test/provision.test.ts`, on an anonymous local Convex backend (no Convex account):
  - **Setup:** the npm connection is made by running `connect-npm` with the token piped in.
  - **`pipelineSessions:signIn`**, called over HTTP with RS256 tokens shaped like GitHub's and signed by a key the
    test generates:
    - refused: no token, a wrong audience or key, an unregistered repository, a pull request, and a job outside an
      environment;
    - a deploy job's session token lasts an hour, is stored only as its hash, and has its deletion scheduled at
      expiry.
  - **`provision`, by its bare path**, against a fake npm registry that guards every write with npm's web
    second-factor challenge:
    - refused: a made-up token, a person's session naming no pipeline, a deleted pipeline session, an unknown kind, an instance that
      isn't `{ packageName }`, an organization with no implementation configured, one with no npm connection, and
      another repository asking for the same package;
    - a pipeline's token is refused by a person's call;
    - a new package answers `personNeeded` with npm's page and publishes nothing;
    - a provisioned package is `ready` with no write, with the same `instanceId` on every call;
    - a held claim answers `inProgress`;
    - `packages:provision` gives the same answers in its older shape.
  - **Also:** an uninstalled implementation can't be configured, a connection request works once, and the stored
    token is sealed in `accountKeys`.
  - **`provision`** refuses an npm package to a job on an unprotected branch, though that job signs in. It provisions a
    `convex-deployment` to one, when the job is the shared pipeline's deploy job on `main`; off either, it refuses.
  - **A person provisioning for a pipeline they name:**
    - the owner gets the server's address and a key that expires in an hour, not logged or stored, and binds the
      repository they named; the session's expiry moves on;
    - refused, with nothing minted or bound: another account (owning no organization, or one of its own), a repository
      registered to none or to another account's organization, an organization with no owner, a signed-out or expired
      session, a name two repositories carry, a session passing a job's claims or asking for a connector's credential,
      and a deploy job naming a pipeline;
    - the target, the binding, the registration and what a key may be minted for are decided as for a deploy job;
    - for npm, the trusted publisher is the named repository's and environment's, and a missing or malformed environment
      is refused;
    - `organizations:create` records the owner and stays limited to one account, a deploy records the registered
      organizations' owner and no other, and `organizations:usage` lists only the caller's own.
  - **`connectorCredentials:issue`**, after the after-deploy step stored jive-sh's npm connection from the
    deployment's `NPM_TOKEN`:
    - a jive-sh repository nobody registered joins jive-sh on its first sign-in, once, and its deploy job gets that
      token;
    - a job on another branch, of the repository's own workflow, or of the shared pipeline at another branch signs in
      but gets nothing, and no answer holds the token;
    - a fork's pull request, and a repository of a GitHub account no organization is bound to, get no session;
    - a variable no connector provides is refused by name beside the ones issued, and a made-up token or a person's
      session gets nothing;
    - an organization that never connected npm (open-empires) is refused, naming it.

## Not built yet

- The other resources' calls, and a
  GitHub connection (design doc §3, §7).
- The third way to a session: one Jive mints for a compute provider running an agent workflow, which waits on the
  compute resource kind.
- Provisioning its own client package through Jive. Production is the deployment `adventurous-viper-740` (project
  `jive-server`, reference `latest`), served at `https://api.jive.sh`, the custom domain the deploy registers
  (`customDomains`, canonical for the Convex client API). The pipeline reaches it with the team access token
  (`CONVEX_TEAM_ACCESS_TOKEN`), since only the Management API adds custom domains; until 0.8.0 it used a production
  deploy key (design doc §11). The client `@jive-sh/server-client` is published with the `NPM_TOKEN` repository secret and
  `backend-convex.provisionWithJive: null`, without trusted publishing, until the npm connector can answer npm's
  second factor (Alex, 2026-10-31: "rely on npm tokens with no trusted publishing until Grok's work on a cloud based
  security key embedded in the npm connector is done").


## Shell completion

`GET <site>/completion-index` returns `{ format: 1, packages: [...] }`. Each package has its npm `name`, `version` and `kind`. Abstractions carry `inputs`, connectors carry `methods` with an ID and inputs, and workflow packages carry `workflows` with a name and task inputs. An input has a `name` and an `input` tagged `FreeText`, `Choice` (with `options`), `Number`, `Boolean` or `Json`.

Every 30 minutes the server checks releases of indexed packages, so a new release's workflows and inputs appear up to 30 minutes after npm lists it (the package itself is indexed within a minute). An answer the same as the stored one is not written again. It reads manifests and integrity-checked archives as data, without running package code. It extracts template replacements, static create choices, connector declarations and workflow task schemas. Only statically readable choices can suggest values. Organization memberships, installed versions and connected accounts stay outside this public catalog.
