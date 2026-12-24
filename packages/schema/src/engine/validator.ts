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
import { WEAK } from './share';
import { stamp, stamping } from './stamp';
import type { DataValidationCxt, EngineOptions, Validator } from './types';
import { resetEffort } from './walk';

// A schema is busy once the shared loops have done `work` of the meter's units for it. `calls` counts calls to any schema.
export const traffic = { work: 30_000, calls: 0, owed: 0 };

// The rules of evicted code are `owed`. Until they are paid for, a metered schema that is found busy pays for this many and gets no code.
const REPAID = 4;

// Much code thinly used takes memory and is no faster than none, so a schema needs one call in this many, or else two units for each.
const MAX_SPREAD = 150;

// Code is dropped once its schema has been this many times short of busy, over this many calls to any schema.
const SLACK = 4;
const LEASE = 256_000;

// Making code counts as this many calls, so that a run of schemas with one large payload each moves time on too.
const TURNOVER = 1000;

// Code made in advance slows startup and may never be used, so an isolate stops at this many rules.
const IN_ADVANCE = 250;

// What a schema that does not fit counts as.
const ATTEMPT = 16;

// What the code for one rule counts as on the meter.
const CODE_UNITS = 40;

const DEFAULT_EVAL = 'WebSocketPair' in globalThis ? 'eager' : 'hot';

type Admits = ((rule: Rule) => boolean) | null;
type Report = ((faults: Fault, context?: DataValidationCxt) => Validator['errors']) | null;

function specialise(rule: Rule, mode: number, when: EngineOptions['eval'], admits: Admits, id: number, room?: number): Check | null {
    return admits?.(rule) === false ? null : (when && emit(rule, mode, id, room)) || (room ? null : stamp(rule, mode));
}

interface Lease {
    // Each time that a schema comes back, it may keep its code for longer.
    term: number;
    // Drops the code if it is idle, and returns what is left. Null once there is none, since a WeakRef holds on until the caller yields.
    renew: (() => Check | null) | null;
}

const leases = new Set<WeakRef<Lease>>();

// Memory only grows when code is made, so that is when to look for code to drop.
function lend(term: number, renew: Lease['renew']): Lease {
    const lease = { term, renew };
    traffic.calls += TURNOVER;
    for (const ref of leases) {
        const other = ref.deref();
        if (other?.renew!()) continue;
        if (other) other.renew = null;
        leases.delete(ref);
    }
    if (WEAK) leases.add(new WeakRef(lease));
    return lease;
}

let validators = 0;

// Without `report`, the function returns the faults where it would return false and set `errors`.
export function tiered(rule: Rule, opts: EngineOptions, report: Report, admits: Admits) {
    const { eval: when = DEFAULT_EVAL } = opts;
    const id = validators++;
    const mode = opts.allErrors ? ALL : FIRST;
    const room = when === 'eager' && !evaluation.refused ? IN_ADVANCE - evaluation.printed : 0;
    let code = when === 'always' || stamping.reuse ? specialise(rule, mode, when, admits, id) : null;
    let own = code;
    if (room > 0 && (code = specialise(rule, mode, when, admits, id, room)) === null) evaluation.printed += ATTEMPT;
    let work = 0;
    let calls = 0;
    let since = traffic.calls;
    let lease: Lease | undefined;
    return function validate(data: unknown, context?: DataValidationCxt): boolean | Fault {
        const self = validate as Validator;
        resetEffort();
        traffic.calls = (traffic.calls + 1) & LARGE;
        calls = (calls + 1) & LARGE;
        let found = own === null || own(data);
        if (found === true) {
            const { left } = meter;
            found = check(rule, data, mode) ?? false;
            if (own === null && (work += 1 + Math.abs(left - meter.left)) > traffic.work) {
                const spread = MAX_SPREAD + work / calls / 2;
                const busy = ((traffic.calls - since) & LARGE) < spread * calls;
                since = traffic.calls;
                calls = work = 0;
                if (busy && meter.running && traffic.owed > 0) traffic.owed -= REPAID;
                else if (busy) {
                    const { printed } = evaluation;
                    code ??= specialise(rule, mode, when, admits, id);
                    const rules = evaluation.printed - printed;
                    // Stamped code has no rules to count, but it too holds on to what is undone.
                    grow(CODE_UNITS * rules, () => {
                        own = code = null;
                        traffic.owed += rules;
                    });
                    if (code === null) work = -LARGE;
                    else if (rules > 0) {
                        lease = lend(lease ? 8 * lease.term : LEASE, () => {
                            const elapsed = (traffic.calls - since) & LARGE;
                            if (elapsed < lease!.term) return own;
                            if (elapsed > SLACK * spread * calls) own = code = null;
                            since = traffic.calls;
                            calls = 0;
                            return own;
                        });
                    }
                    own = code;
                }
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
