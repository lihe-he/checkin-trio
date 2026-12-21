# Third-party notices

This repository is a modified fork. The original MIT copyright and permission
notices are retained in [LICENSE](./LICENSE) and below.

## Base project

- **Project:** AIcivilization/dsh-checkin-all
- **URL:** https://github.com/AIcivilization/dsh-checkin-all
- **Commit used:** `c680c3c` (v1.5.10)
- **License:** MIT, Copyright (c) 2026 AIcivilization
- **Use in this fork:** base CLI, provider contract, account storage,
  locking, ledger/state model, existing WorkBuddy adapter and test harness.

## ZCode reference

- **Project:** L0NE-6/ZCode-Daily
- **URL:** https://github.com/L0NE-6/ZCode-Daily
- **Commit used:** `66441a2`
- **License:** MIT, Copyright (c) 2026 L0NE-6
- **Use in this fork:** the ZCode endpoints, plan parsing / merging rules,
  plan-window selection, OAuth init / poll and interstitial URL construction,
  activation-event shape, captcha / error-code handling and claim-ledger
  matching rules were ported to JavaScript in `lib/providers/zcode.js` and
  `lib/zcode-ledger.js`.
- The author's usage and redistribution notice is at
  https://github.com/L0NE-6/ZCode-Daily/blob/main/NOTICE.md. It does not change
  the MIT rights in the code, but asks redistributors not to use the author's
  identity misleadingly or package the work as a paid official edition.

## Doubao reference

- **Project:** L0NE-6/DoubaoWork-Daily
- **URL:** https://github.com/L0NE-6/DoubaoWork-Daily
- **Commit used:** `a49420b`
- **License:** MIT, Copyright (c) 2026 L0NE-6
- **Use in this fork:** the `alice/user/launch` activity-group discovery,
  `daily_checkin` task recognition, `SamanthaDoubao` user-agent token,
  post-claim `checked_in_today` confirmation and the "SDK required — do not
  claim success" boundary were used to revise `lib/providers/doubao.js`.

The original `lib/providers/doubao.js` comment credits dsh-model's
`src/checkin/doubao.ts`, which in turn credits techysy/CreditDaddy (MIT).
Those upstream notices are retained in that file's header.

## Magpie provider modules (AutoClaw and Loomy)

- **Project:** lin2670/magpie-plugins
- **URL:** https://github.com/lin2670/magpie-plugins
- **License:** MIT, Copyright (c) 2026 lin2670
- **Vendored files:** `vendor/magpie/autoclaw/index.mjs`,
  `vendor/magpie/loomy/index.mjs` and their README files, plus the upstream
  LICENSE under `vendor/magpie/LICENSE`.
- **Use in this fork:** unmodified MIT provider modules handle AutoClaw's
  domestic / international daily tasks, desktop check-in card, login activity
  reward, token refresh and Loomy's daily points refresh / onboarding tasks.
  `lib/providers/autoclaw.js` and `lib/providers/loomy.js` are new Checkin
  Trio bridges for account storage, dry-run and the unified result model.

## KukuAI daily script

- **Project:** L0NE-6/KukuAI-Daily
- **URL:** https://github.com/L0NE-6/KukuAI-Daily
- **Commit used:** `d73c519`
- **License:** MIT, Copyright (c) 2026 L0NE-6
- **Vendored files:** `vendor/kukuai/kuku_daily.py`, LICENSE, NOTICE.md and
  README.md.
- **Changes in this fork:** the script reads `KUKU_STOKEN_CACHE` when set so
  its session cache goes to the user's data directory instead of the repo;
  `lib/providers/kukuai.js` invokes it with `--no-tasks --no-lottery` to do
  only the daily `kukuai30` check-in. The author's NOTICE.md still applies to
  redistributed copies.

## Protocol references only

CodeBuddy International's daily-active request shape and the CodeBuddy CN /
Trae Work coverage notes were informed by public community protocol notes in
ThedoRap/free-riding-agent. No file was copied from that repository (no
LICENSE was found at the inspected HEAD); the CodeBuddy International
implementation in `lib/providers/codebuddy-intl.js` is written for this fork.

## MIT License

Copyright (c) 2026 AIcivilization  
Copyright (c) 2026 L0NE-6
Copyright (c) 2026 lin2670

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
