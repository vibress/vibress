# Independent External Developer Trial Kit (`M07-E11` / `M00-E13`)

**Target:** `@vibress/plugin-sdk@1.2.0-rc.1` + Vibress Core (`1.2.0-rc.1`)  
**Participant Target:** Minimum 3 independent external developers (volunteer / community cohort; **USD 0 participant spend authorized**).

## 1. Participant Eligibility (Screener)
- Independent of Vibress engineering (no prior commits to `vibress/vibress`).
- Proficient in TypeScript and Node.js 24+ with Docker Compose v2 available locally.
- Willing to record friction logs, wall-clock task timings, and a 15-minute debrief.

## 2. Standardized 60-Minute Trial Protocol
1. **Install (`T1`):** Install Vibress `1.2.0-rc.1` using `scripts/install.sh` (or `compose.dist.yml`) and complete first-run setup.
2. **SDK Install (`T2`):** In a fresh directory outside the monorepo, run `npm install @vibress/plugin-sdk@rc` and scaffold a plugin/app following `docs/DEVELOPER-QUICKSTART-AND-UPGRADE.md`.
3. **Define & Validate (`T3`):** Implement a minimal plugin using `definePlugin` + `validateManifest` with declared permissions and verify TypeScript compilation with zero internal `@vibress/*` imports.
4. **Integrate & Verify (`T4`):** Run the plugin/app against the local Vibress `1.2.0-rc.1` instance, verify Arabic/RTL or Admin route rendering, and test an error/permission-denial case.

## 3. Required Evidence Record (Per Participant)
Archive one completed JSON/Markdown record per participant containing:
- Participant identifier (anonymized handle + stack background), OS/arch, Node/Docker versions, exact `1.2.0-rc.1` SHA/digest tested.
- Pass/Fail + wall-clock minutes for `T1`–`T4`.
- Unedited friction log (docs gaps, CLI/type errors, install issues) and overall readiness rating.
