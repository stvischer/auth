// The sandbox's seed file and how its companies map to the customer server slots (a, b).
// Used by the CLI, the control service and the walkthrough tests, so the company UUIDs
// live in the seed file only.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repo-relative path, as passed to the license server CLI (which runs with the repo root as cwd). */
export const SEED_FILE = 'sandbox/seeds/ruefa.json';

const SEED_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seeds', 'ruefa.json');

/** @returns {{ sandboxDefaultPassword: string, customers: Array<{ id: string, name: string, sandbox: string, accounts?: Array<{ email: string, name?: string }> }> }} */
export function loadSeed() {
  return JSON.parse(readFileSync(SEED_PATH, 'utf8'));
}

/** The standard password of the seeded accounts, and the default for `sandbox account add`. */
export const DEFAULT_PASSWORD = loadSeed().sandboxDefaultPassword;

/**
 * The seeded company behind a customer server slot.
 * @param {string} slot `a` or `b`
 */
export function customerForSlot(slot) {
  const customer = loadSeed().customers.find((c) => c.sandbox === slot);
  if (!customer) throw new Error(`${SEED_FILE} has no customer with "sandbox": "${slot}"`);
  return customer;
}
