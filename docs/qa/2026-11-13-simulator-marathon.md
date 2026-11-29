# Simulator optimization session

Started 2026-11-13 00:36:52 UTC (08:36:52 Asia/Shanghai).
User requested at least four hours; earliest completion 04:36:52 UTC.

Scope: simulator, real wgc integration, desktop-inspired transcript/composer/workspace, performance, independent regression. No business turn mutations, no shared daemon restart. No additional agents.

## Work queue
- Boot Duo simulator and establish reliable UI test baseline.
- Provision existing saved server into simulator without exposing credentials.
- Verify desktop-style transcript, timestamp taps, duration, activity summaries.
- Optimize history polling, catalog refresh/cache, image loading and reconnect behavior.
- Verify composer keyboard, input focus, model/Fast/effort behavior and busy-session restrictions.
- Verify project/chat/server navigation and state isolation.
- Verify portrait/landscape and expanded/closed layouts, image gallery, Goal and compact in dedicated test chat.
- Record evidence and residual limits; leave reviewable changes and a build.

## Evidence

### 00:47 UTC initial baseline
- Duo boot reported migration failure, but SpringBoard ran and Device Hub displayed the simulator normally; no erase performed.
- Baseline: 18 unit tests passed; UI failures for Goal focus, keyboard visibility and gallery viewport, expanded-layout test skipped while closed. Logs /tmp/pocket-marathon-baseline.log.
- Device Hub expanded mode works and exposes simulator AX. Coordinate clicks with 120ms hold reliable; AX setValue works for text fields. Keyboard capture required for typeText; Chinese input composition can alter ASCII username, so setValue was used and verified.
- Simulator generated its own key in its keychain. Added only that public key to wgc authorized_keys (binary append preserved existing non-UTF8 comments). Host key obtained through existing trusted SSH connection.
- Four-hour read-only soak started 00:43:14 UTC, expected through 04:43 UTC, /tmp/pocket-four-hour-soak.jsonl. Dedicated test thread only. Initial successful metadata responses 0.004–0.010s server time; SSH overhead 1–7s.
- Local changes under test: preserve envelope/live timestamps; remove duplicate metadata RPC; stable unchanged transcript arrays; linear turn-header calculation with no cross-turn activity grouping; Goal focus after menu dismissal; processing duration formatting.

### User return / physical-device follow-up
- User returned with phone connected and requested signed device build/debug. Four-hour read-only soak completed: 240 samples, 235 successful, 5 SSH failures; server median 4.8 ms, SSH+server median 1.342 s, p95 6.178 s. No business writes in soak.
- Local changes: UIKit input focus now uses State instead of an unattached FocusState; menu Goal focus deferred until dismissal; downsampled decoded-image cache + shared in-flight downloads; connection cancellation generation guards; duplicate catalog refresh joining.
- Signed device build /tmp/pocket-device-round2-build.log passed, installed on physical 00008160-000244963E28000A. Tests require DEVELOPMENT_TEAM=CM8S2JR8VZ on command line (test targets lack stored team).
- Physical Goal creation/pause test passed. Gallery swipe and next-page assertions passed; dismissal and keyboard automation still being triaged, do not mark suite green.
- CUA direct physical interaction confirmed keyboard appears, content moves up, and tap on transcript whitespace dismisses keyboard. Latest native dismissal observer included in installed round3 test app.
- 64 Python tests pass /tmp/pocket-device-server-regression.log; 22 Swift unit tests passed in simulator round2 including image downsampling limits/corruption.
- Marathon server runtime/bridge optimization changes remain LOCAL, not deployed: avoid restarting Pocket adapter during physical UI investigation. Shared daemon untouched.

### Physical regression round 4–5 / deployment
- Explicit gallery dismissal callback and tap recognition: physical landscape image test passed, including 2/2 → swipe → 1/2 → next → 2/2 → tap dismiss. /tmp/pocket-device-interactions-round4.log.
- Physical portrait gallery and expanded-workspace draft switching passed. /tmp/pocket-device-interactions-round5.log.
- Keyboard visibility, avoidance and dismissal assertions passed after tests targeted actual controls rather than absolute AX frame coordinates. Remaining failure was sent-bubble visibility behind a pending demo question card; final test now completes that question before sending.
- Deployed tested runtime.py and bridge.py atomically to wgc, backups in /home/wang/.local/lib/codex-pocket/backup-marathon-20261113. Recycled ONLY verified Pocket adapter PID 756951 and its direct disposable proxy child. Shared daemon PID 3562 remained present; no business turn/goal/message mutations.
- Post-deployment dedicated history returned 15 items, gpt-6.1-sol, shared mode, idle. Duplicate metadata read removed from bridge; runtime returns model settings with the existing history metadata call.

### Workflow changed by user
User requested faster developer/user feedback loop: agent edits, builds and installs; user manually tests and gives specific feedback. Stop mirror-driven UI testing by default. Interrupted xcodebuild UI run PID 69544 with SIGINT. Latest signed test build is installed; final UI suite is NOT green, do not claim all interactions fully verified. Preserve passing per-feature evidence above.
