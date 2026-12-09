// Import this file FIRST in main.ts. Import order is what lets the
// instrumentations patch http, express and the rest before they load.
import { startTracing } from './tracing';

startTracing();
