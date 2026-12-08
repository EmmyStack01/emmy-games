// POST /api/purchases/owned   { session }
// Returns the products this Vatar player owns (re-checking refunds hourly). See docs/PURCHASES.md.
import { handleOwned } from '../../_lib/handlers.js';

export const onRequest = (context) => handleOwned(context.request, context.env);
