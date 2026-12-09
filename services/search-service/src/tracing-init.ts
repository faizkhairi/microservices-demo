// Import this file FIRST in main.ts. Import order is what lets the
// instrumentations patch http, express and the rest before they load.
import { registerShutdown, startTracing } from './tracing';

// Signals close the app first, then flush spans (see registerShutdown).
// Registered even when tracing is off so the app still shuts down cleanly.
registerShutdown(startTracing());
