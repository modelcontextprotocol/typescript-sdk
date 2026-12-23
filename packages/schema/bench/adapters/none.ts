// Accepts everything, to show what a workload costs without a validator.
import type { Provider } from '../types';

const accept = () => ({ valid: true });

export const provider = (): Provider => ({ getValidator: () => accept });
