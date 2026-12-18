import { workerData } from 'node:worker_threads';
import { purge } from './removal.js';

if (!purge(workerData)) process.exitCode = 1;
