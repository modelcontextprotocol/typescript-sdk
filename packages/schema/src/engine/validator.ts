// The function that compile() returns, and the choice of when it gets code of its own.
import { emit, evaluation } from './emit';
import type { Fault } from './errors';
import { errorsOf, under } from './errors';
import { grow } from './growth';
import { ALL, FIRST } from './kinds';
import { meter } from './meter';
import type { Rule } from './rule';
import { LARGE } from './rule';
import type { Check } from './scan';
import { check } from './scan';
import { stamp, stamping } from './stamp';
import type { DataValidationCxt, EngineOptions, Validator } from './types';
import { resetEffort } from './walk';

// A schema is busy once the shared loops have done `work` of the meter's units for it. `calls` counts calls to any schema.
export const traffic = { work: 30_000, calls: 0 };

// It may take this many calls for each unit, because much code thinly used is slower than none.
const MAX_SPREAD = 20;

// Code made in advance slows startup and may never be used, so an isolate stops at this many rules.
const IN_ADVANCE = 250;

// What a schema that does not fit counts as.
const ATTEMPT = 16;

// What the code for one rule counts as on the meter.
const CODE_UNITS = 40;

const DEFAULT_EVAL = 'WebSocketPair' in globalThis ? 'eager' : 'hot';

type Admits = ((rule: Rule) => boolean) | null;
type Report = ((faults: Fault, context?: DataValidationCxt) => Validator['errors']) | null;

function specialise(rule: Rule, mode: number, when: EngineOptions['eval'], admits: Admits, room?: number): Check | null {
    return admits?.(rule) === false ? null : (when && emit(rule, mode, room)) || (room ? null : stamp(rule, mode));
}

// Without `report`, the function returns the faults where it would return false and set `errors`.
export function tiered(rule: Rule, opts: EngineOptions, report: Report, admits: Admits) {
    const { eval: when = DEFAULT_EVAL } = opts;
    const mode = opts.allErrors ? ALL : FIRST;
    const room = when === 'eager' && !evaluation.refused ? IN_ADVANCE - evaluation.printed : 0;
    let code = when === 'always' || stamping.reuse ? specialise(rule, mode, when, admits) : null;
    let own = code;
    if (room > 0 && (code = specialise(rule, mode, when, admits, room)) === null) evaluation.printed += ATTEMPT;
    let work = 0;
    let since = traffic.calls;
    return function validate(data: unknown, context?: DataValidationCxt): boolean | Fault {
        const self = validate as Validator;
        resetEffort();
        traffic.calls = (traffic.calls + 1) & LARGE;
        let found = own === null || own(data);
        if (found === true) {
            const { left } = meter;
            found = check(rule, data, mode) ?? false;
            // Own code does not report errors any faster, so a failure counts for little.
            if (own === null && (work += 1 + (Math.abs(left - meter.left) >> (found === false ? 0 : 3))) > traffic.work) {
                work = 0;
                if (((traffic.calls - since) & LARGE) < MAX_SPREAD * traffic.work) {
                    const { printed } = evaluation;
                    own = code ??= specialise(rule, mode, when, admits);
                    if (own === null) work = -LARGE;
                    else grow(CODE_UNITS * (evaluation.printed - printed), () => (own = code = null));
                }
                since = traffic.calls;
            }
        }
        if (report === null) return found || true;
        if (found !== false) self.errors = report(found, context);
        else if (self.errors !== null) self.errors = null;
        return found === false;
    };
}

const reporter =
    (terse: boolean): Report =>
    (faults, context) =>
        errorsOf(context?.instancePath ? under(context.instancePath, faults) : faults, terse);
const fully = /* @__PURE__ */ reporter(false);
const tersely = /* @__PURE__ */ reporter(true);

export const validator = (rule: Rule, opts: EngineOptions) => tiered(rule, opts, opts.messages === false ? tersely : fully, null);
