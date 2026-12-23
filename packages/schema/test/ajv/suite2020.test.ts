import { checksFor } from './checks/suite';
import { conform } from './harness';

conform(checksFor(2020));
