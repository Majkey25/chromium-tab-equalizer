## Problem and scope

<!-- Who is affected? What should happen instead? Link the existing issue for a substantial change. Keep one reviewable change per PR. -->

## Verification

<!-- List commands or manual steps, actual results and anything not tested. Add focused regression evidence when behavior changes. Use synthetic data. -->

## Review notes

<!-- Note permission, dependency, compatibility or licensing changes if applicable. Confirm you reviewed your own diff, including AI-assisted work. -->

## Project checks

- [ ] `npm run check`
- [ ] `npm run test:unit`
- [ ] `npm run test:browser` when behavior/browser integration changed
- [ ] `python3 scripts/package.py` when release packaging is affected
- [ ] The change is scoped to one clear problem.
- [ ] User-visible behavior is documented where needed.
- [ ] New behavior has regression coverage where practical.
- [ ] No unnecessary permissions, telemetry, or network behavior were added.
- [ ] I checked for accidental secrets, generated junk, and unrelated files.
