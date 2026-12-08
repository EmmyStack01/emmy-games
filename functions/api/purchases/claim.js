// POST /api/purchases/claim   { session, purchaseId }
// Verifies the purchase with Vatar, grants it once, marks it delivered. See docs/PURCHASES.md.
import { handleClaim } from '../../_lib/handlers.js';

export const onRequest = (context) => handleClaim(context.request, context.env);
