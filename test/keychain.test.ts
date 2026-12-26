import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";
import { directApproval, registerAccount } from "./support/accounts";
import { TEST_CONNECTION_KEY, TIMEOUT, convex, generateGithubActionsJwks, initLocalDeployment, startDevServer, stopDevServers } from "./support/localBackend";
import { challengeIn, createSoftwarePasskey, type SoftwarePasskey } from "./support/softwareAuthenticator";
import { firstOf, maybe, nthOf, present, printedJson, printedText, refusal } from "./support/calls";
import { Option } from "effect";

/**
 * Changing an account's passkeys, inside Convex's runtime: every change takes a fresh assertion from a passkey the
 * account already has, over a challenge issued to that session for that change, and none is made with a session alone.
 */

let client: ConvexHttpClient;

beforeAll(async () => {
  await initLocalDeployment({ GITHUB_ACTIONS_JWKS: (await generateGithubActionsJwks()).jwks, WEBSITE_DOMAIN: "jive.sh", CONNECTION_KEY: TEST_CONNECTION_KEY });
  client = new ConvexHttpClient((await startDevServer()).url);
}, TIMEOUT);

afterAll(async () => {
  await stopDevServers();
});

async function signIn(passkey: SoftwarePasskey) {
  const { options } = await client.action(api.auth.signInOptions, {});
  return await client.action(api.auth.signIn, { challenge: challengeIn(options), response: await passkey.signIn(options) });
}

async function newAccount() {
  const passkey = await createSoftwarePasskey("jive.sh");
  return { passkey, ...(await registerAccount(client, passkey)) };
}

const passkeyCount = async (sessionToken: string) => (await present(client.query(api.accounts.me, { sessionToken }))).passkeys.length;
const PROMPT_EXPIRED = "This passkey prompt expired. Try again.";
const NOT_OURS = "Use a passkey this account already has.";

describe("adding a passkey on this device", () => {
  test(
    "an existing passkey's assertion lets this session add one passkey, which then signs in",
    async () => {
      const account = await newAccount();
      const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
      expect(asked).toMatchObject({ allowCredentials: [{ id: account.passkey.credentialId }], userVerification: "required" });
      const { options } = await client.action(api.keychain.authorizeAddPasskey, {
        sessionToken: account.sessionToken,
        challenge: challengeIn(asked),
        response: await account.passkey.signIn(asked),
      });
      expect(options).toMatchObject({ user: { name: account.username }, excludeCredentials: [{ id: account.passkey.credentialId }] });

      const added = await createSoftwarePasskey("jive.sh");
      const response = await added.register(options);
      await client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge: challengeIn(options), response });
      expect(await present(passkeyCount(account.sessionToken))).toBe(2);
      expect((await signIn(added)).username).toBe(account.username);
      // The permission was spent with it.
      const again = await (await createSoftwarePasskey("jive.sh")).register(options);
      expect(await refusal(client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge: challengeIn(options), response: again }))).toBe(
        PROMPT_EXPIRED,
      );
      expect(await present(passkeyCount(account.sessionToken))).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "a session alone adds none, whether it was opened by a passkey or by an approved request",
    async () => {
      const account = await newAccount();
      const request = await client.action(api.signInRequests.open, {});
      const { options } = await client.action(api.auth.signInOptions, {});
      await client.action(api.auth.signIn, { challenge: challengeIn(options), response: await account.passkey.signIn(options), ...directApproval(request) });
      const claimed = await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret });
      if (claimed.status !== "approved") throw new Error("not approved");
      for (const sessionToken of [account.sessionToken, claimed.sessionToken]) {
        expect(await refusal(client.action(api.auth.addPasskeyOptions, { sessionToken }))).toContain("takes one this account already has");
        // Neither the assertion's own challenge nor a made-up one adds a passkey.
        const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
        const foreign = await createSoftwarePasskey("jive.sh");
        const made = await foreign.register({ ...asked, user: { id: "x" } });
        expect(await refusal(client.action(api.auth.addPasskey, { sessionToken, challenge: challengeIn(asked), response: made }))).toBe(PROMPT_EXPIRED);
      }
      expect(await present(passkeyCount(account.sessionToken))).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "another account's passkey, a passkey nobody registered, and a signature over another challenge authorize nothing",
    async () => {
      const account = await newAccount();
      const stranger = await newAccount();
      const unregistered = await createSoftwarePasskey("jive.sh");
      for (const passkey of [stranger.passkey, unregistered]) {
        const { options } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
        expect(
          await refusal(
            client.action(api.keychain.authorizeAddPasskey, {
              sessionToken: account.sessionToken,
              challenge: challengeIn(options),
              response: await passkey.signIn(options),
            }),
          ),
        ).toBe(NOT_OURS);
      }
      const { options } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
      const forSignIn = await account.passkey.signIn((await client.action(api.auth.signInOptions, {})).options);
      expect(
        await refusal(
          client.action(api.keychain.authorizeAddPasskey, { sessionToken: account.sessionToken, challenge: challengeIn(options), response: forSignIn }),
        ),
      ).toContain("could not be verified");
      expect(await present(passkeyCount(account.sessionToken))).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "a challenge issued to one session is refused to every other, and a permission too",
    async () => {
      const account = await newAccount();
      const sameAccount = await signIn(account.passkey);
      const stranger = await newAccount();
      for (const other of [sameAccount.sessionToken, stranger.sessionToken]) {
        const { options } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
        const response = await account.passkey.signIn(options);
        expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken: other, challenge: challengeIn(options), response }))).toBe(
          PROMPT_EXPIRED,
        );

        const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
        const { options: creation } = await client.action(api.keychain.authorizeAddPasskey, {
          sessionToken: account.sessionToken,
          challenge: challengeIn(asked),
          response: await account.passkey.signIn(asked),
        });
        const made = await (await createSoftwarePasskey("jive.sh")).register(creation);
        expect(await refusal(client.action(api.auth.addPasskey, { sessionToken: other, challenge: challengeIn(creation), response: made }))).toContain(
          "Sign in again",
        );
      }
      expect(await present(passkeyCount(account.sessionToken))).toBe(1);
      expect(await present(passkeyCount(stranger.sessionToken))).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "an assertion is used once and for the change it was asked for",
    async () => {
      const account = await newAccount();
      const sessionToken = account.sessionToken;
      const { options } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
      const response = await account.passkey.signIn(options);
      await client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: challengeIn(options), response });
      expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: challengeIn(options), response }))).toBe(PROMPT_EXPIRED);

      // Asked for one change, it makes neither of the others, nor signs in; and a sign-in's makes no change.
      const { options: forAdding } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
      expect(
        await refusal(
          client.action(api.keychain.openPhoneLink, { sessionToken, challenge: challengeIn(forAdding), response: await account.passkey.signIn(forAdding) }),
        ),
      ).toBe(PROMPT_EXPIRED);
      const { options: forLinking } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken });
      expect(
        await refusal(
          client.action(api.keychain.authorizeAddPasskey, {
            sessionToken,
            challenge: challengeIn(forLinking),
            response: await account.passkey.signIn(forLinking),
          }),
        ),
      ).toBe(PROMPT_EXPIRED);
      const { options: forSigningIn } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken });
      expect(
        await refusal(client.action(api.auth.signIn, { challenge: challengeIn(forSigningIn), response: await account.passkey.signIn(forSigningIn) })),
      ).toBe(PROMPT_EXPIRED);
      const { options: fromSignIn } = await client.action(api.auth.signInOptions, {});
      expect(
        await refusal(
          client.action(api.keychain.authorizeAddPasskey, {
            sessionToken,
            challenge: challengeIn(fromSignIn),
            response: await account.passkey.signIn(fromSignIn),
          }),
        ),
      ).toBe(PROMPT_EXPIRED);
      expect(await present(passkeyCount(sessionToken))).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "a signed-out or unknown session is refused before anything is read, and one signed out midway adds none",
    async () => {
      const account = await newAccount();
      const other = await signIn(account.passkey);
      const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: other.sessionToken });
      const { options: creation } = await client.action(api.keychain.authorizeAddPasskey, {
        sessionToken: other.sessionToken,
        challenge: challengeIn(asked),
        response: await account.passkey.signIn(asked),
      });
      await client.mutation(api.sessions.signOut, { sessionToken: other.sessionToken });
      const made = await (await createSoftwarePasskey("jive.sh")).register(creation);
      expect(
        await refusal(client.action(api.auth.addPasskey, { sessionToken: other.sessionToken, challenge: challengeIn(creation), response: made })),
      ).toContain("Sign in again");
      for (const sessionToken of [other.sessionToken, "jive_unknown"]) {
        for (const call of [
          () => client.action(api.keychain.addPasskeyChallenge, { sessionToken }),
          () => client.action(api.keychain.phoneLinkChallenge, { sessionToken }),
          () => client.action(api.keychain.authorizeAddPasskey, { sessionToken, challenge: "x", response: printedJson("null") }),
          () => client.action(api.keychain.openPhoneLink, { sessionToken, challenge: "x", response: printedJson("null") }),
        ])
          expect(await refusal(call())).toContain("Sign in again");
      }
      expect(await present(passkeyCount(account.sessionToken))).toBe(1);
    },
    TIMEOUT,
  );
});

describe("removing a passkey", () => {
  const ANOTHER = "Removing a passkey takes another of this account's passkeys.";
  const NO_SUCH = "That passkey is not one of this account's passkeys.";
  const LAST = "This is the account's only passkey. Add another before removing it.";

  async function addPasskey(account: { readonly sessionToken: string; readonly passkey: SoftwarePasskey }) {
    const { options: asked } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: account.sessionToken });
    const { options } = await client.action(api.keychain.authorizeAddPasskey, {
      sessionToken: account.sessionToken,
      challenge: challengeIn(asked),
      response: await account.passkey.signIn(asked),
    });
    const added = await createSoftwarePasskey("jive.sh");
    await client.action(api.auth.addPasskey, { sessionToken: account.sessionToken, challenge: challengeIn(options), response: await added.register(options) });
    return added;
  }
  const passkeyIdOf = async (credentialId: string) =>
    printedText(
      await convex([
        "run",
        "--inline-query",
        `return (await ctx.db.query("passkeys").withIndex("by_credential_id", (q) => q.eq("credentialId", "${credentialId}")).unique())._id`,
      ]),
    );
  /** An account with two passkeys, signed in with each; `old` is the one a test removes. */
  async function twoPasskeys() {
    const account = await newAccount();
    const kept = await addPasskey(account);
    const keptSession = (await signIn(kept)).sessionToken;
    return {
      account,
      old: account.passkey,
      oldSession: account.sessionToken,
      kept,
      keptSession,
      oldId: await passkeyIdOf(account.passkey.credentialId),
      keptId: await passkeyIdOf(kept.credentialId),
    };
  }
  const remove = async (input: { readonly sessionToken: string; readonly passkeyId: string; readonly answering: SoftwarePasskey }) => {
    const { options } = await client.action(api.keychain.removePasskeyChallenge, { sessionToken: input.sessionToken, passkeyId: input.passkeyId });
    return await client.action(api.keychain.removePasskey, {
      sessionToken: input.sessionToken,
      passkeyId: input.passkeyId,
      challenge: challengeIn(options),
      response: await input.answering.signIn(options),
    });
  };
  const isLive = async (sessionToken: string) => Option.isSome(await maybe(client.query(api.accounts.me, { sessionToken })));
  const opened = async (passkey: SoftwarePasskey) => {
    const request = await client.action(api.signInRequests.open, {});
    const { options } = await client.action(api.auth.signInOptions, {});
    await client.action(api.auth.signIn, { challenge: challengeIn(options), response: await passkey.signIn(options), ...directApproval(request) });
    return request;
  };
  const answerOf = async (request: { readonly requestId: string; readonly claimSecret: string }) =>
    await client.action(api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret });

  test(
    "says which devices it ends, ends every session the passkey opened or approved, and leaves the rest",
    async () => {
      const { old, oldSession, kept, keptSession, oldId } = await twoPasskeys();
      const claimed = await answerOf(await opened(old));
      if (claimed.status !== "approved") throw new Error("not approved");
      const alsoKept = (await signIn(kept)).sessionToken;
      const { options, endsSessions } = await client.action(api.keychain.removePasskeyChallenge, { sessionToken: keptSession, passkeyId: oldId });
      expect(options).toMatchObject({ allowCredentials: [{ id: kept.credentialId }], userVerification: "required" });
      const ending = (await client.query(api.linkedDevices.list, { sessionToken: oldSession })).devices.filter(({ thisDevice }) => thisDevice);
      expect(endsSessions.map(({ deviceId }) => deviceId)).toContain(firstOf(ending).deviceId);
      expect(endsSessions.some(({ thisDevice }) => thisDevice)).toBe(false);
      // Three sessions: the account's first, the approving sign-in's, and the program's.
      expect(endsSessions).toHaveLength(3);
      expect(
        await client.action(api.keychain.removePasskey, {
          sessionToken: keptSession,
          passkeyId: oldId,
          challenge: challengeIn(options),
          response: await kept.signIn(options),
        }),
      ).toEqual({ sessionsEnded: 3 });
      for (const sessionToken of [oldSession, claimed.sessionToken]) expect(await isLive(sessionToken)).toBe(false);
      expect(await isLive(keptSession)).toBe(true);
      expect(await isLive(alsoKept)).toBe(true);
      expect(await present(passkeyCount(keptSession))).toBe(1);
      const { options: again } = await client.action(api.auth.signInOptions, {});
      expect(await refusal(client.action(api.auth.signIn, { challenge: challengeIn(again), response: await old.signIn(again) }))).toContain("not registered");
      expect(await isLive((await signIn(kept)).sessionToken)).toBe(true);
    },
    TIMEOUT,
  );

  test(
    "the caller's session stays, and is the answering passkey's from then on",
    async () => {
      const { account, old, oldSession, kept, oldId, keptId } = await twoPasskeys();
      const { endsSessions } = await client.action(api.keychain.removePasskeyChallenge, { sessionToken: oldSession, passkeyId: oldId });
      expect(endsSessions).toEqual([]);
      expect(await remove({ sessionToken: oldSession, passkeyId: oldId, answering: kept })).toEqual({ sessionsEnded: 0 });
      expect(await isLive(oldSession)).toBe(true);
      expect((await client.query(api.keychain.list, { sessionToken: oldSession })).passkeys).toMatchObject([{ passkeyId: keptId, usedByThisDevice: true }]);
      // Removing that one from another session ends it.
      const third = await addPasskey({ sessionToken: oldSession, passkey: kept });
      const other = (await signIn(third)).sessionToken;
      expect((await remove({ sessionToken: other, passkeyId: keptId, answering: third })).sessionsEnded).toBeGreaterThan(0);
      expect(await isLive(oldSession)).toBe(false);
      expect(account.passkey).toBe(old);
    },
    TIMEOUT,
  );

  test(
    "a session alone, the passkey being removed, and one nobody registered remove nothing",
    async () => {
      const { old, kept, keptSession, oldSession, oldId, keptId } = await twoPasskeys();
      const unregistered = await createSoftwarePasskey("jive.sh");
      for (const { answering, refused } of [
        { answering: old, refused: ANOTHER },
        { answering: unregistered, refused: NOT_OURS },
      ]) {
        for (const sessionToken of [keptSession, oldSession]) expect(await refusal(remove({ sessionToken, passkeyId: oldId, answering }))).toBe(refused);
      }
      const { options } = await client.action(api.keychain.removePasskeyChallenge, { sessionToken: keptSession, passkeyId: oldId });
      expect(
        await refusal(
          client.action(api.keychain.removePasskey, {
            sessionToken: keptSession,
            passkeyId: oldId,
            challenge: challengeIn(options),
            response: printedJson("null"),
          }),
        ),
      ).toBe(NOT_OURS);
      const { options: own } = await client.action(api.keychain.removePasskeyChallenge, { sessionToken: keptSession, passkeyId: oldId });
      const forSignIn = await kept.signIn((await client.action(api.auth.signInOptions, {})).options);
      expect(
        await refusal(
          client.action(api.keychain.removePasskey, { sessionToken: keptSession, passkeyId: oldId, challenge: challengeIn(own), response: forSignIn }),
        ),
      ).toContain("could not be verified");
      expect(await present(passkeyCount(keptSession))).toBe(2);
      expect(await refusal(remove({ sessionToken: keptSession, passkeyId: keptId, answering: kept }))).toBe(ANOTHER);
    },
    TIMEOUT,
  );

  test(
    "an answer removes the one passkey it was asked for, once, in the session it was asked in, and makes no other change",
    async () => {
      const { account, kept, keptSession, oldId } = await twoPasskeys();
      const third = await addPasskey(account);
      const thirdId = await passkeyIdOf(third.credentialId);
      const answer = async () => {
        const { options } = await client.action(api.keychain.removePasskeyChallenge, { sessionToken: keptSession, passkeyId: oldId });
        return { challenge: challengeIn(options), response: await kept.signIn(options) };
      };
      const stranger = await newAccount();
      expect(await refusal(client.action(api.keychain.removePasskey, { sessionToken: keptSession, passkeyId: thirdId, ...(await answer()) }))).toBe(
        PROMPT_EXPIRED,
      );
      expect(await refusal(client.action(api.keychain.removePasskey, { sessionToken: account.sessionToken, passkeyId: oldId, ...(await answer()) }))).toBe(
        PROMPT_EXPIRED,
      );
      expect(await refusal(client.action(api.keychain.removePasskey, { sessionToken: stranger.sessionToken, passkeyId: oldId, ...(await answer()) }))).toBe(
        PROMPT_EXPIRED,
      );
      expect(await refusal(client.action(api.keychain.authorizeAddPasskey, { sessionToken: keptSession, ...(await answer()) }))).toBe(PROMPT_EXPIRED);
      expect(await refusal(client.action(api.keychain.openPhoneLink, { sessionToken: keptSession, ...(await answer()) }))).toBe(PROMPT_EXPIRED);
      const { options: adding } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: keptSession });
      expect(
        await refusal(
          client.action(api.keychain.removePasskey, {
            sessionToken: keptSession,
            passkeyId: oldId,
            challenge: challengeIn(adding),
            response: await kept.signIn(adding),
          }),
        ),
      ).toBe(PROMPT_EXPIRED);
      expect(await present(passkeyCount(keptSession))).toBe(3);
      const used = await answer();
      await client.action(api.keychain.removePasskey, { sessionToken: keptSession, passkeyId: oldId, ...used });
      expect(await refusal(client.action(api.keychain.removePasskey, { sessionToken: keptSession, passkeyId: oldId, ...used }))).toBe(PROMPT_EXPIRED);
      expect(await present(passkeyCount(keptSession))).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "the last passkey, another account's and an unknown one are refused, and so is every session that is not live",
    async () => {
      const account = await newAccount();
      const ownId = await passkeyIdOf(account.passkey.credentialId);
      const stranger = await twoPasskeys();
      expect(await refusal(client.action(api.keychain.removePasskeyChallenge, { sessionToken: account.sessionToken, passkeyId: ownId }))).toBe(LAST);
      for (const passkeyId of [stranger.oldId, "not-an-id"]) {
        expect(await refusal(client.action(api.keychain.removePasskeyChallenge, { sessionToken: account.sessionToken, passkeyId }))).toBe(NO_SUCH);
      }
      const signedOut = (await signIn(account.passkey)).sessionToken;
      await client.mutation(api.sessions.signOut, { sessionToken: signedOut });
      for (const sessionToken of [signedOut, "jive_unknown"]) {
        expect(await refusal(client.action(api.keychain.removePasskeyChallenge, { sessionToken, passkeyId: ownId }))).toContain("Sign in again");
        expect(
          await refusal(client.action(api.keychain.removePasskey, { sessionToken, passkeyId: ownId, challenge: "x", response: printedJson("null") })),
        ).toContain("Sign in again");
      }
      expect(await present(passkeyCount(account.sessionToken))).toBe(1);
      expect(await present(passkeyCount(stranger.keptSession))).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "the mutation that removes it checks the session, both passkeys and that one stays, itself",
    async () => {
      const { oldSession, keptSession, oldId, keptId } = await twoPasskeys();
      const stranger = await newAccount();
      const theirs = await passkeyIdOf(stranger.passkey.credentialId);
      const refusedRun = async (args: unknown) =>
        await convex(["run", "keychain:detachPasskey", JSON.stringify(args)]).then(
          () => "it ran",
          (cause: unknown) => String(cause),
        );
      expect(await refusedRun({ sessionToken: "jive_unknown", passkeyId: oldId, authorizedBy: keptId })).toContain("no live session");
      expect(await refusedRun({ sessionToken: keptSession, passkeyId: theirs, authorizedBy: keptId })).toContain("not one of this account's passkeys");
      expect(await refusedRun({ sessionToken: keptSession, passkeyId: oldId, authorizedBy: theirs })).toContain("takes another of this account's passkeys");
      expect(await refusedRun({ sessionToken: keptSession, passkeyId: oldId, authorizedBy: oldId })).toContain("takes another of this account's passkeys");
      expect(await refusedRun({ sessionToken: stranger.sessionToken, passkeyId: theirs, authorizedBy: theirs })).toContain("only passkey");
      expect(await present(passkeyCount(oldSession))).toBe(2);
      expect(await refusedRun({ sessionToken: keptSession, passkeyId: oldId, authorizedBy: keptId })).toBe("it ran");
      expect(await present(passkeyCount(keptSession))).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "two removals at once leave one passkey, whichever is first",
    async () => {
      const { old, oldSession, kept, keptSession, oldId, keptId } = await twoPasskeys();
      const asked = await Promise.all([
        client.action(api.keychain.removePasskeyChallenge, { sessionToken: keptSession, passkeyId: oldId }),
        client.action(api.keychain.removePasskeyChallenge, { sessionToken: oldSession, passkeyId: keptId }),
      ]);
      const responses = await Promise.all([kept.signIn(firstOf(asked).options), old.signIn(nthOf(asked, 1).options)]);
      const outcomes = await Promise.allSettled([
        client.action(api.keychain.removePasskey, {
          sessionToken: keptSession,
          passkeyId: oldId,
          challenge: challengeIn(firstOf(asked).options),
          response: firstOf(responses),
        }),
        client.action(api.keychain.removePasskey, {
          sessionToken: oldSession,
          passkeyId: keptId,
          challenge: challengeIn(nthOf(asked, 1).options),
          response: nthOf(responses, 1),
        }),
      ]);
      expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      const left = firstOf(outcomes).status === "fulfilled" ? kept : old;
      expect(await present(passkeyCount((await signIn(left)).sessionToken))).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "what it approved and nobody claimed, a link it opened and a passkey it was allowing open nothing afterwards",
    async () => {
      const { old, kept, keptSession, oldId } = await twoPasskeys();
      const request = await opened(old);
      const { options: linking } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: keptSession });
      const link = await client.action(api.keychain.openPhoneLink, {
        sessionToken: keptSession,
        challenge: challengeIn(linking),
        response: await old.signIn(linking),
      });
      const { options: adding } = await client.action(api.keychain.addPasskeyChallenge, { sessionToken: keptSession });
      const { options: creation } = await client.action(api.keychain.authorizeAddPasskey, {
        sessionToken: keptSession,
        challenge: challengeIn(adding),
        response: await old.signIn(adding),
      });
      const { options: signingIn } = await client.action(api.auth.signInOptions, {});
      const answered = await old.signIn(signingIn);
      await remove({ sessionToken: keptSession, passkeyId: oldId, answering: kept });
      expect(await answerOf(request)).toEqual({ status: "gone" });
      expect(await answerOf(link)).toEqual({ status: "gone" });
      const made = await (await createSoftwarePasskey("jive.sh")).register(creation);
      expect(await refusal(client.action(api.auth.addPasskey, { sessionToken: keptSession, challenge: challengeIn(creation), response: made }))).toContain(
        "takes one this account already has",
      );
      expect(await refusal(client.action(api.auth.signIn, { challenge: challengeIn(signingIn), response: answered }))).toContain("not registered");
      expect(await present(passkeyCount(keptSession))).toBe(1);
    },
    TIMEOUT,
  );
});

describe("a phone link", () => {
  test(
    "takes the account's own passkey; a stranger's, or another session's challenge, opens none",
    async () => {
      const account = await newAccount();
      const stranger = await newAccount();
      const { options } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: account.sessionToken });
      expect(options).toMatchObject({ allowCredentials: [{ id: account.passkey.credentialId }] });
      expect(
        await refusal(
          client.action(api.keychain.openPhoneLink, {
            sessionToken: account.sessionToken,
            challenge: challengeIn(options),
            response: await stranger.passkey.signIn(options),
          }),
        ),
      ).toBe(NOT_OURS);
      const { options: own } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: account.sessionToken });
      const response = await account.passkey.signIn(own);
      expect(await refusal(client.action(api.keychain.openPhoneLink, { sessionToken: stranger.sessionToken, challenge: challengeIn(own), response }))).toBe(
        PROMPT_EXPIRED,
      );
      // The attempt spent it, so the owner answers another.
      const { options: fresh } = await client.action(api.keychain.phoneLinkChallenge, { sessionToken: account.sessionToken });
      const opened = await client.action(api.keychain.openPhoneLink, {
        sessionToken: account.sessionToken,
        challenge: challengeIn(fresh),
        response: await account.passkey.signIn(fresh),
      });
      expect(Object.keys(opened).sort()).toEqual(["claimSecret", "expiresAt", "requestId"]);
      expect(await client.action(api.signInRequests.claim, { requestId: opened.requestId, claimSecret: "jive_claim_wrong" })).toEqual({ status: "gone" });
      const claimed = await client.action(api.signInRequests.claim, { requestId: opened.requestId, claimSecret: opened.claimSecret });
      if (claimed.status !== "approved") throw new Error("not approved");
      expect((await present(client.query(api.accounts.me, { sessionToken: claimed.sessionToken }))).username).toBe(account.username);
      expect(await client.action(api.signInRequests.claim, { requestId: opened.requestId, claimSecret: opened.claimSecret })).toEqual({ status: "gone" });
    },
    TIMEOUT,
  );
});
