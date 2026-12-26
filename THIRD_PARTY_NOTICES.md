# ORIENT third-party notices — draft

**Scope and revision:** ORIENT source revision `a70485a0c8a113c7939ce7bc2ddcc09431103bd4` (tree `4c56b47ce883eeb2e8355d7db14435391944af27`). Local source and dependency inventory, not a complete binary/APK release inventory, security audit, trademark grant, or legal certification. The original ORIENT code and documentation remain under the repository [MIT License](LICENSE). Third-party code, fonts, data and assets retain their own terms. This file neither relicenses them nor changes `LICENSE`.

The separate npm `docs/compliance/npm-runtime.cdx.json` is a raw CycloneDX 1.5 inventory of the **root npm lockfile only**. It identifies 14 locked entries (12 MIT, 2 ISC), including the optional but installed `pg-cloudflare`. All 14 were matched to the installed manifests and actual license notices; the package lock and SBOM distribution URLs and integrity hashes were also checked. The SBOM is not a complete Android, build tool or native release inventory. The npm output names the root component after the checkout directory (`repo`) while its purl and bom-ref identify `orient@0.12.0`; the root license is established separately by `LICENSE`, not inferred from npm metadata. The root package's `private: true` is a publication safeguard, not licensing or access control.

## Node.js runtime dependencies

No notice is replaced by a generic SPDX label. Full notice text from the installed locked package is included in the appendix. Installations may differ by platform and optional packages; re-inventory the actual shipped bytes.

| Package | Version | Declared license | Scope | Notice in installed package |
|---|---|---|---|---|
| `pg` | 8.23.1 | MIT | runtime | `node_modules/pg/LICENSE` |
| `pg-cloudflare` | 1.4.1 | MIT | optional | `node_modules/pg-cloudflare/LICENSE` |
| `pg-connection-string` | 2.14.1 | MIT | runtime | `node_modules/pg-connection-string/LICENSE` |
| `pg-int8` | 1.0.1 | ISC | runtime | `node_modules/pg-int8/LICENSE` |
| `pg-pool` | 3.14.0 | MIT | runtime | `node_modules/pg-pool/LICENSE` |
| `pg-protocol` | 1.16.1 | MIT | runtime | `node_modules/pg-protocol/LICENSE` |
| `pg-types` | 2.2.0 | MIT | runtime | `node_modules/pg-types/README.md` |
| `pgpass` | 1.0.5 | MIT | runtime | `node_modules/pgpass/README.md` |
| `postgres-array` | 2.0.0 | MIT | runtime | `node_modules/postgres-array/license` |
| `postgres-bytea` | 1.0.1 | MIT | runtime | `node_modules/postgres-bytea/license` |
| `postgres-date` | 1.0.7 | MIT | runtime | `node_modules/postgres-date/license` |
| `postgres-interval` | 1.2.0 | MIT | runtime | `node_modules/postgres-interval/license` |
| `split2` | 4.2.0 | ISC | runtime | `node_modules/split2/LICENSE` |
| `xtend` | 4.0.2 | MIT | runtime | `node_modules/xtend/LICENSE` |

## Bundled source, assets and data

| Component | Evidence and distribution boundary | Notice/provenance |
|---|---|---|
| RFC 6234 SHA-256 source | Vendored in `src/infrastructure/model/local-isolation/vendor/rfc6234-sha256.h`; incorporated in native isolation verifier source. Header SHA-256 `294f3701abc35c7ffd1a73e1c56ab1a28c0efc000b04defcf716d43b6cdc82dd` verified. Upstream libgit2 v1.9.7, commit `49e408b3208bc3093757a1c2db938d3590f3f412`; documented amalgamation of two RFC files, not a claim that libgit2 itself is bundled. | IETF Trust 2011 three-clause BSD copyright/redistribution/disclaimer in the header and appendix; [source provenance](docs/product/LOCAL-ISOLATION-01D2B.md), [RFC 6234](https://www.rfc-editor.org/rfc/rfc6234.html). If native binaries distribute this code, accompany them with the applicable notice. |
| IBM Plex Sans Arabic Regular + SemiBold | Tracked WOFF2 assets `website-public/assets/ibm-plex-arabic-400.woff2` and `ibm-plex-arabic-600.woff2`. Font metadata identified both using `fc-scan`; repository review documents Fontsource 5.3.1. Exact upstream byte equivalence was not re-established in this review. | [OFL text and IBM copyright](website-public/assets/ibm-plex-arabic-OFL.txt), [source review](website-public/review/README.md). |
| Instrument Sans variable font | Tracked `website-public/assets/instrument-sans.woff2`; font metadata identifies Instrument Sans. Precise upstream source archive/revision and byte match not established; review this provenance before a release. | [OFL text and Instrument Sans authors](website-public/assets/instrument-sans-OFL.txt). |
| Common-password blocklist | `src/core/security/common-passwords.json` is derived in part from Mark Burnett's public-domain dedication via the pinned SecLists corpus documented in the repo. The author's release announcement was independently opened and states that the released data is dedicated to the public domain. This confirms the public statement, not the complete chain of rights or exact subset equivalence. No new copy of source corpus was fetched. | [Repository data provenance and import filters](docs/security/COMMON-PASSWORDS-DATA.md), [author's release statement](https://medium.com/xato-security/today-i-am-releasing-ten-million-passwords-b6278bbe7495). No blanket relicensing of original corpus under MIT is asserted. |
| Logos, social graphic and screenshots | ORIENT own branding assets are tracked in `website/assets` and `website-public/assets`. The exact creation origins for every visual asset have not been independently established. The superseded historic Workbench screenshot/recording was captured at revision `0ae1665`. The current screenshot and video are documented in `website-public/review/README.md` as actual local owner Workbench captures of source revision `dc9fe2046941da5e78a411ea47d0f4525acd69b7` with test data and no model provider. The current WebM/VP9 and MP4/H.264 each decoded with no audio stream, 1600×1300, 25 fps, 15.920 seconds. Current WebM, MP4 and WebP digests match the capture record and the generated static-site copies. This verifies current bytes and documentation, not a new independent replay or clearance of ownership/codec rights; `docs/verification/pr-495-screenshots` and `website-public/review` contain verification media. Some browser test screenshots use fixtures. No live-product or copyright clearance claim is inferred from the images alone. | [Public site review](website-public/review/README.md), `test/browser/website-owner-screenshots.browser.test.js`, `android/icon-source/launcher-icon.json` / generator. Confirm ownership, third-party imagery, generated-media terms, applicable media/codec rights and absence of exposed private data before distribution; trademark rights remain separate. |
| Event replay | `docs/security/EVENT-REPLAY-DATA.md` describes Runtime event payloads and recovery policy, not an imported external data corpus. | [Event data design](docs/security/EVENT-REPLAY-DATA.md). Runtime/user data, logs and backups are not third-party content to bundle. |

The two OFL source notice files are copied alongside their fonts by `website-public/build.cjs`. A disposable local static build verified all five files (three WOFF2 and two OFL notices) were byte-identical to the source. Include the original copyright/OFL notices with any distribution containing those fonts and review reserved names if modifying fonts. See [official OFL text](https://openfontlicense.org/open-font-license-official-text/). Do not replace OFL or BSD notices with the MIT license.

The repository's upstream [reuse policy](docs/architecture/open-source-reference-audit.md) and [Orioncv adoption audit](docs/architecture/ORION-AI-1-ADOPTION-TRACEABILITY.md) distinguish concepts and research references from copied implementations. A cited project or external system does not automatically become a shipped dependency; review source rights and notices at adoption time.

## Android companion — direct declarations only; release gate remains open

`android/build.gradle.kts`, `android/app/build.gradle.kts` and `android/settings.gradle.kts` were read at this revision. Android's release runtime dependency graph, transitive POM/metadata licenses, AAR/JAR notice files, merged APK content and actual distributed binary were **not resolved** here. Gradle is unavailable in the current environment and no dependency installation/download or APK build was performed. The platform BOM and unversioned Compose coordinates cannot by themselves establish the resolved versions. Do not publish an Android compliance claim or relabel these declarations as a verified full SBOM.

| Declared coordinate/plugin | Declaration | Scope / unresolved details |
|---|---|---|
| Android Gradle Plugin `com.android.application` | 9.4.0 | Build plugin |
| `org.jetbrains.kotlin.plugin.compose` | 2.4.10 | Build plugin |
| `androidx.compose:compose-bom` | 2026.08.00 | Version platform, implementation and instrumentation tests |
| `androidx.core:core-ktx` | 1.19.0 | Implementation |
| `androidx.activity:activity-compose` | 1.12.0 | Implementation |
| `androidx.compose.ui:ui` | BOM-managed declaration | Implementation |
| `androidx.compose.ui:ui-tooling-preview` | BOM-managed declaration | Implementation |
| `androidx.compose.material3:material3` | BOM-managed declaration | Implementation |
| `androidx.lifecycle:lifecycle-runtime-ktx` | 2.10.0 | Implementation |
| `androidx.compose.ui:ui-tooling` | BOM-managed declaration | Debug |
| `junit:junit` | 4.13.2 | Unit test |
| `org.robolectric:robolectric` | 4.16.1 | Unit test |
| `androidx.test.ext:junit` | 1.3.0 | Instrumentation test |
| `androidx.test.espresso:espresso-core` | 3.7.0 | Instrumentation test |
| `androidx.compose.ui:ui-test-junit4` | BOM-managed declaration | Instrumentation test |
| `androidx.compose.ui:ui-test-manifest` | BOM-managed declaration | Debug |

For clean release assessment, resolve all release runtime artifacts and inspect the specific APK/AAB; preserve each applicable license and notice present in the upstream distribution. Android SDK/Gradle/JDK/build plugins and debug/test dependencies must be inventoried separately from the end-user binary. A resolved dependency report such as `gradle :app:dependencies --configuration releaseRuntimeClasspath` is a starting point, not a complete notice review.

## Build, test, external services and future distributions

- Separate CI security tooling is declared in `ci/security-evidence/package.json` (`@jazzer.js/core@4.0.0`, `@stryker-mutator/core@10.1.1`) and its own package lock. That lock contains **304** entries, distinct from the root 14, with declared licenses: MIT 241, ISC 25, Apache-2.0 19, BSD-3-Clause 9, BlueOak-1.0.0 7, CC-BY-4.0 1, 0BSD 1 and one disjunctive (BSD-2-Clause OR MIT OR Apache-2.0) expression. This is lockfile metadata only; actual license texts/selected OR terms and test artifacts were not individually reviewed.
- Workflows separately install Playwright 1.55.0 and Chromium, Gitleaks 8.30.1, Bubblewrap/AppArmor/systemd tooling, PostgreSQL and GitHub Actions components, plus Android Gradle 9.6.0/JDK 17. Their runtime/build/test roles do not establish that they are redistributed with ORIENT. CodeQL and SonarCloud services have distinct terms. These are separate from the root npm SBOM. Inventory them and applicable notices if packaging/distributing any of their binaries, outputs, or dependencies.
- Node.js (and its embedded SQLite and third-party libraries) is an execution prerequisite, not a component enumerated by npm lockfile. If bundling Node, include actual Node binary distribution notices and inventory; likewise for standalone Windows tooling, Linux native launchers and platform installers.
- No packaged Ollama/model weights are established by this source review. Configured external service/model endpoints and optional future local weights have independent provider terms/licensing and may have specific use, redistribution or attribution restrictions. Audit the exact model files, model license and version before redistribution. The MIT license of ORIENT is not a grant of model/API rights. OpenMausBot is planned as protocol-only integration; do not include commercial/enterprise code without a separately approved license review.
- No Windows installer or production release artifact was built in this license review. Code signing, distribution channel/merchant terms, Android signing/Play policy, business formation and trademark registration are separate from source-code licenses. In particular, a code-signing certificate does not supply rights to third-party code or the product name.

## Release checklist

1. Reproduce the source inventory at the exact commit and generate artifact-specific SBOM(s), including resolved Android dependencies, any native binaries/platform runtimes, fonts and bundled model files. Compare the shipped artifact's contents and hashes; do not infer binary contents from a source lockfile.
2. Retrieve each included component's authoritative license/notice and provenance, preserve copyright and required notices, review any modification notices, required source offers/obligations, license compatibility and asset/model rights. Stop on an unresolved license rather than guessing its SPDX identifier.
3. Ensure the final Windows/Android/Linux artifacts and public site ship the required notices accessibly. Confirm MIT applies only to ORIENT-authored material. The root package metadata currently lacks a `license` property; adding it consistent with the existing root MIT LICENSE may improve tooling, but is a separate reviewed metadata change.
4. Record artifact identifier, exact source revision, all resolved dependencies, licenses, source references, hashes and verification results. Add an automated license/dependency policy gate only after its acceptance scope and treatment of optional/build/test/model components are reviewed. This draft changes no CI settings.
5. Independent review and appropriate legal advice before commercial distribution, registration, or claims of complete compliance.

## Reproducing this scoped inventory

From a clean checkout of the pinned commit using Node v24.24.0 / npm 11.21.3, install the locked root dependencies (no lifecycle scripts), then generate the raw SBOM outside the checkout:

```sh
git rev-parse HEAD
npm ci --ignore-scripts --no-audit --no-fund
npm ls --all --json > /safe/output/npm-ls.json
npm sbom --package-lock-only --sbom-format cyclonedx --sbom-type application > /safe/output/npm-runtime.cdx.json
sha256sum package-lock.json /safe/output/npm-runtime.cdx.json
```

The SBOM includes a generated timestamp and UUID, so repeated generation need not produce identical file bytes. Compare component/version/license, dependency graph and integrity hashes. `docs/compliance/license-evidence.json` in this local draft records exact source files and SHA-256 values. Its metadata and the notices below were verified against the installed manifests and source files, not a formally validated CycloneDX schema.

## Complete source notices (appendix)

Notice text is transcribed from the actual files listed here; code block fences are only presentation. The `pg-connection-string` LICENSE lacks a terminal LF; the document adds a delimiter LF before its closing fence but the recorded notice hash covers its original bytes. The `pg-types` and `pgpass` notices are copied from their installed README license sections, not recreated from a generic template.


### pg 8.23.1 — MIT

Source: `node_modules/pg/LICENSE` (complete license file).

```text
MIT License

Copyright (c) 2010 - 2021 Brian Carlson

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
```


### pg-cloudflare 1.4.1 — MIT

Source: `node_modules/pg-cloudflare/LICENSE` (complete license file).

```text
MIT License

Copyright (c) 2010 - 2021 Brian Carlson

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
```


### pg-connection-string 2.14.1 — MIT

Source: `node_modules/pg-connection-string/LICENSE` (complete license file).

```text
The MIT License (MIT)

Copyright (c) 2014 Iced Development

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
```


### pg-int8 1.0.1 — ISC

Source: `node_modules/pg-int8/LICENSE` (complete license file).

```text
Copyright © 2017, Charmander <~@charmander.me>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED “AS IS” AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
```


### pg-pool 3.14.0 — MIT

Source: `node_modules/pg-pool/LICENSE` (complete license file).

```text
MIT License

Copyright (c) 2017 Brian M. Carlson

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
```


### pg-protocol 1.16.1 — MIT

Source: `node_modules/pg-protocol/LICENSE` (complete license file).

```text
MIT License

Copyright (c) 2010 - 2021 Brian Carlson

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
```


### pg-types 2.2.0 — MIT

Source: `node_modules/pg-types/README.md` (license section (after ## License heading through EOF)).

```text
The MIT License (MIT)

Copyright (c) 2014 Brian M. Carlson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```


### pgpass 1.0.5 — MIT

Source: `node_modules/pgpass/README.md` (license section (after ## License heading through EOF)).

```text
Copyright (c) 2013-2016 Hannes Hörl

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```


### postgres-array 2.0.0 — MIT

Source: `node_modules/postgres-array/license` (complete license file).

```text
The MIT License (MIT)

Copyright (c) Ben Drucker <bvdrucker@gmail.com> (bendrucker.me)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```


### postgres-bytea 1.0.1 — MIT

Source: `node_modules/postgres-bytea/license` (complete license file).

```text
The MIT License (MIT)

Copyright (c) Ben Drucker <bvdrucker@gmail.com> (bendrucker.me)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```


### postgres-date 1.0.7 — MIT

Source: `node_modules/postgres-date/license` (complete license file).

```text
The MIT License (MIT)

Copyright (c) Ben Drucker <bvdrucker@gmail.com> (bendrucker.me)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```


### postgres-interval 1.2.0 — MIT

Source: `node_modules/postgres-interval/license` (complete license file).

```text
The MIT License (MIT)

Copyright (c) Ben Drucker <bvdrucker@gmail.com> (bendrucker.me)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```


### split2 4.2.0 — ISC

Source: `node_modules/split2/LICENSE` (complete license file).

```text
Copyright (c) 2014-2018, Matteo Collina <hello@matteocollina.com>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```


### xtend 4.0.2 — MIT

Source: `node_modules/xtend/LICENSE` (complete license file).

```text
The MIT License (MIT)
Copyright (c) 2012-2014 Raynos.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```


### IETF Trust RFC 6234 SHA-256 implementation — BSD-3-Clause (IETF notice)

Source: `src/infrastructure/model/local-isolation/vendor/rfc6234-sha256.h` (complete first copyright/license comment, delimiters retained).

```text
/*
   Copyright (c) 2011 IETF Trust and the persons identified as
   authors of the code.  All rights reserved.

   Redistribution and use in source and binary forms, with or
   without modification, are permitted provided that the following
   conditions are met:

   - Redistributions of source code must retain the above
     copyright notice, this list of conditions and
     the following disclaimer.

   - Redistributions in binary form must reproduce the above
     copyright notice, this list of conditions and the following
     disclaimer in the documentation and/or other materials provided
     with the distribution.

   - Neither the name of Internet Society, IETF or IETF Trust, nor
     the names of specific contributors, may be used to endorse or
     promote products derived from this software without specific
     prior written permission.

   THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND
   CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
   INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
   MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
   DISCLAIMED.  IN NO EVENT SHALL THE COPYRIGHT OWNER OR
   CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
   SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT
   NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
   LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
   HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
   CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
   OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE,
   EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
```


### IBM Plex Sans Arabic — OFL-1.1

Source: `website-public/assets/ibm-plex-arabic-OFL.txt` (complete OFL text, including font copyright).

```text
Copyright 2019 IBM Corp. All rights reserved. IBMPlexSansArabic-ExtraLight.ttf: Copyright 2019 IBM Corp. All rights reserved. IBMPlexSansArabic-Light.ttf: Copyright 2019 IBM Corp. All rights reserved. IBMPlexSansArabic-Regular.ttf: Copyright 2019 IBM Corp. All rights reserved. IBMPlexSansArabic-Medium.ttf: Copyright 2019 IBM Corp. All rights reserved. IBMPlexSansArabic-SemiBold.ttf: Copyright 2019 IBM Corp. All rights reserved. IBMPlexSansArabic-Bold.ttf: Copyright 2019 IBM Corp. All rights reserved.

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```


### Instrument Sans — OFL-1.1

Source: `website-public/assets/instrument-sans-OFL.txt` (complete OFL text, including font copyright).

```text
Copyright 2022 The Instrument Sans Project Authors (https://github.com/Instrument/instrument-sans) InstrumentSans-Italic[wdth,wght].ttf: Copyright 2022 The Instrument Sans Project Authors (https://github.com/Instrument/instrument-sans)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```
