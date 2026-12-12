# Verification

## 1. Launch

From a separate worktree run `npm ci` and `npm run build`. Milestone 0 needs
no browser. For later browser runs, set `ZEN_BIN` to the Zen executable.
A launcher tied to the original HOME may fail in isolation.

If testing remotely, set `AGENT_BRIDGE_TEST_HOST` outside the repository and
connect with `ssh "$AGENT_BRIDGE_TEST_HOST"`. Use a separate checkout there
and run the same commands on that machine.

## 2. Doctor

Run `npm run doctor` on the test machine. Missing prerequisites or an invalid
registration produce a nonzero exit. Read warnings even on exit zero.
An absent registration or socket is expected before launch. A listener can
belong to another checkout. Its presence does not prove a working handshake.

## 3. Drive

Run `npm run check` and `npm run test:unit`. These exercise the repository
checks, the package build, temporary registration and helper arguments.
Stage new files first so the tracked-file hygiene check includes them.
To also guard against private host or machine names locally without committing
them, point `AGENT_BRIDGE_HYGIENE_TERMS` at a private line-separated wordlist
(or place a `hygiene-terms` file in the gitignored local folder).

When implemented, use `npm run test:browser` for headless Zen and
`npm run test:desktop` for headed Zen on a private Xvfb display and D-Bus
session. Each harness must launch its own Zen with a disposable profile, HOME,
runtime directory and socket. Do not drive a personal browser. Both commands
currently return failure with the milestone that will supply the suite.

## 4. Evidence

Record the commit, commands, exit codes, test counts and doctor warnings.
Inspect the archive with `python3 -m zipfile -l dist/agent-bridge-1.0.0.xpi`.
Expect `manifest.json` at the root with the background module, protocol and
icons. Keep machine-specific logs outside Git. For later suites, compare
tool results with observed page or desktop changes and record any uncertainty.

## 5. Cleanup

Stop only PIDs or process groups started by the harness. Remove the disposable
profile, registration, socket, runtime directory and HOME after the run.
The unit suite cleans up its own fixtures. Leave the live registration,
browser processes, settings and profile files untouched.

## Feature Map

| Milestone | Scope | Evidence |
| --- | --- | --- |
| 0 | Foundation | Static checks, unit tests and a clean XPI |
| 1 | Transport and tabs | Browser harness, protocol handshake and tab round trip |
| 2 | Page reading | Frame outlines, references and screenshot fixtures |
| 3 | Page actions | Form and click results checked against page state |
| 4 | Desktop | Isolated X11 input and AT-SPI dialog tests |
| 5 | Integration and release | Network and API coverage, all 16 tools and release checks |

Rows after Milestone 0 describe planned verification.
