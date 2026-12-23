// A longer fuzzing session than the tests run: pnpm fuzz [--schemas 20000] [--seed 1]
import { parseArgs } from 'node:util';
import { dialects } from '../suite/load.ts';
import { fuzz } from './compare.ts';

const { values } = parseArgs({
    options: {
        schemas: { type: 'string', default: '20000' },
        seed: { type: 'string', default: String(Date.now() % 1e9) },
        dialect: { type: 'string' }
    }
});

for (const dialect of dialects) {
    if (values.dialect && values.dialect !== dialect) continue;
    const { valid, invalid, failures } = fuzz({
        dialect,
        seed: Number(values.seed),
        schemas: Number(values.schemas)
    });
    for (const failure of failures) console.log(failure);
    console.log(`${dialect} from seed ${values.seed}: ${valid} valid, ${invalid} invalid, ${failures.length} failures`);
    if (failures.length > 0) process.exitCode = 1;
}
