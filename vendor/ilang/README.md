# vendored: ilang-ai/ilang-spec

- Source: https://github.com/ilang-ai/ilang-spec , commit `834f4324972bf599d31cacd875fcff69d48a25c0` (2026-11-09), MIT (see LICENSE).
- Only the official grammar validator `ilang_grammar_validator.py` is included (standard library only, no network). `order-check.mjs` runs its `--lint --strict` mode to check work-order syntax.
- The spec itself is not vendored: SPEC-v5.0 https://github.com/ilang-ai/ilang-spec/blob/834f4324972bf599d31cacd875fcff69d48a25c0/SPEC-v5.0.md , web version https://ilang.ai/spec/ .
- Upgrade: download both files at the new commit, then run `node --test scripts/`.
