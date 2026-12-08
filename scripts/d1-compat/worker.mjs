// A tiny Worker used ONLY by the compatibility check. It runs the contract scenarios against the real
// (local) D1 binding that Wrangler provides, and reports the results as JSON at /run.
import { runScenarios } from './scenarios.mjs';

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === '/run') {
      return Response.json({ results: await runScenarios(env.DB) });
    }
    return new Response('d1-compat worker');
  },
};
