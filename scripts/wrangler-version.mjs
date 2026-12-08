// The ONE place the pinned Wrangler version lives. Pinned on purpose: a floating "latest" would make the
// local checks change without any change to the repository. 4.0.0 is the first Wrangler 4 release; bump it
// deliberately to a current 4.x after checking npm, and rerun `npm run test:d1-compat` and
// `npm run test:pages-routes`.
export const WRANGLER_VERSION = '4.0.0';
