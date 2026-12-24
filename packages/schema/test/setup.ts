import { traffic } from '../src/engine/validator';

// Tests warm a schema up with about a thousand calls, and have to reach its own code in that time.
traffic.work = 500;
