// The function that compile() returns, and the choice of when it gets code of its own.
import { emit, sizeOf } from './emit';
import { under } from './errors';
import { ALL, FIRST } from './kinds';
import type { Rule } from './rule';
import { LARGE } from './rule';
import type { Check } from './scan';
import { check, traffic } from './scan';
import { stamp, stamping } from './stamp';
import type { DataValidationCxt, EngineOptions, Validator } from './types';
import { effort } from './walk';

// A schema's crowd is how many laps of calls all schemas complete while it completes one.
const LAP = 500;
const MAX_CROWD = 512;
let laps = 0;

// Much code thinly used is slower than none, so this bounds a schema's size times its crowd.
const MAX_SPREAD = 8000;

// Errors are mostly made by the shared loops anyway, so failing calls count as this many times the spread.
const FAILURE_WEIGHT = 16;

// Code made in advance slows startup and may never be used, so an isolate only makes this much of it.
let inAdvance = 250;
const SMALL = 8;

const DEFAULT_EVAL = 'WebSocketPair' in globalThis ? 'eager' : 'hot';
let evalRefused = false;

// The code that one schema has been given so far.
class Tiers {
    generated: Check | null = null;
    private stamped: Check | null = null;
    private busy = false;
    private size = 0;
    private lap = -MAX_CROWD;
    private readonly rule: Rule;
    private readonly mode: number;
    private mayGenerate: boolean;

    constructor(rule: Rule, mode: number, when: EngineOptions['eval']) {
        this.rule = rule;
        this.mode = mode;
        this.mayGenerate = when !== false;
        const cost = when === 'eager' && inAdvance > SMALL ? sizeOf(rule) : LARGE;
        if (when === 'always' || cost <= inAdvance) this.generate();
        if (cost < LARGE) inAdvance -= cost <= inAdvance ? cost : 2 * SMALL;
    }

    // Picks the code for the next lap.
    next(failureRate: number): Check | null {
        const crowd = ++laps - this.lap;
        this.lap = laps;
        const spread = crowd < MAX_CROWD ? crowd * (this.size ||= sizeOf(this.rule)) * (1 + FAILURE_WEIGHT * failureRate) : Infinity;
        // Code that is already warm is worth keeping for longer.
        this.busy = spread < (this.busy ? 4 : 1) * MAX_SPREAD;
        if (this.busy) this.generate();
        if (this.busy && this.generated !== null) return this.generated;
        return (this.stamped ??= spread < 2 * MAX_SPREAD ? stamp(this.rule, this.mode) : null);
    }

    private generate(): void {
        if (!this.mayGenerate || evalRefused) return;
        this.mayGenerate = false;
        try {
            this.generated = emit(this.rule, this.mode);
        } catch (error) {
            if (error instanceof SyntaxError) throw error;
            // Running out of stack says nothing about eval.
            evalRefused = !(error instanceof RangeError);
        }
    }
}

export function validator(rule: Rule, opts: EngineOptions): (data: unknown, context?: DataValidationCxt) => boolean {
    const when = opts.eval ?? DEFAULT_EVAL;
    const mode = opts.allErrors ? ALL : FIRST;
    let tiers = when === 'always' || (when === 'eager' && inAdvance > SMALL && !evalRefused) ? new Tiers(rule, mode, when) : null;
    let own = when === 'always' ? tiers!.generated : stamping.reuse ? stamp(rule, mode) : null;
    let fuel = own === null ? LAP : LARGE;
    let failures = 0;
    return function validate(data, context) {
        const self = validate as Validator;
        if (effort.steps !== 0) {
            effort.steps = effort.errors = effort.moves = 0;
            effort.verdicts = null;
        }
        if (--fuel < 0) {
            own = (tiers ??= new Tiers(rule, mode, when)).next(failures / LAP);
            fuel = LAP;
            failures = 0;
        }
        let errors = own === null ? true : own(data);
        if (errors === true) {
            traffic.containers = 0;
            errors = check(rule, data, mode) ?? false;
            fuel -= traffic.containers >> 4;
        }
        if (errors === false) {
            if (self.errors !== null) self.errors = null;
            return true;
        }
        failures++;
        self.errors = context?.instancePath ? under(context.instancePath, errors) : errors;
        return false;
    };
}
