## Summary

<!-- Briefly explain what changed and why. -->

## Type of Change

- [ ] Bug fix
- [ ] Feature
- [ ] Security / validation hardening
- [ ] Refactor / performance
- [ ] Documentation / tests / chore

## Security & Scope

- [ ] Does this change widen access to a host, the gateway, or stored credentials? (If yes, explain safeguards below.)
- [ ] Does this PR avoid secrets, `.env`, tokens, host keys, real desktop screenshots, and upstream `rustdesk/rustdesk` commit history?

## Verification

<!-- List the commands you actually ran. Do not claim real-device tests that were not performed. -->

- [ ] `yarn proto:check`
- [ ] `yarn typecheck`
- [ ] `yarn test`
- [ ] `yarn build`
- [ ] `yarn test:smoke`
- [ ] `yarn browser --headless` (or specific suite names)
- Real-device testing: `not performed` / <!-- specify OS, browser, and RustDesk host version -->
