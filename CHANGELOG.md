# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0] - 2026-12-27

Requires `prawnwire` 0.4.0 or newer. The adapter itself is unchanged: a mailbox answers in a thread, and the template and Newsletters calls of
`prawnwire` 0.4.0 are not part of a chat. Use the `prawnwire` client next to the adapter for those.

## [0.1.0] - 2026-12-11

### Added

- `createPrawnwireAdapter` and `PrawnwireAdapter`: a Chat SDK adapter for a Prawnwire agent mailbox.
- Inbound mail by the `agent.message.received` webhook: signature check on the raw body, the message read by its id, and a
  repeated delivery of the same event handled once. A read that fails answers 502 and releases the event, so the retry works.
- Replies in the same conversation (`reply_to`), `openDM`, `fetchMessages`, `fetchMessage`, `fetchThread`, attachments and
  streams collected into one message.
- Edit, delete, reactions, typing and file attachments reject with `NotImplementedError`.
- ESM and CommonJS builds.
